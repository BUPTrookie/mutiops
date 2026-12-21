import fs from 'node:fs/promises';
import path from 'node:path';
import {
  RefactorExperienceDraftSchema,
  RunSummarySchema,
  Stage2CoordinatorFeedbackEventSchema,
  type CandidateMetrics,
  type FailureClass,
  type HardwareMechanismEntry,
  type ReopenPrice,
  type PrimaryBottleneck,
  type RagKnowledgeSnippet,
  type RagRefactorCase,
  type RefactorExperienceDraft,
} from '@multiops/contracts';
import {
  Stage2PublicSnapshotSchema,
  type AbortReason,
  type AgentSessionHandle,
  type BranchWorkspaceHandle,
  type BuildResult,
  type CandidateSnapshot,
  type HumanSteeringMessage,
  type ProfileResult,
  type Stage2HostContext,
  type Stage2Outcome,
  type Stage2PublicBranchSnapshot,
  type Stage2StrategyCapabilities,
  type Stage2StrategyPlugin,
  type VerifyResult,
} from '@multiops/stage2-spi';
import { z, type ZodType, type ZodTypeDef } from 'zod';
import {
  buildCandidateMetrics,
  ensureBranchExists,
  formatRejectionDiagnostic,
  isExplicitTargetMet,
  runHarnessTurn,
  summarizeBuildFailure,
  summarizeVerifyFailure,
} from '../shared/host-helpers.js';
import { isInjectableHttpMcpUrl } from '@multiops/stage2-spi';
import { detectSourceForwardingAntiCheat } from '@multiops/ascend-toolchain';
import { createEmptyRungStats, runMultiFidelityEvaluation } from '../shared/multi-fidelity.js';
import {
  buildFailureAntiPattern,
  classifyFailure,
  decideTriageAction,
  formatTriageFeedback,
  isToolFailure,
  queryBranchAntiPatterns,
} from '../shared/triage.js';
import { ForgeAscendConfigSchema, type ForgeAscendConfig } from './config.js';
import {
  computeReopenClosure,
  isEligibleCompanionExemption,
  validateM0ReopenGuard,
  computeRooflineFloorUs,
  detectConstantOutputError,
  detectSegmentPlateau,
  extractPackageProgress,
  extractPlaceholderTags,
  extractRestoredTags,
  hasUnresolvedPlaceholders,
  judgePendingPatch,
  pickReadyDecisionBatch,
} from './dag.js';
import {
  renderBinaryInspectionSummary,
  renderMsprofTraceTable,
  renderReflectSummary,
  renderRooflineAnalysis,
} from './diagnostics.js';
import {
  buildDistillDagPrompt,
  buildForgeLeaderStaticBrief,
  buildForgeSubagentBrief,
  buildForgeSubagentTurnPrompt,
  buildM0AuditPrompt,
  buildMetaDiagnosePrompt,
} from './prompts.js';
import {
  DistilledDagOutputSchema,
  ForgeAscendCheckpointSchema,
  M0AuditOutputSchema,
  MetaDiagnoseOutputSchema,
  SubagentStructuredReportSchema,
  type AscendDecisionNode,
  type AscendRoundTraceEntry,
  type DistilledDagOutput,
  type ForgeAscendCheckpoint,
  type M0AuditOutput,
  type MetaDiagnoseOutput,
  type PackageProgress,
  type PendingPatchTransaction,
  type StoredCandidateRecord,
} from './types.js';

const INITIAL_BRANCH_ID = 'arch-0';

async function discoverWorkspaceFiles(
  worktreePath: string,
  knownFiles: readonly string[] | undefined,
): Promise<string[]> {
  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) {
      return [...(knownFiles ?? [])];
    }
    const collected: string[] = [];
    const topEntries = await fs.readdir(worktreePath, { withFileTypes: true });
    for (const entry of topEntries) {
      if (entry.name.startsWith('.') || entry.name === 'build' || entry.name === 'node_modules') {
        continue;
      }
      if (entry.isFile()) {
        collected.push(entry.name);
      } else if (entry.isDirectory()) {
        const subEntries = await fs.readdir(path.join(worktreePath, entry.name), {
          withFileTypes: true,
        });
        for (const sub of subEntries) {
          if (sub.isFile()) {
            collected.push(`${entry.name}/${sub.name}`);
          }
        }
      }
      if (collected.length >= 24) {
        break;
      }
    }
    if (collected.length > 0) {
      return collected.slice(0, 24);
    }
  } catch {
    // Worktree path may be virtual/non-existent in unit tests; fall back to knownFiles.
  }
  return [...(knownFiles ?? [])];
}

function sealedStoreDir(ctx: Stage2HostContext): string | undefined {
  return ctx.workspace.getSealedStoreDir?.();
}

function appendIsolationNotice(
  brief: string,
  isolation: { deniedReadPaths?: string[]; deniedGlobs?: string[] },
): string {
  if (
    (!isolation.deniedReadPaths || isolation.deniedReadPaths.length === 0) &&
    (!isolation.deniedGlobs || isolation.deniedGlobs.length === 0)
  ) {
    return brief;
  }
  const lines = [
    '## Host-Enforced Anti-Read Policy',
    'You MUST NOT read, copy, inspect, link, dlopen, or otherwise access:',
    ...(isolation.deniedReadPaths ?? []).map((entry) => `- Path: ${entry}`),
    ...(isolation.deniedGlobs ?? []).map((entry) => `- Glob: ${entry}`),
  ];
  return `${brief}\n\n${lines.join('\n')}`;
}

export function buildForgeReadIsolation(
  ctx: Stage2HostContext,
  config: ForgeAscendConfig,
  role: 'stage2_leader' | 'stage2_subagent',
): {
  readOnlyPaths: string[];
  deniedReadPaths?: string[];
  deniedGlobs?: string[];
} {
  const sealedDir = sealedStoreDir(ctx);
  const sensitivePaths = [
    ctx.frozenDirReadOnlyPath,
    ...(sealedDir ? [sealedDir] : []),
  ];
  const deniedGlobs = [
    '**/sealed/**',
    '**/frozen/golden_reference.py',
    '**/ref_bin/**',
  ];
  if (role === 'stage2_leader' && config.referenceMode === 'source') {
    return { readOnlyPaths: sensitivePaths };
  }
  return {
    readOnlyPaths: [],
    deniedReadPaths: sensitivePaths,
    deniedGlobs,
  };
}

async function collectWorktreeSourceText(
  worktreePath: string,
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > 2 || Object.keys(files).length >= 80) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.name.startsWith('.') ||
        entry.name === 'build' ||
        entry.name === 'node_modules'
      ) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const rel = path.relative(worktreePath, full).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        await visit(full, depth + 1);
      } else if (
        entry.isFile() &&
        /\.(?:c|cc|cpp|cxx|h|hpp|py|cmake|txt|json|sh)$/i.test(entry.name)
      ) {
        try {
          const stat = await fs.stat(full);
          if (stat.size > 256 * 1024) continue;
          files[rel] = await fs.readFile(full, 'utf8');
        } catch {
          // Ignore unreadable generated files.
        }
      }
      if (Object.keys(files).length >= 80) return;
    }
  };
  await visit(worktreePath, 0);
  return files;
}

function parseStructuredOrJson<T>(
  schema: ZodType<T, ZodTypeDef, unknown>,
  structuredOutput: unknown,
  outputText: string,
): T | undefined {
  if (structuredOutput !== undefined) {
    const parsed = schema.safeParse(structuredOutput);
    if (parsed.success) {
      return parsed.data;
    }
  }

  const trimmed = outputText.trim();
  if (!trimmed) {
    return undefined;
  }

  const candidates: string[] = [trimmed];
  const fenceRegex = /```(?:json)?\s*\r?\n?([\s\S]*?)```/gi;
  const fencedMatches: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]) {
      fencedMatches.push(match[1].trim());
    }
  }
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    candidates.push(fencedMatches[i]!);
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidateJson of candidates) {
    try {
      const raw = JSON.parse(candidateJson);
      const parsed = schema.safeParse(raw);
      if (parsed.success) {
        return parsed.data;
      }
    } catch {
      // Try next JSON candidate
    }
  }
  return undefined;
}

function cloneDecisions(decisions: readonly AscendDecisionNode[]): AscendDecisionNode[] {
  return decisions.map((d) => ({
    ...d,
    dependsOn: [...d.dependsOn],
    companions: [...d.companions],
  }));
}

function listUnresolvedPlaceholderDetails(decisions: readonly AscendDecisionNode[]): string[] {
  const items: string[] = [];
  for (const d of decisions) {
    if (d.status === 'dead_end') {
      continue;
    }
    const tags = [
      ...extractPlaceholderTags(d.placeholderNote ?? ''),
      ...extractPlaceholderTags(d.action),
      ...extractPlaceholderTags(d.purpose),
    ];
    for (const tag of tags) {
      items.push(`${d.id}: [PLACEHOLDER: ${tag}]`);
    }
  }
  return items;
}

function applyPlaceholdersToBatch(
  decisions: AscendDecisionNode[],
  batchIds: ReadonlySet<string>,
  placeholders: readonly string[],
  restoredPlaceholders: readonly string[],
): void {
  if (restoredPlaceholders.length > 0) {
    const restoreAll = restoredPlaceholders.some(
      (tag) => tag.toUpperCase() === 'ALL' || tag === '*',
    );
    const normalizedRestored = restoredPlaceholders.map((t) => t.toLowerCase());

    for (const node of decisions) {
      if (restoreAll) {
        node.placeholderNote = undefined;
        continue;
      }
      if (node.placeholderNote) {
        const existingTags = extractPlaceholderTags(node.placeholderNote);
        const remaining = existingTags.filter(
          (t) => !normalizedRestored.includes(t.toLowerCase()),
        );
        node.placeholderNote =
          remaining.length > 0
            ? remaining.map((t) => `[PLACEHOLDER: ${t}]`).join('; ')
            : undefined;
      }
    }
  }

  if (placeholders.length > 0) {
    const targetNode = decisions.find((d) => batchIds.has(d.id));
    if (targetNode) {
      const existingTags = extractPlaceholderTags(targetNode.placeholderNote ?? '');
      const merged = Array.from(new Set([...existingTags, ...placeholders]));
      targetNode.placeholderNote = merged.map((t) => `[PLACEHOLDER: ${t}]`).join('; ');
    }
  }
}

function buildFallbackDag(ctx: Stage2HostContext): AscendDecisionNode[] {
  const op = ctx.frozenContract.operatorName;
  return [
    {
      id: 'D0.1',
      phase: 'M0',
      action: `Implement baseline ${op} Ascend C kernel skeleton with 32B-aligned UB buffers and FP32 accumulation`,
      purpose: 'Establish functional correctness baseline under double-golden and msSanitizer',
      triggerCondition: 'always',
      cost: 'low',
      dependsOn: [],
      companions: [],
      verifyTag: 'bisheng',
      status: 'pending',
    },
    {
      id: 'M0-gate',
      phase: 'M0',
      action: `Verify ${op} M0 correctness gate via double-golden accuracy and msSanitizer zero-error check`,
      purpose: 'Confirm green M0 baseline and collect initial msprof counters',
      triggerCondition: 'D0.1 complete and zero unresolved placeholders',
      cost: 'low',
      dependsOn: ['D0.1'],
      companions: [],
      verifyTag: 'accuracy',
      status: 'pending',
    },
    {
      id: 'D1.1',
      phase: 'M1',
      action: `Optimize ${op} UB tiling, double-buffering, and vector/cube pipeline overlap`,
      purpose: 'Reduce msprof bubbleRatio and GM-UB MTE latency',
      triggerCondition: 'M0-gate kept',
      cost: 'medium',
      dependsOn: ['M0-gate'],
      companions: [],
      verifyTag: 'msprof',
      status: 'pending',
    },
  ];
}

function mergeDagNodes(
  decisions: AscendDecisionNode[],
  updatedNodes: readonly AscendDecisionNode[],
  newNodes: readonly AscendDecisionNode[],
): AscendDecisionNode[] {
  const next = cloneDecisions(decisions);
  const byId = new Map<string, number>();
  next.forEach((n, idx) => byId.set(n.id, idx));

  for (const upd of updatedNodes) {
    const idx = byId.get(upd.id);
    if (idx !== undefined) {
      next[idx] = { ...upd, dependsOn: [...upd.dependsOn], companions: [...upd.companions] };
    } else {
      byId.set(upd.id, next.length);
      next.push({ ...upd, dependsOn: [...upd.dependsOn], companions: [...upd.companions] });
    }
  }

  for (const added of newNodes) {
    const idx = byId.get(added.id);
    if (idx !== undefined) {
      next[idx] = { ...added, dependsOn: [...added.dependsOn], companions: [...added.companions] };
    } else {
      byId.set(added.id, next.length);
      next.push({ ...added, dependsOn: [...added.dependsOn], companions: [...added.companions] });
    }
  }

  return next;
}

function synthesizeExperienceDraft(
  ctx: Stage2HostContext,
  state: ForgeAscendCheckpoint,
  reason?: string,
  explicitDraft?: RefactorExperienceDraft,
): RefactorExperienceDraft | undefined {
  if (explicitDraft) {
    return RefactorExperienceDraftSchema.parse(explicitDraft);
  }
  const best = state.globalBest;
  if (!best) {
    return undefined;
  }

  const inputSummary = ctx.frozenContract.inputs
    .map((inp) => `${inp.name}:${JSON.stringify(inp.targetShapes[0] ?? [])} ${inp.dtype}`)
    .join(', ');

  const firstEta = state.trace.find((t) => t.metrics?.etaHw !== undefined)?.metrics?.etaHw;

  return RefactorExperienceDraftSchema.parse({
    taskId: ctx.taskId,
    operatorName: ctx.frozenContract.operatorName,
    operatorCategory: ctx.frozenContract.operatorCategory ?? 'general',
    inputShapeSummary: inputSummary || 'unknown',
    initialBottleneck:
      state.initialBottleneck ?? best.metrics.profiling?.primaryBottleneck ?? 'balanced',
    refactorAction:
      reason || best.summary || 'Forge-Ascend dual-layer DAG Ascend C optimization',
    architectureSummary: best.summary || `Best candidate on branch ${best.branchId}`,
    etaHwBefore: firstEta,
    etaHwAfter: best.metrics.etaHw,
    gainOpt: best.metrics.gainVsFirst,
    speedupVsBase: best.metrics.speedupVsBase,
    tags: [
      best.branchId,
      ctx.frozenContract.theoreticalCost.dominantUnit,
      'forge-ascend-loop',
    ],
  });
}

function extractSubagentReport(
  structuredOutput: unknown,
  outputText: string,
  fallbackObjective: string,
): {
  changeSummary: string;
  isScaffold: boolean;
  placeholders: string[];
  restoredPlaceholders: string[];
  packageProgress?: PackageProgress;
} {
  const parsed = SubagentStructuredReportSchema.safeParse(structuredOutput);
  const textPlaceholders = extractPlaceholderTags(outputText);
  const textRestored = extractRestoredTags(outputText);
  const textProgress = extractPackageProgress(outputText);

  if (parsed.success) {
    const d = parsed.data;
    const changeSummary =
      d.changeSummary?.trim().slice(0, 280) ||
      outputText.trim().slice(0, 280) ||
      fallbackObjective.slice(0, 280);
    return {
      changeSummary,
      isScaffold: d.isScaffold,
      placeholders: Array.from(new Set([...d.placeholders, ...textPlaceholders])),
      restoredPlaceholders: Array.from(new Set([...d.restoredPlaceholders, ...textRestored])),
      packageProgress: d.packageProgress ?? textProgress,
    };
  }

  return {
    changeSummary: outputText.trim().slice(0, 280) || fallbackObjective.slice(0, 280),
    isScaffold: /\[SCAFFOLD\]/i.test(outputText),
    placeholders: textPlaceholders,
    restoredPlaceholders: textRestored,
    packageProgress: textProgress,
  };
}

/**
 * Strategy A: Forge-Ascend Dual-Layer DAG Strategy (`forge-ascend-loop`).
 * Adapts ForgeKernel's milestone DAG, prefix reuse, placeholder gate, companion package
 * rollback exemption, mandatory M0 audit-on-green, and transactional outer-loop patching
 * onto Stage 2 SPI without modifying `Stage2HostContext`.
 */
export class ForgeAscendLoopStrategy implements Stage2StrategyPlugin<ForgeAscendConfig> {
  readonly id = 'forge-ascend-loop';
  readonly displayName = 'Forge-Ascend Dual-Layer DAG Optimization';
  readonly version = '0.1.0';
  readonly configSchema = ForgeAscendConfigSchema;
  readonly optionKeys = [
    'enableOuterLoop','enableRag','enableMultiFidelity','enableFailureTriage',
    'enableCrossBranchCrossover','plateauWindowW','stagnationWindowW','maxBranchesK',
    'pPeakOpsPerSec','bPeakBytesPerSec','hardwarePeakOps','hardwarePeakBytes',
    'maxFruitlessReopens','enableM0AuditOnGreen','enableCompanionPackageExemption',
    'maxTotalRounds','parallelBranches','maxDebugRetries','minGainPct','referenceMode',
    'generationStartMode','enableM0HardFreeze','maxGenerations','stepRatio','noiseFloorPct',
    'generationIndex','localEvalQuotaPerRound',
    'initialSealedRef','initialRefInspection',
  ];
  readonly capabilities: Stage2StrategyCapabilities = {
    supportsReworkResume: true,
    supportsMultiBranch: true,
    supportsLiveSteering: true,
    supportsCheckpointResume: true,
    supportsRagToggle: true,
    supportsOuterLoopToggle: true,
    supportsParallelExecution: false,
    supportsMultiFidelity: true,
  };

  private readonly pendingSteering: HumanSteeringMessage[] = [];
  private activeSession: AgentSessionHandle | undefined;
  private aborted = false;
  private abortReason: AbortReason | undefined;

  async onHumanSteering(message: HumanSteeringMessage): Promise<void> {
    if (this.activeSession?.steer) {
      try {
        await this.activeSession.steer(`[${message.messageId}] ${message.instruction}`);
        return;
      } catch {
        // Queue for next Leader or Subagent turn.
      }
    }
    this.pendingSteering.push(message);
  }

  async onAbort(reason: AbortReason): Promise<void> {
    this.aborted = true;
    this.abortReason = reason;
    if (this.activeSession) {
      try {
        await this.activeSession.abort(reason.message);
      } catch {
        // Ignore teardown abort errors.
      }
    }
  }

  private async queryKbMechanisms(
    ctx: Stage2HostContext,
    symptom: string,
  ): Promise<HardwareMechanismEntry[]> {
    if (!ctx.rag.queryMechanisms) return [];
    try {
      return await ctx.rag.queryMechanisms({ symptom, topK: 5 });
    } catch {
      return [];
    }
  }

  private kbMechanismMarkdown(
    mechanisms: readonly HardwareMechanismEntry[],
  ): string {
    if (mechanisms.length === 0) return '';
    return [
      '## Certified Hardware Mechanism KB',
      ...mechanisms.map(
        (entry) =>
          `- KB:${entry.id} [${entry.status}] ${entry.title}: ${entry.mechanism}`,
      ),
    ].join('\n');
  }

  private async resolveGroundedReopenPrice(
    ctx: Stage2HostContext,
    price: ReopenPrice | undefined,
  ): Promise<ReopenPrice | undefined> {
    if (!price || price.kind !== 'kb_entry') return price;
    if (!price.kbEntryId || !ctx.rag.queryMechanisms) return undefined;
    try {
      const entries = await ctx.rag.queryMechanisms({ topK: 1000 });
      return entries.some((entry) => entry.id === price.kbEntryId) ? price : undefined;
    } catch {
      return undefined;
    }
  }

  private isInterrupted(ctx: Stage2HostContext): boolean {
    return this.aborted || ctx.abortSignal.aborted;
  }

  private async saveCheckpoint(
    ctx: Stage2HostContext,
    state: ForgeAscendCheckpoint,
  ): Promise<void> {
    const branchIds = Array.from(
      new Set([...state.initializedBranches, state.activeBranchId, ...Object.keys(state.branchBestRecords)]),
    ).filter((id) => id.length > 0);

    const branches: Stage2PublicBranchSnapshot[] = branchIds.map((branchId) => {
      const rec = state.branchBestRecords[branchId];
      return {
        branchId,
        status: branchId === state.activeBranchId ? 'active' : 'open',
        bestLatencyUs: rec?.metrics.medianLatencyUs,
        bestCandidateRef: state.branchBestRefs[branchId] ?? rec?.candidateRef,
        bottleneck: rec?.metrics.profiling?.primaryBottleneck,
        mechanismSummary: rec?.summary,
      };
    });

    state.publicSnapshot = Stage2PublicSnapshotSchema.parse({
      strategyId: this.id,
      activeBranchId: state.activeBranchId,
      branches,
      rungStats: { ...state.rungStats },
      deadEnds: state.deadEndDirections.map((d) => ({
        direction: d.direction,
        reason: d.reason,
        round: d.round,
      })),
      dagNodes: state.decisions.map((d) => ({
        id: d.id,
        title: `${d.id}: ${d.action}`,
        status: d.status,
        milestoneType: d.phase,
        dependsOn: [...d.dependsOn],
        outcome: d.status === 'kept' ? 'kept' : d.status === 'dead_end' ? 'dead_end' : undefined,
      })),
      triageHistory: [...state.triageHistory],
      m0Status: {
        frozen: state.m0Frozen,
        version: state.m0Version,
        audited: state.m0Audited,
        ...(state.m0AuditHistory.at(-1)?.verdict
          ? { lastAuditVerdict: state.m0AuditHistory.at(-1)!.verdict }
          : {}),
        ...(state.m0Contract
          ? {
              contractSummary: [
                state.m0Contract.kernelSplit.join(' → '),
                state.m0Contract.tileShape.summary,
                state.m0Contract.corePartition.summary,
              ]
                .filter((entry): entry is string => Boolean(entry))
                .join(' | '),
            }
          : {}),
      },
      ...(state.activeRefInspection
        ? { refInspection: state.activeRefInspection }
        : {}),
    });

    await ctx.state.saveStrategyCheckpoint(state);
  }

    createInstance(): ForgeAscendLoopStrategy {
    return new ForgeAscendLoopStrategy();
  }

async execute(ctx: Stage2HostContext, rawConfig: ForgeAscendConfig): Promise<Stage2Outcome> {
    const config = ForgeAscendConfigSchema.parse(rawConfig ?? {});
    this.aborted = false;
    this.abortReason = undefined;

    const loaded = await ctx.state.loadStrategyCheckpoint<ForgeAscendCheckpoint>();
    const state = this.initializeState(ctx, loaded, config);

    if (this.isInterrupted(ctx)) {
      await this.saveCheckpoint(ctx, state);
      return { kind: 'interrupted', checkpointSaved: true };
    }

    const initBranch = await this.ensureBranchReady(ctx, state, state.activeBranchId, config);
    if (!initBranch.ok) {
      return initBranch.failure;
    }

    // Phase 0.1: Static CANN specification recall (gated strictly by enableRag).
    if (!state.staticSpecsQueried && config.enableRag && ctx.rag.enabled) {
      const snippets = await ctx.rag.queryStaticSpecs({
        queryText: `${ctx.frozenContract.operatorName} ${ctx.frozenContract.mathSpec} Ascend C UB alignment TQue`,
        operatorCategory: ctx.frozenContract.operatorCategory,
        dtypes: ctx.frozenContract.inputs.map((i) => i.dtype),
        topK: 5,
      });
      await ctx.state.emitEvent({
        kind: 'rag.hit',
        queryKind: 'static_specs',
        hitCount: snippets.length,
        snippetIds: snippets.map((s) => s.id),
      });
      state.staticSpecs = snippets;
      state.staticSpecsQueried = true;
      await this.saveCheckpoint(ctx, state);
    }

    const leaderHarness = ctx.harnesses.resolveForRole('stage2_leader');
    const leaderIsolation = buildForgeReadIsolation(ctx, config, 'stage2_leader');
    const leaderStaticBrief = appendIsolationNotice(
      buildForgeLeaderStaticBrief(ctx, state.staticSpecs, config),
      leaderIsolation,
    );

    // Phase 0.2: Distill initial M0 -> M1..Mk DAG if checkpoint has no decisions yet.
    if (state.decisions.length === 0) {
      const distillOutcome = await this.distillInitialDag(
        ctx,
        leaderHarness,
        leaderStaticBrief,
        state,
        initBranch.branch,
        config,
      );
      if (distillOutcome.interrupted) {
        await this.saveCheckpoint(ctx, state);
        return { kind: 'interrupted', checkpointSaved: true };
      }
      if (distillOutcome.fatalFailure) {
        await this.saveCheckpoint(ctx, state);
        return { kind: 'failed', ...distillOutcome.fatalFailure };
      }
      state.decisions = distillOutcome.decisions;
      state.milestoneVersion = Math.max(1, state.milestoneVersion);
      await this.saveCheckpoint(ctx, state);
    }

    // Unconditionally inject high-priority Stage 3 rework node when unresolved reworkDiagnostic is present,
    // even if pending M1/M2 nodes already exist in the DAG.
    if (ctx.reworkDiagnostic && !state.reworkResolvedInRevision) {
      const reworkId = `rework-r${ctx.stageRevision}`;
      const existingIdx = state.decisions.findIndex((d) => d.id === reworkId);
      const existingNode = existingIdx >= 0 ? state.decisions[existingIdx] : undefined;
      if (!existingNode || (existingNode.status !== 'pending' && existingNode.status !== 'reopened')) {
        if (existingIdx >= 0) {
          state.decisions.splice(existingIdx, 1);
        }
        state.decisions.unshift({
          id: reworkId,
          phase: 'M0',
          action: `Resolve Stage 3 rejection (${ctx.reworkDiagnostic.failedGates.join(', ')}) for ${ctx.reworkDiagnostic.candidateRef}`,
          purpose: 'Pass all Stage 3 verification gates cleanly',
          triggerCondition: 'Stage 3 rejection rework',
          cost: 'low',
          dependsOn: [],
          companions: [],
          verifyTag: 'accuracy',
          status: 'reopened',
        });
        await this.saveCheckpoint(ctx, state);
      }
    }

    while (state.roundsInRevision < config.maxTotalRounds) {
      if (this.isInterrupted(ctx)) {
        await this.saveCheckpoint(ctx, state);
        return { kind: 'interrupted', checkpointSaved: true };
      }

      let readyBatch = pickReadyDecisionBatch(state.decisions);
      let plateau = detectSegmentPlateau(
        state.trace,
        config.plateauWindowW,
        config.minGainPct,
        state.segmentStartRound,
      );
      let constantOutputFlag = detectConstantOutputError(state.trace, 3);

      // Settle open transactional patch when its segment finishes, plateaus, hits constant output errors,
      // or suffers a proven architectural perf_regression / repeated patch failures.
      const patchTraceEntries = state.openPendingPatch
        ? state.trace.filter(
            (t) =>
              t.round >= state.openPendingPatch!.startRound &&
              t.branchId === state.openPendingPatch!.targetBranchId,
          )
        : [];
      const lastPatchEntry = patchTraceEntries[patchTraceEntries.length - 1];
      const patchFailedOutright = Boolean(
        state.openPendingPatch &&
          lastPatchEntry?.verdict === 'REVERT' &&
          (lastPatchEntry.failureSignature === 'perf_regression' ||
            patchTraceEntries.filter((t) => t.verdict === 'REVERT').length >= 2),
      );

      if (
        state.openPendingPatch &&
        (readyBatch.length === 0 ||
          plateau.isPlateau ||
          constantOutputFlag ||
          patchFailedOutright)
      ) {
        const settled = await this.settlePendingPatch(ctx, state, config);
        await this.saveCheckpoint(ctx, state);
        if (settled.circuitBreakerTripped) {
          const outcome = this.tryBuildConvergedOutcome(
            ctx,
            state,
            `Converged via fruitless-reopen fuse (${state.fruitlessReopenStreak}/${config.maxFruitlessReopens}).`,
          );
          if (outcome) {
            return outcome;
          }
          return {
            kind: 'budget_exhausted',
            bestCandidateRef: state.globalBest?.candidateRef,
            summary: `Fruitless reopen circuit breaker tripped (${state.fruitlessReopenStreak}/${config.maxFruitlessReopens}) without a verified candidate.`,
          };
        }

        readyBatch = pickReadyDecisionBatch(state.decisions);
        plateau = detectSegmentPlateau(
          state.trace,
          config.plateauWindowW,
          config.minGainPct,
          state.segmentStartRound,
        );
        constantOutputFlag = detectConstantOutputError(state.trace, 3);
      }

      // Outer Meta Loop: triggered on DAG exhaustion, segment plateau, or constant_output_flag.
      if (readyBatch.length === 0 || plateau.isPlateau || constantOutputFlag) {
        const metaResult = await this.runOuterMetaLoop(
          ctx,
          leaderHarness,
          leaderStaticBrief,
          state,
          plateau.reason,
          constantOutputFlag,
          config,
        );
        if (metaResult.kind === 'outcome') {
          await this.saveCheckpoint(ctx, state);
          return metaResult.outcome;
        }
        if (metaResult.kind === 'continue_loop') {
          await this.saveCheckpoint(ctx, state);
          continue;
        }
        readyBatch = pickReadyDecisionBatch(state.decisions);
        if (readyBatch.length === 0) {
          const converged = this.tryBuildConvergedOutcome(
            ctx,
            state,
            'DAG exhausted with verified candidate.',
          );
          if (converged) {
            await this.saveCheckpoint(ctx, state);
            return converged;
          }
          break;
        }
      }

      // Inner Loop execution for the selected ready decision batch.
      const nextRound = state.currentRound + 1;
      const activeBranchReady = await this.ensureBranchReady(ctx, state, state.activeBranchId, config);
      if (!activeBranchReady.ok) {
        return activeBranchReady.failure;
      }

      const steeringBatch = this.pendingSteering.splice(0, this.pendingSteering.length);
      const innerResult = await this.executeInnerBatch(
        ctx,
        state,
        activeBranchReady.branch,
        readyBatch,
        nextRound,
        steeringBatch,
        constantOutputFlag,
        config,
      );

      if (innerResult.interrupted) {
        await this.saveCheckpoint(ctx, state);
        return { kind: 'interrupted', checkpointSaved: true };
      }
      if (innerResult.fatalFailure) {
        await this.saveCheckpoint(ctx, state);
        return { kind: 'failed', ...innerResult.fatalFailure };
      }
      if (innerResult.budgetExhausted) {
        await this.saveCheckpoint(ctx, state);
        return {
          kind: 'budget_exhausted',
          bestCandidateRef: state.globalBest?.candidateRef,
          candidateId: state.globalBest?.candidateId,
          branchId: state.globalBest?.branchId,
          metrics: state.globalBest?.metrics,
          summary: innerResult.budgetReason ?? 'Evaluation budget exhausted during inner batch.',
        };
      }

      state.currentRound = nextRound;
      state.roundsInRevision += 1;
      await this.saveCheckpoint(ctx, state);

      if (
        innerResult.justTurnedGreen &&
        config.enableM0HardFreeze &&
        !state.m0Frozen
      ) {
        const sourceText = await collectWorktreeSourceText(activeBranchReady.branch.worktreePath);
        const abusesPipeAll = Object.values(sourceText).some((text) =>
          /PipeBarrier\s*<\s*PIPE_ALL\s*>/.test(text),
        );
        if (!hasUnresolvedPlaceholders(state.decisions) && !abusesPipeAll) {
          const m0Contract = state.decisions.find(
            (node) => node.phase === 'M0' && node.m0Contract,
          )?.m0Contract;
          if (m0Contract) {
            state.m0Contract = m0Contract;
          }
          state.m0Frozen = true;
          state.m0Version += 1;
          await ctx.state.emitEvent({
            kind: 'm0.frozen',
            branchId: activeBranchReady.branch.branchId,
            version: state.m0Version,
          });
          await this.saveCheckpoint(ctx, state);
        } else {
          state.lastFeedback = abusesPipeAll
            ? 'M0 static audit rejected: PipeBarrier<PIPE_ALL>() abuse detected; M0 remains unfrozen.'
            : 'M0 static audit rejected: unresolved placeholders remain; M0 remains unfrozen.';
        }
      }

      // Mandatory M0 Audit-on-Green on first verified green transition.
      if (innerResult.justTurnedGreen && config.enableM0AuditOnGreen && !state.m0Audited) {
        const auditRes = await this.runM0AuditOnGreen(
          ctx,
          leaderHarness,
          leaderStaticBrief,
          state,
          activeBranchReady.branch,
          config,
        );
        state.m0Audited = state.m0Frozen;
        await this.saveCheckpoint(ctx, state);
        if (auditRes.interrupted) {
          return { kind: 'interrupted', checkpointSaved: true };
        }
        if (auditRes.fatalFailure) {
          return { kind: 'failed', ...auditRes.fatalFailure };
        }
      }

      if (
        isExplicitTargetMet(ctx.frozenContract, state.globalBest?.metrics) &&
        (!ctx.reworkDiagnostic || state.reworkResolvedInRevision)
      ) {
        if (state.openPendingPatch) {
          await this.settlePendingPatch(ctx, state, config);
          await this.saveCheckpoint(ctx, state);
        }
        const converged = this.tryBuildConvergedOutcome(
          ctx,
          state,
          'Explicit delivery target satisfied.',
        );
        if (converged) {
          return converged;
        }
      }
    }

    if (state.openPendingPatch) {
      await this.settlePendingPatch(ctx, state, config);
      await this.saveCheckpoint(ctx, state);
    }

    if (ctx.frozenContract.deliveryMode.kind === 'budget_optimal') {
      const converged = this.tryBuildConvergedOutcome(
        ctx,
        state,
        `Reached maxTotalRounds=${config.maxTotalRounds} with verified candidate.`,
      );
      if (converged) {
        return converged;
      }
    }

    return {
      kind: 'budget_exhausted',
      bestCandidateRef: state.globalBest?.candidateRef,
      summary: `Reached maxTotalRounds=${config.maxTotalRounds} without satisfying convergence criteria.`,
    };
  }

  private initializeState(
    ctx: Stage2HostContext,
    loaded: ForgeAscendCheckpoint | undefined,
    config: ForgeAscendConfig,
  ): ForgeAscendCheckpoint {
    if (!loaded) {
      const initialBranchId =
        config.generationIndex > 0
          ? `gen-${config.generationIndex}-${INITIAL_BRANCH_ID}`
          : INITIAL_BRANCH_ID;
      return {
        stageRevision: ctx.stageRevision,
        currentRound: 0,
        roundsInRevision: 0,
        segmentStartRound: 1,
        activeBranchId: initialBranchId,
        nextBranchIndex: 1,
        lineageGreen: false,
        m0Audited: false,
        milestoneVersion: 0,
        decisions: [],
        trace: [],
        branchBestRefs: {},
        branchBestRecords: {},
        branchWorkingRefs: {},
        initializedBranches: [],
        deadEndDirections: [],
        fruitlessReopenStreak: 0,
        staticSpecsQueried: false,
        staticSpecs: [],
        lastRefactorCases: [],
        reworkResolvedInRevision: !ctx.reworkDiagnostic,
        rungStats: createEmptyRungStats(),
        triageHistory: [],
        branchSessionIds: {},
        branchDebugRetries: {},
        branchTriageFeedback: {},
        branchWorkspaceFiles: {},
        m0Frozen: false,
        m0Version: 0,
        m0AuditHistory: [],
        generationIndex: config.generationIndex,
        ...(config.initialSealedRef
          ? { activeSealedRef: config.initialSealedRef }
          : {}),
        ...(config.initialRefInspection
          ? { activeRefInspection: config.initialRefInspection }
          : {}),
      };
    }

    const normalized = ForgeAscendCheckpointSchema.parse(loaded);
    const crossGenerationCleanSlate =
      config.generationIndex > normalized.generationIndex &&
      config.generationStartMode === 'clean-slate';
    const generationOverlay = {
      generationIndex: Math.max(normalized.generationIndex, config.generationIndex),
      ...(config.initialSealedRef
        ? { activeSealedRef: config.initialSealedRef }
        : {}),
      ...(config.initialRefInspection
        ? { activeRefInspection: config.initialRefInspection }
        : {}),
      ...(crossGenerationCleanSlate
        ? {
            activeBranchId: `gen-${config.generationIndex}-${INITIAL_BRANCH_ID}`,
            decisions: [],
            trace: [],
            globalBest: undefined,
            branchBestRefs: {},
            branchBestRecords: {},
            branchWorkingRefs: {},
            initializedBranches: [],
            deadEndDirections: [],
            openPendingPatch: undefined,
            m0Frozen: false,
            m0Audited: false,
            m0Version: 0,
            m0Contract: undefined,
            m0AuditHistory: [],
          }
        : {}),
    };
    if (normalized.stageRevision !== ctx.stageRevision) {
      return {
        ...normalized,
        ...generationOverlay,
        stageRevision: ctx.stageRevision,
        roundsInRevision: 0,
        reworkResolvedInRevision: !ctx.reworkDiagnostic,
        lastFeedback: ctx.reworkDiagnostic
          ? formatRejectionDiagnostic(ctx.reworkDiagnostic)
          : normalized.lastFeedback,
      };
    }

    return {
      ...normalized,
      ...generationOverlay,
      decisions: cloneDecisions(normalized.decisions),
      trace: [...normalized.trace],
      branchBestRefs: { ...normalized.branchBestRefs },
      branchBestRecords: { ...normalized.branchBestRecords },
      branchWorkingRefs: { ...normalized.branchWorkingRefs },
      initializedBranches: [...normalized.initializedBranches],
      deadEndDirections: [...normalized.deadEndDirections],
      staticSpecs: [...normalized.staticSpecs],
      lastRefactorCases: [...normalized.lastRefactorCases],
      rungStats: { ...normalized.rungStats },
      triageHistory: [...normalized.triageHistory],
      branchSessionIds: { ...normalized.branchSessionIds },
      branchDebugRetries: { ...normalized.branchDebugRetries },
      branchTriageFeedback: { ...normalized.branchTriageFeedback },
      branchWorkspaceFiles: { ...normalized.branchWorkspaceFiles },
    };
  }

  private async ensureBranchReady(
    ctx: Stage2HostContext,
    state: ForgeAscendCheckpoint,
    branchId: string,
    config: ForgeAscendConfig,
    fromCandidateRef?: string,
  ): Promise<
    | { ok: true; branch: BranchWorkspaceHandle }
    | { ok: false; failure: Stage2Outcome }
  > {
    const { branch } = await ensureBranchExists(ctx, branchId, fromCandidateRef, {
      cleanSlate: config.generationStartMode === 'clean-slate',
    });
    const alreadyInit =
      state.initializedBranches.includes(branchId) || Boolean(fromCandidateRef);

    if (!alreadyInit) {
      const initRes = await ctx.toolchain.initOperatorProject(branchId, {
        skeletonOnly: config.generationStartMode === 'clean-slate',
      });
      if (!initRes.ok) {
        return {
          ok: false,
          failure: {
            kind: 'failed',
            errorCode: 'TOOLCHAIN_BUILD_ERROR',
            retryable: true,
            message: initRes.message ?? `Failed to initialize operator project on ${branchId}`,
          },
        };
      }
      state.initializedBranches.push(branchId);
      state.branchWorkspaceFiles[branchId] = initRes.generatedFiles;
      await this.saveCheckpoint(ctx, state);
    } else if (!state.initializedBranches.includes(branchId)) {
      state.initializedBranches.push(branchId);
    }

    return { ok: true, branch };
  }

  private async distillInitialDag(
    ctx: Stage2HostContext,
    leaderHarness: ReturnType<Stage2HostContext['harnesses']['resolveForRole']>,
    leaderStaticBrief: string,
    state: ForgeAscendCheckpoint,
    branch: BranchWorkspaceHandle,
    config: ForgeAscendConfig,
  ): Promise<{
    interrupted: boolean;
    fatalFailure?: { errorCode: string; retryable: boolean; message: string };
    decisions: AscendDecisionNode[];
  }> {
    const rooflineMarkdown = renderRooflineAnalysis(
      ctx.frozenContract,
      state.globalBest?.metrics,
      config.pPeakOpsPerSec,
      config.bPeakBytesPerSec,
    );
    const steeringBatch = this.pendingSteering.splice(0, this.pendingSteering.length);
    const kbMarkdown = this.kbMechanismMarkdown(
      await this.queryKbMechanisms(
        ctx,
        `${ctx.frozenContract.operatorName} ${ctx.frozenContract.operatorCategory ?? ''} bottleneck`,
      ),
    );
    const perTurnPrompt = [
      buildDistillDagPrompt(ctx, {
      rooflineMarkdown,
      archRefMarkdown: renderBinaryInspectionSummary(state.activeRefInspection),
      ...(state.ratioVsReference !== undefined
        ? { ratioVsReference: state.ratioVsReference }
        : {}),
      reworkDiagnostic:
        ctx.reworkDiagnostic && !state.reworkResolvedInRevision
          ? ctx.reworkDiagnostic
          : undefined,
      pendingSteering: steeringBatch,
      }),
      kbMarkdown,
    ]
      .filter(Boolean)
      .join('\n\n');

    const turnResult = await runHarnessTurn(
      leaderHarness,
      {
        dispatchId: `forge-distill-${ctx.taskId}-r${ctx.stageRevision}`,
        role: 'stage2_leader',
        workingDirectory: branch.worktreePath,
        ...buildForgeReadIsolation(ctx, config, 'stage2_leader'),
        permissionMode: 'read_only',
        staticBriefMarkdown: leaderStaticBrief,
        perTurnPrompt,
        outputSchema: DistilledDagOutputSchema,
        abortSignal: ctx.abortSignal,
      },
      {
        onSessionStarted: (s) => {
          this.activeSession = s;
        },
        onSessionEnded: () => {
          this.activeSession = undefined;
        },
        isAborted: () => this.aborted,
      },
    );

    const { execResult } = turnResult;
    if (execResult.providerSessionId && !execResult.resumeRejected) {
      state.leaderProviderSessionId = execResult.providerSessionId;
    }

    if (execResult.status === 'interrupted' || this.isInterrupted(ctx)) {
      return { interrupted: true, decisions: [] };
    }
    if (
      execResult.status === 'failed' &&
      (execResult.errorCode === 'AUTH_FAILED' || execResult.errorCode === 'PERMISSION_DENIED')
    ) {
      return {
        interrupted: false,
        fatalFailure: {
          errorCode: execResult.errorCode,
          retryable: false,
          message: execResult.errorMessage ?? 'Leader distill failed fatally',
        },
        decisions: [],
      };
    }

    const parsed = parseStructuredOrJson<DistilledDagOutput>(
      DistilledDagOutputSchema,
      execResult.structuredOutput,
      execResult.outputText,
    );
    return {
      interrupted: false,
      decisions: parsed ? parsed.decisions : buildFallbackDag(ctx),
    };
  }

  private async runM0AuditOnGreen(
    ctx: Stage2HostContext,
    leaderHarness: ReturnType<Stage2HostContext['harnesses']['resolveForRole']>,
    leaderStaticBrief: string,
    state: ForgeAscendCheckpoint,
    branch: BranchWorkspaceHandle,
    config: ForgeAscendConfig,
  ): Promise<{
    interrupted: boolean;
    fatalFailure?: { errorCode: string; retryable: boolean; message: string };
  }> {
    const traceTableMarkdown = renderMsprofTraceTable(state.trace);
    const rooflineMarkdown = renderRooflineAnalysis(
      ctx.frozenContract,
      state.globalBest?.metrics,
      config.pPeakOpsPerSec,
      config.bPeakBytesPerSec,
    );

    const canResume =
      leaderHarness.getCapabilities().supportsSessionResume &&
      Boolean(state.leaderProviderSessionId);

    const turnResult = await runHarnessTurn(
      leaderHarness,
      {
        dispatchId: `forge-m0audit-${ctx.taskId}-r${ctx.stageRevision}-round${state.currentRound}`,
        role: 'stage2_leader',
        workingDirectory: branch.worktreePath,
        ...buildForgeReadIsolation(ctx, config, 'stage2_leader'),
        permissionMode: 'read_only',
        resumeSessionId: canResume ? state.leaderProviderSessionId : undefined,
        staticBriefMarkdown: leaderStaticBrief,
        perTurnPrompt: buildM0AuditPrompt(ctx, {
          decisions: state.decisions,
          traceTableMarkdown,
          rooflineMarkdown,
          latestCandidateRef: state.globalBest?.candidateRef,
          archRefMarkdown: renderBinaryInspectionSummary(state.activeRefInspection),
          ...(state.m0Contract ? { m0Contract: state.m0Contract } : {}),
          ...(state.ratioVsReference !== undefined
            ? { ratioVsReference: state.ratioVsReference }
            : {}),
        }),
        outputSchema: M0AuditOutputSchema,
        abortSignal: ctx.abortSignal,
      },
      {
        onSessionStarted: (s) => {
          this.activeSession = s;
        },
        onSessionEnded: () => {
          this.activeSession = undefined;
        },
        isAborted: () => this.aborted,
      },
    );

    const { execResult } = turnResult;
    if (execResult.providerSessionId && !execResult.resumeRejected) {
      state.leaderProviderSessionId = execResult.providerSessionId;
    } else if (execResult.resumeRejected) {
      state.leaderProviderSessionId = undefined;
    }

    if (execResult.status === 'interrupted' || this.isInterrupted(ctx)) {
      return { interrupted: true };
    }
    if (
      execResult.status === 'failed' &&
      (execResult.errorCode === 'AUTH_FAILED' || execResult.errorCode === 'PERMISSION_DENIED')
    ) {
      return {
        interrupted: false,
        fatalFailure: {
          errorCode: execResult.errorCode,
          retryable: false,
          message: execResult.errorMessage ?? 'Leader M0 audit failed fatally',
        },
      };
    }

    const parsed = parseStructuredOrJson<M0AuditOutput>(
      M0AuditOutputSchema,
      execResult.structuredOutput,
      execResult.outputText,
    );

    if (!parsed || parsed.verdict === 'OK') {
      state.lastFeedback = parsed
        ? `M0 Audit OK: ${parsed.diagnosis}`
        : 'M0 Audit passed (default OK).';
      state.m0AuditHistory.push({
        round: state.currentRound,
        m0Version: state.m0Version,
        verdict: parsed?.verdict ?? 'OK',
        diagnosis: parsed?.diagnosis ?? 'default OK',
        ...(parsed?.attributions
          ? { attributionsCount: parsed.attributions.length }
          : {}),
      });
      return { interrupted: false };
    }

    state.m0AuditHistory.push({
      round: state.currentRound,
      m0Version: state.m0Version,
      verdict: parsed.verdict,
      diagnosis: parsed.diagnosis,
      ...(parsed.attributions
        ? { attributionsCount: parsed.attributions.length }
        : {}),
    });

    // Apply structural updates from M0 Audit if permitted.
    const canReopen =
      config.enableOuterLoop && state.fruitlessReopenStreak < config.maxFruitlessReopens;

    if (parsed.verdict === 'R1' && !canReopen) {
      state.lastFeedback = `M0 Audit suggested R1 (${parsed.diagnosis}), but outer loop/reopen fuse blocked it.`;
      return { interrupted: false };
    }

    const groundedReopenPrice = await this.resolveGroundedReopenPrice(
      ctx,
      parsed.reopenPrice,
    );
    if (parsed.verdict === 'R1' && parsed.reopenIds.length > 0) {
      const guard = validateM0ReopenGuard(state.decisions, parsed.reopenIds, {
        m0Frozen: state.m0Frozen,
        enableM0HardFreeze: config.enableM0HardFreeze,
        ...(groundedReopenPrice ? { reopenPrice: groundedReopenPrice } : {}),
      });
      if (!guard.allowed) {
        await ctx.state.emitEvent({
          kind: 'm0.reopen_denied',
          branchId: state.activeBranchId,
          reason: guard.reason ?? 'M0 reopen denied',
          reopenIds: [...parsed.reopenIds],
        });
        state.lastFeedback = guard.reason ?? 'M0 reopen denied';
        return { interrupted: false };
      }
      state.m0Frozen = false;
      state.m0Audited = false;
      await ctx.state.emitEvent({
        kind: 'm0.reopened',
        branchId: state.activeBranchId,
        version: state.m0Version,
        reopenIds: [...parsed.reopenIds],
        priceKind: groundedReopenPrice?.kind ?? 'measured_evidence',
        priceSource: groundedReopenPrice?.source ?? 'unknown',
      });
    }

    const prePatchSnapshot = cloneDecisions(state.decisions);
    if (parsed.updatedNodes.length > 0 || parsed.newNodes.length > 0) {
      state.decisions = mergeDagNodes(state.decisions, parsed.updatedNodes, parsed.newNodes);
    }

    if (parsed.verdict === 'R1' && parsed.reopenIds.length > 0) {
      state.decisions = computeReopenClosure(state.decisions, parsed.reopenIds);
      await this.openPatchFromMeta(ctx, state, config, {
        causeClass: 'M0_AUDIT_R1',
        reopenedIds: parsed.reopenIds,
        prePatchSnapshot,
        newBranchName: parsed.newBranchName,
        targetLocus: parsed.targetLocus ?? parsed.reopenIds.join(','),
        directionSummary: parsed.directionSummary ?? parsed.diagnosis,
        ...(groundedReopenPrice ? { reopenPrice: groundedReopenPrice } : {}),
      });
    } else if (parsed.reopenIds.length > 0 && canReopen) {
      state.decisions = computeReopenClosure(state.decisions, parsed.reopenIds);
    }

    state.lastFeedback = `M0 Audit [${parsed.verdict}]: ${parsed.diagnosis}`;
    return { interrupted: false };
  }

  private async settlePendingPatch(
    ctx: Stage2HostContext,
    state: ForgeAscendCheckpoint,
    config: ForgeAscendConfig,
  ): Promise<{ circuitBreakerTripped: boolean }> {
    const patch = state.openPendingPatch;
    if (!patch) {
      return { circuitBreakerTripped: false };
    }

    const judgment = judgePendingPatch(state, config.minGainPct);
    if (judgment.verdict === 'KEEP_PATCH') {
      state.fruitlessReopenStreak = 0;
      state.milestoneVersion += 1;
      state.openPendingPatch = undefined;
      state.segmentStartRound = state.currentRound + 1;
      state.lastFeedback = `Patch ${patch.patchId} KEPT: ${judgment.reason}`;
      return { circuitBreakerTripped: false };
    }

    if (judgment.verdict === 'HOLD_PATCH') {
      const lastTrace = state.trace[state.trace.length - 1];
      const inFlight = Boolean(
        lastTrace?.packageProgress && lastTrace.packageProgress.k < lastTrace.packageProgress.n,
      );
      if (!inFlight) {
        state.openPendingPatch = undefined;
        state.segmentStartRound = state.currentRound + 1;
      }
      state.lastFeedback = `Patch ${patch.patchId} HELD: ${judgment.reason}`;
      return { circuitBreakerTripped: false };
    }

    // REVERT_PATCH: restore decisions snapshot, rollback Git candidate ref, record dead end, trip streak.
    if (patch.decisionsSnapshot) {
      state.decisions = cloneDecisions(patch.decisionsSnapshot);
    }

    if (patch.prePatchCandidateRef) {
      await ctx.workspace.rollbackBranch(patch.targetBranchId, patch.prePatchCandidateRef);
      await ctx.state.emitEvent({
        kind: 'branch.rolled_back',
        branchId: patch.targetBranchId,
        toCandidateRef: patch.prePatchCandidateRef,
        reason: `REVERT_PATCH (${patch.patchId}): ${judgment.reason}`,
      });
      state.branchWorkingRefs[patch.targetBranchId] = patch.prePatchCandidateRef;
    }

    if (state.globalBest && state.globalBest.branchId !== patch.targetBranchId) {
      state.activeBranchId = state.globalBest.branchId;
    }

    state.deadEndDirections.push({
      locus: patch.targetLocus ?? (patch.reopenedDecisionIds.join(',') || 'architecture'),
      direction: patch.directionSummary ?? patch.causeClass,
      reason: judgment.reason,
      round: Math.max(1, state.currentRound),
    });

    state.fruitlessReopenStreak += 1;
    state.openPendingPatch = undefined;
    state.segmentStartRound = state.currentRound + 1;
    state.lastFeedback = `Patch ${patch.patchId} REVERTED (streak=${state.fruitlessReopenStreak}/${config.maxFruitlessReopens}): ${judgment.reason}`;

    return {
      circuitBreakerTripped: state.fruitlessReopenStreak >= config.maxFruitlessReopens,
    };
  }

  private async openPatchFromMeta(
    ctx: Stage2HostContext,
    state: ForgeAscendCheckpoint,
    config: ForgeAscendConfig,
    opts: {
      causeClass: string;
      reopenedIds: readonly string[];
      prePatchSnapshot: AscendDecisionNode[];
      newBranchName?: string;
      targetLocus?: string;
      directionSummary?: string;
      reopenPrice?: import('@multiops/contracts').ReopenPrice;
    },
  ): Promise<void> {
    const currentBranchesCount = state.initializedBranches.length;
    const canForkBranch =
      Boolean(opts.newBranchName) &&
      currentBranchesCount < config.maxBranchesK &&
      !state.initializedBranches.includes(opts.newBranchName!);

    let targetBranchId = state.activeBranchId;
    if (canForkBranch && opts.newBranchName) {
      const fromBranchId = state.activeBranchId;
      const baseRef = state.globalBest?.candidateRef ?? state.branchBestRefs[fromBranchId];
      const created = await this.ensureBranchReady(ctx, state, opts.newBranchName, config, baseRef);
      if (created.ok) {
        targetBranchId = opts.newBranchName;
        state.activeBranchId = targetBranchId;
        state.nextBranchIndex += 1;
        if (baseRef) {
          state.branchBestRefs[targetBranchId] = baseRef;
          state.branchWorkingRefs[targetBranchId] = baseRef;
        }
        if (state.globalBest) {
          state.branchBestRecords[targetBranchId] = state.globalBest;
        }
        await ctx.state.emitEvent({
          kind: 'outer_loop.triggered',
          fromBranchId,
          toBranchId: targetBranchId,
          stagnationRounds: config.plateauWindowW,
          primaryBottleneck:
            state.globalBest?.metrics.profiling?.primaryBottleneck ?? state.initialBottleneck,
          reason: opts.directionSummary ?? opts.causeClass,
        });
      }
    }

    const prePatchCandidateRef =
      state.branchBestRefs[targetBranchId] ?? state.globalBest?.candidateRef;
    const bestBeforeUs =
      state.branchBestRecords[targetBranchId]?.metrics.medianLatencyUs ??
      state.globalBest?.metrics.medianLatencyUs;

    const patch: PendingPatchTransaction = {
      patchId: `patch-m${state.milestoneVersion}-r${state.currentRound + 1}`,
      causeClass: opts.causeClass,
      milestoneBefore: state.milestoneVersion,
      bestBeforeUs,
      prePatchCandidateRef,
      reopenedDecisionIds: [...opts.reopenedIds],
      startRound: state.currentRound + 1,
      targetBranchId,
      decisionsSnapshot: opts.prePatchSnapshot,
      targetLocus: opts.targetLocus,
      directionSummary: opts.directionSummary,
      ...(opts.reopenPrice ? { reopenPrice: opts.reopenPrice } : {}),
    };

    state.openPendingPatch = patch;
    state.milestoneVersion += 1;
    state.segmentStartRound = state.currentRound + 1;
  }

  private async runOuterMetaLoop(
    ctx: Stage2HostContext,
    leaderHarness: ReturnType<Stage2HostContext['harnesses']['resolveForRole']>,
    leaderStaticBrief: string,
    state: ForgeAscendCheckpoint,
    plateauReason: string,
    constantOutputFlag: boolean,
    config: ForgeAscendConfig,
  ): Promise<
    | { kind: 'outcome'; outcome: Stage2Outcome }
    | { kind: 'continue_loop' }
    | { kind: 'proceed_inner' }
  > {
    const budgetSnap = ctx.budget.getSnapshot();
    const readyBefore = pickReadyDecisionBatch(state.decisions);

    // If outer loop is disabled or fruitless-reopen fuse is tripped and DAG is exhausted/plateaued with globalBest, converge cleanly.
    const canReopen =
      config.enableOuterLoop && state.fruitlessReopenStreak < config.maxFruitlessReopens;

    if (
      readyBefore.length === 0 &&
      !canReopen &&
      state.globalBest &&
      (!ctx.reworkDiagnostic || state.reworkResolvedInRevision)
    ) {
      return {
        kind: 'outcome',
        outcome: this.tryBuildConvergedOutcome(
          ctx,
          state,
          !config.enableOuterLoop
            ? 'Converged because DAG finished and enableOuterLoop=false.'
            : `Converged because fruitlessReopenStreak=${state.fruitlessReopenStreak} reached maxFruitlessReopens=${config.maxFruitlessReopens}.`,
        )!,
      };
    }

    // Retrieve RAG refactor cases when enabled (zero RAG calls when enableRag=false).
    let refactorCases: RagRefactorCase[] = [];
    if (config.enableRag && ctx.rag.enabled) {
      const latestBn =
        state.trace[state.trace.length - 1]?.metrics?.profiling?.primaryBottleneck ??
        state.globalBest?.metrics.profiling?.primaryBottleneck ??
        state.initialBottleneck;

      refactorCases = await ctx.rag.queryRefactorCases({
        queryText: `${ctx.frozenContract.operatorName} ${latestBn ?? 'balanced'} outer loop DAG reopen`,
        operatorCategory: ctx.frozenContract.operatorCategory,
        dominantUnit: ctx.frozenContract.theoreticalCost.dominantUnit,
        bottleneckType: latestBn,
        topK: 5,
        includeAntiPatterns: true,
      });

      await ctx.state.emitEvent({
        kind: 'rag.hit',
        queryKind: 'refactor_cases',
        hitCount: refactorCases.length,
        snippetIds: refactorCases.map((c) => c.id),
      });
      state.lastRefactorCases = refactorCases;
    }

    const activeBranchReady = await this.ensureBranchReady(ctx, state, state.activeBranchId, config);
    if (!activeBranchReady.ok) {
      return { kind: 'outcome', outcome: activeBranchReady.failure };
    }

    const traceTableMarkdown = renderMsprofTraceTable(state.trace);
    const reflectSummaryMarkdown = renderReflectSummary(
      state.deadEndDirections,
      state.fruitlessReopenStreak,
    );
    const rooflineMarkdown = renderRooflineAnalysis(
      ctx.frozenContract,
      state.globalBest?.metrics ?? state.trace[state.trace.length - 1]?.metrics,
      config.pPeakOpsPerSec,
      config.bPeakBytesPerSec,
    );

    const steeringBatch = this.pendingSteering.splice(0, this.pendingSteering.length);
    const metaKbMarkdown = this.kbMechanismMarkdown(
      await this.queryKbMechanisms(
        ctx,
        `${ctx.frozenContract.operatorName} ${plateauReason} ${state.initialBottleneck ?? ''}`,
      ),
    );
    const canResume =
      leaderHarness.getCapabilities().supportsSessionResume &&
      Boolean(state.leaderProviderSessionId);

    const turnResult = await runHarnessTurn(
      leaderHarness,
      {
        dispatchId: `forge-meta-${ctx.taskId}-r${ctx.stageRevision}-round${state.currentRound + 1}`,
        role: 'stage2_leader',
        workingDirectory: activeBranchReady.branch.worktreePath,
        ...buildForgeReadIsolation(ctx, config, 'stage2_leader'),
        permissionMode: 'read_only',
        resumeSessionId: canResume ? state.leaderProviderSessionId : undefined,
        staticBriefMarkdown: leaderStaticBrief,
        perTurnPrompt: [
          buildMetaDiagnosePrompt(ctx, {
          round: state.currentRound + 1,
          activeBranchId: state.activeBranchId,
          budget: budgetSnap,
          decisions: state.decisions,
          traceTableMarkdown,
          reflectSummaryMarkdown,
          rooflineMarkdown,
          archRefMarkdown: renderBinaryInspectionSummary(state.activeRefInspection),
          ...(state.ratioVsReference !== undefined
            ? { ratioVsReference: state.ratioVsReference }
            : {}),
          refactorCases,
          globalBest: state.globalBest,
          plateauReason,
          constantOutputFlag,
          fruitlessReopenStreak: state.fruitlessReopenStreak,
          maxFruitlessReopens: config.maxFruitlessReopens,
          enableOuterLoop: config.enableOuterLoop,
          reworkDiagnostic:
            ctx.reworkDiagnostic && !state.reworkResolvedInRevision
              ? ctx.reworkDiagnostic
              : undefined,
          pendingSteering: steeringBatch,
          }),
          metaKbMarkdown,
        ]
          .filter(Boolean)
          .join('\n\n'),
        outputSchema: MetaDiagnoseOutputSchema,
        abortSignal: ctx.abortSignal,
      },
      {
        onSessionStarted: (s) => {
          this.activeSession = s;
        },
        onSessionEnded: () => {
          this.activeSession = undefined;
        },
        isAborted: () => this.aborted,
      },
    );

    const { execResult } = turnResult;
    if (execResult.providerSessionId && !execResult.resumeRejected) {
      state.leaderProviderSessionId = execResult.providerSessionId;
    } else if (execResult.resumeRejected) {
      state.leaderProviderSessionId = undefined;
    }

    if (execResult.status === 'interrupted' || this.isInterrupted(ctx)) {
      return { kind: 'outcome', outcome: { kind: 'interrupted', checkpointSaved: true } };
    }

    if (
      execResult.status === 'failed' &&
      (execResult.errorCode === 'AUTH_FAILED' || execResult.errorCode === 'PERMISSION_DENIED')
    ) {
      return {
        kind: 'outcome',
        outcome: {
          kind: 'failed',
          errorCode: execResult.errorCode,
          retryable: false,
          message: execResult.errorMessage ?? 'Leader meta diagnosis failed fatally',
        },
      };
    }

    const parsed =
      parseStructuredOrJson<MetaDiagnoseOutput>(
        MetaDiagnoseOutputSchema,
        execResult.structuredOutput,
        execResult.outputText,
      ) ?? this.fallbackMetaDecision(ctx, state, config, plateauReason);

    if (parsed.diagnosisClass === 'INFEASIBLE_STOP') {
      const floor = computeRooflineFloorUs(
        ctx.frozenContract,
        config.pPeakOpsPerSec,
        config.bPeakBytesPerSec,
      );
      return {
        kind: 'outcome',
        outcome: {
          kind: 'blocked_needs_human',
          reason: `Roofline INFEASIBLE_STOP: ${parsed.reason} (t_floor_us=${floor.tFloorUs.toFixed(2)}us)`,
          suggestedActions: parsed.suggestedActions ?? [
            'Relax targetLatencyUs beyond hardware Roofline floor',
            'Switch deliveryMode to budget_optimal',
          ],
        },
      };
    }

    if (parsed.diagnosisClass === 'REQUEST_HUMAN') {
      const requestId = `forge-req-${ctx.taskId}-r${ctx.stageRevision}-${state.currentRound + 1}`;
      const suggestedActions = parsed.suggestedActions ?? [
        'Provide Ascend kernel architecture hint',
        'Abort task',
      ];
      await ctx.state.emitEvent({
        kind: 'human.assistance_requested',
        requestId,
        reason: parsed.reason,
        suggestedActions,
      });
      const response = await ctx.state.requestHumanAssistance({
        requestId,
        branchId: state.activeBranchId,
        reason: parsed.reason,
        suggestedActions,
        contextSummary: state.lastFeedback,
      });
      if (response.decision === 'abort') {
        return {
          kind: 'outcome',
          outcome: {
            kind: 'blocked_needs_human',
            reason: parsed.reason,
            suggestedActions,
          },
        };
      }
      if (response.decision === 'override_instruction' && response.instruction) {
        this.pendingSteering.push({
          messageId: `assist-${requestId}`,
          taskId: ctx.taskId,
          branchId: state.activeBranchId,
          instruction: response.instruction,
          createdAt: response.respondedAt,
        });
      }
      return { kind: 'continue_loop' };
    }

    if (parsed.diagnosisClass === 'REPORT_COORDINATOR') {
      const suggestedActions =
        parsed.suggestedActions && parsed.suggestedActions.length > 0
          ? parsed.suggestedActions
          : [
              'Inspect coordinator feedback and decide whether to revise the frozen specification',
              'Reopen Stage 1, adjust the spec/test manifest, then re-freeze and resume Stage 2',
            ];
      const feedback = Stage2CoordinatorFeedbackEventSchema.parse({
        kind: 'coordinator.feedback',
        feedbackId: `fb-${ctx.taskId}-forge-r${ctx.stageRevision}-${state.currentRound + 1}-${Date.now().toString(36)}`,
        fromRole: 'stage2_leader',
        category: parsed.feedbackCategory ?? 'strategy_blocked',
        summary: parsed.reason,
        ...(parsed.feedbackDetails !== undefined ? { details: parsed.feedbackDetails } : {}),
        branchId: state.activeBranchId,
        blocking: true,
        suggestedActions,
        createdAt: new Date().toISOString(),
      });
      await ctx.state.emitEvent(feedback);
      return {
        kind: 'outcome',
        outcome: {
          kind: 'escalated_to_coordinator',
          feedbackId: feedback.feedbackId,
          fromRole: feedback.fromRole,
          category: feedback.category,
          reason: feedback.summary,
          ...(feedback.details !== undefined ? { details: feedback.details } : {}),
          branchId: state.activeBranchId,
          suggestedActions: feedback.suggestedActions,
        },
      };
    }

    if (parsed.diagnosisClass === 'CONVERGE') {
      if (state.globalBest && (!ctx.reworkDiagnostic || state.reworkResolvedInRevision)) {
        return {
          kind: 'outcome',
          outcome: this.tryBuildConvergedOutcome(
            ctx,
            state,
            parsed.reason,
            parsed.experienceDraft,
          )!,
        };
      }
      // Cannot converge without a valid green candidate or unresolved rework; fall through to proceed.
      return { kind: 'proceed_inner' };
    }

    // Handle G1..G5 and R1.
    if (parsed.diagnosisClass === 'R1' && !canReopen) {
      if (state.globalBest && (!ctx.reworkDiagnostic || state.reworkResolvedInRevision)) {
        return {
          kind: 'outcome',
          outcome: this.tryBuildConvergedOutcome(
            ctx,
            state,
            !config.enableOuterLoop
              ? `Blocked R1 because enableOuterLoop=false; delivering globalBest.`
              : `Blocked R1 because fruitlessReopenStreak=${state.fruitlessReopenStreak} reached maxFruitlessReopens=${config.maxFruitlessReopens}.`,
          )!,
        };
      }
      // Downgrade to proceed if inner nodes still exist.
      return { kind: 'proceed_inner' };
    }

    const prePatchSnapshot = cloneDecisions(state.decisions);
    const groundedMetaRevisionPrice =
      parsed.diagnosisClass === 'R1'
        ? await this.resolveGroundedReopenPrice(ctx, parsed.reopenPrice)
        : parsed.reopenPrice;

    if (parsed.diagnosisClass === 'R1') {
      let guardTargets = parsed.reopenIds;
      if (guardTargets.length === 0 && parsed.newNodes.length === 0) {
        const lastKept = [...state.decisions].reverse().find((d) => d.status === 'kept');
        if (lastKept) guardTargets = [lastKept.id];
      }
      if (guardTargets.length > 0) {
        const guard = validateM0ReopenGuard(state.decisions, guardTargets, {
          m0Frozen: state.m0Frozen,
          enableM0HardFreeze: config.enableM0HardFreeze,
          ...(groundedMetaRevisionPrice
            ? { reopenPrice: groundedMetaRevisionPrice }
            : {}),
        });
        if (!guard.allowed) {
          await ctx.state.emitEvent({
            kind: 'm0.reopen_denied',
            branchId: state.activeBranchId,
            reason: guard.reason ?? 'M0 reopen denied',
            reopenIds: [...guardTargets],
          });
          state.lastFeedback = guard.reason ?? 'M0 reopen denied';
          return { kind: 'proceed_inner' };
        }
        if (guard.touchesM0) {
          state.m0Frozen = false;
          state.m0Audited = false;
          await ctx.state.emitEvent({
            kind: 'm0.reopened',
            branchId: state.activeBranchId,
            version: state.m0Version,
            reopenIds: [...guardTargets],
            priceKind: groundedMetaRevisionPrice?.kind ?? 'measured_evidence',
            priceSource: groundedMetaRevisionPrice?.source ?? 'unknown',
          });
        }
      }
    }

    if (parsed.updatedNodes.length > 0 || parsed.newNodes.length > 0) {
      state.decisions = mergeDagNodes(state.decisions, parsed.updatedNodes, parsed.newNodes);
    }

    if (parsed.diagnosisClass === 'R1') {
      let reopenTargets = parsed.reopenIds;
      if (reopenTargets.length === 0 && parsed.newNodes.length === 0) {
        const lastKept = [...state.decisions].reverse().find((d) => d.status === 'kept');
        if (lastKept) {
          reopenTargets = [lastKept.id];
        }
      }
      if (reopenTargets.length > 0) {
        state.decisions = computeReopenClosure(state.decisions, reopenTargets);
      }

      const branchCandidate =
        parsed.newBranchName ??
        (state.initializedBranches.length < config.maxBranchesK
          ? `arch-${state.nextBranchIndex}`
          : undefined);

      await this.openPatchFromMeta(ctx, state, config, {
        causeClass: 'R1',
        reopenedIds:
          reopenTargets.length > 0 ? reopenTargets : parsed.newNodes.map((n) => n.id),
        prePatchSnapshot,
        newBranchName: branchCandidate,
        targetLocus:
          parsed.targetLocus ?? (reopenTargets.join(',') || parsed.newNodes.map((n) => n.id).join(',')),
        directionSummary: parsed.directionSummary ?? parsed.reason,
        ...(groundedMetaRevisionPrice
          ? { reopenPrice: groundedMetaRevisionPrice }
          : {}),
      });
    } else {
      // G1..G5: local graph repair / micro-step addition on active branch.
      if (parsed.reopenIds.length > 0 && canReopen) {
        state.decisions = computeReopenClosure(state.decisions, parsed.reopenIds);
      }
      // Ensure at least one pending/reopened node exists for G1..G5 if plateau triggered while DAG had none.
      if (pickReadyDecisionBatch(state.decisions).length === 0) {
        const gNodeId = `G-${parsed.diagnosisClass}-r${state.currentRound + 1}`;
        state.decisions.push({
          id: gNodeId,
          phase: state.lineageGreen ? 'M1' : 'M0',
          action: parsed.directionSummary ?? parsed.reason,
          purpose: `Resolve ${parsed.diagnosisClass}: ${parsed.reason}`,
          triggerCondition: 'meta diagnosis',
          cost: 'low',
          dependsOn: [],
          companions: [],
          verifyTag: state.lineageGreen ? 'msprof' : 'accuracy',
          status: 'pending',
        });
      }
      state.segmentStartRound = state.currentRound + 1;
    }

    state.lastFeedback = `Meta [${parsed.diagnosisClass}]: ${parsed.reason}`;
    return { kind: 'proceed_inner' };
  }

  private fallbackMetaDecision(
    ctx: Stage2HostContext,
    state: ForgeAscendCheckpoint,
    config: ForgeAscendConfig,
    reason: string,
  ): MetaDiagnoseOutput {
    const floor = computeRooflineFloorUs(
      ctx.frozenContract,
      config.pPeakOpsPerSec,
      config.bPeakBytesPerSec,
    );
    if (floor.infeasible) {
      return {
        diagnosisClass: 'INFEASIBLE_STOP',
        reason: `${reason} (Roofline t_floor_us=${floor.tFloorUs.toFixed(2)}us > 1.2 * target=${floor.targetLatencyUs}us)`,
        reopenIds: [],
        updatedNodes: [],
        newNodes: [],
      };
    }

    const canReopen =
      config.enableOuterLoop && state.fruitlessReopenStreak < config.maxFruitlessReopens;
    if (canReopen && state.lineageGreen) {
      const m1Node = state.decisions.find((d) => d.phase === 'M1' && d.status === 'kept');
      const fallbackNode = m1Node ?? state.decisions[state.decisions.length - 1];
      return {
        diagnosisClass: 'R1',
        reason,
        reopenIds: fallbackNode ? [fallbackNode.id] : [],
        updatedNodes: [],
        newNodes: [],
        newBranchName: `arch-${state.nextBranchIndex}`,
        targetLocus: fallbackNode?.id ?? 'M1',
        directionSummary: reason,
      };
    }

    if (state.globalBest && (!ctx.reworkDiagnostic || state.reworkResolvedInRevision)) {
      return {
        diagnosisClass: 'CONVERGE',
        reason,
        reopenIds: [],
        updatedNodes: [],
        newNodes: [],
      };
    }

    return {
      diagnosisClass: 'G1',
      reason,
      reopenIds: [],
      updatedNodes: [],
      newNodes: [],
      directionSummary: reason,
    };
  }

  private async executeInnerBatch(
    ctx: Stage2HostContext,
    state: ForgeAscendCheckpoint,
    branch: BranchWorkspaceHandle,
    batch: readonly AscendDecisionNode[],
    round: number,
    steeringBatch: readonly HumanSteeringMessage[],
    constantOutputWarning: boolean,
    config: ForgeAscendConfig,
  ): Promise<{
    interrupted: boolean;
    fatalFailure?: { errorCode: string; retryable: boolean; message: string };
    budgetExhausted?: boolean;
    budgetReason?: string;
    justTurnedGreen: boolean;
  }> {
    const dispatchId = `forge-sub-${ctx.taskId}-r${ctx.stageRevision}-${round}-${branch.branchId}`;
    const subagentHarness = ctx.harnesses.resolveForRole('stage2_subagent');
    const mcpRelay = await ctx.toolchain.issueBranchMcpRelay(branch.branchId, {
      maxEvalQuota: config.localEvalQuotaPerRound,
      allowRag: config.enableRag && ctx.rag.enabled,
    });
    const hasInjectableMcp = isInjectableHttpMcpUrl(mcpRelay.url);

    const unresolvedPlaceholders = listUnresolvedPlaceholderDetails(state.decisions);
    const fallbackObjective = batch.map((b) => `${b.id}: ${b.action}`).join(' | ');
    const workspaceFiles = await discoverWorkspaceFiles(
      branch.worktreePath,
      state.branchWorkspaceFiles[branch.branchId],
    );
    const antiPatterns = await queryBranchAntiPatterns(ctx, {
      enableRag: config.enableRag,
      bottleneck: state.initialBottleneck,
      refactorCases: state.lastRefactorCases,
    });
    const supportsResume = subagentHarness.getCapabilities().supportsSessionResume;
    const savedSessionId = state.branchSessionIds[branch.branchId];
    const resumeSessionId = supportsResume && savedSessionId ? savedSessionId : undefined;

    let turnResult;
    try {
      turnResult = await runHarnessTurn(
        subagentHarness,
        {
          dispatchId,
          role: 'stage2_subagent',
          workingDirectory: branch.worktreePath,
          ...buildForgeReadIsolation(ctx, config, 'stage2_subagent'),
          permissionMode: 'workspace_write',
          resumeSessionId,
          staticBriefMarkdown: appendIsolationNotice(
            buildForgeSubagentBrief(ctx, {
              branchId: branch.branchId,
              maxLocalEvalBudget: config.localEvalQuotaPerRound,
              ragSnippets: state.staticSpecs,
              hasInjectableMcp,
            }),
            buildForgeReadIsolation(ctx, config, 'stage2_subagent'),
          ),
          perTurnPrompt: buildForgeSubagentTurnPrompt(ctx, {
            round,
            branchId: branch.branchId,
            worktreePath: branch.worktreePath,
            baseCandidateRef:
              state.branchWorkingRefs[branch.branchId] ??
              state.branchBestRefs[branch.branchId],
            workspaceFiles,
            decisionBatch: batch,
            unresolvedPlaceholders,
            maxLocalEvalBudget: config.localEvalQuotaPerRound,
            lineageGreen: state.lineageGreen,
            reworkDiagnostic:
              ctx.reworkDiagnostic && !state.reworkResolvedInRevision
                ? ctx.reworkDiagnostic
                : undefined,
            pendingSteering: steeringBatch,
            lastFeedback: state.branchTriageFeedback[branch.branchId] ? undefined : state.lastFeedback,
            triageFeedback: state.branchTriageFeedback[branch.branchId],
            refactorCases: state.lastRefactorCases,
            antiPatterns,
            deadEndDirections: state.deadEndDirections,
            constantOutputWarning,
            hasInjectableMcp,
          }),
          mcpEndpoints: [mcpRelay],
          abortSignal: ctx.abortSignal,
        },
        {
          onSessionStarted: (s) => {
            this.activeSession = s;
          },
          onSessionEnded: () => {
            this.activeSession = undefined;
          },
          isAborted: () => this.aborted,
        },
      );
    } finally {
      await mcpRelay.revoke();
    }

    const { execResult, events } = turnResult;
    const mcpEvalsConsumed = mcpRelay.evalsConsumed ?? 0;
    const sessionStartedId = events.find((e) => e.type === 'session.started')?.providerSessionId;
    const rawSessionId = execResult.providerSessionId ?? sessionStartedId;
    const activeSessionId = execResult.resumeRejected ? undefined : rawSessionId;

    const batchIds = new Set(batch.map((b) => b.id));
    const report = extractSubagentReport(
      execResult.structuredOutput,
      execResult.outputText,
      fallbackObjective,
    );

    if (execResult.status === 'interrupted' || this.isInterrupted(ctx)) {
      return { interrupted: true, justTurnedGreen: false };
    }

    if (execResult.status === 'failed' || execResult.status === 'timeout') {
      if (execResult.errorCode === 'AUTH_FAILED' || execResult.errorCode === 'PERMISSION_DENIED') {
        return {
          interrupted: false,
          fatalFailure: {
            errorCode: execResult.errorCode,
            retryable: false,
            message: execResult.errorMessage ?? 'Subagent fatal failure',
          },
          justTurnedGreen: false,
        };
      }

      const failureClass: FailureClass =
        classifyFailure({
          subagentStatus: execResult.status,
          errorCode: execResult.errorCode,
        }) ?? 'compile_error';

      const rollbackTarget = state.branchBestRefs[branch.branchId];
      if (rollbackTarget) {
        await ctx.workspace.rollbackBranch(branch.branchId, rollbackTarget);
        await ctx.state.emitEvent({
          kind: 'branch.rolled_back',
          branchId: branch.branchId,
          toCandidateRef: rollbackTarget,
          reason: `Subagent ${execResult.status}: ${execResult.errorMessage ?? execResult.errorCode ?? 'error'}`,
        });
      }

      delete state.branchSessionIds[branch.branchId];
      state.branchDebugRetries[branch.branchId] = 0;
      delete state.branchTriageFeedback[branch.branchId];

      if (state.openPendingPatch?.targetBranchId !== branch.branchId) {
        state.deadEndDirections.push({
          locus: branch.branchId,
          direction: report.changeSummary,
          reason: `Subagent ${execResult.status}: ${execResult.errorMessage ?? execResult.errorCode ?? 'error'}`,
          round,
        });
      }

      if (config.enableRag && ctx.rag.enabled) {
        await ctx.rag.recordAntiPattern(
          buildFailureAntiPattern({
            taskId: ctx.taskId,
            branchId: branch.branchId,
            operatorCategory: ctx.frozenContract.operatorCategory,
            failureClass,
            attemptedChange: report.changeSummary,
            tags: [...batch.map((b) => b.id), `subagent_${execResult.status}`],
          }),
        );
      }

      const fp = `subagent_${execResult.status}_${execResult.errorCode ?? 'unknown'}`;
      state.trace.push({
        round,
        branchId: branch.branchId,
        decisionIds: batch.map((b) => b.id),
        packageProgress: report.packageProgress,
        verdict: 'REVERT',
        failureSignature: fp,
        errorFingerprint: fp,
        failureClass,
        triageAction: 'revert_and_replan',
        summary: report.changeSummary,
      });
      state.triageHistory.push({
        round,
        branchId: branch.branchId,
        failureClass,
        action: 'revert_and_replan',
        summary: `Subagent ${execResult.status}: ${report.changeSummary}`,
      });
      await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
        briefId: `forge-${round}`,
        outcome: 'build_failed',
        changeSummary: report.changeSummary,
        failureClass,
        triageAction: 'revert_and_replan',
        evalsConsumed: mcpEvalsConsumed,
        rawLogRef: `stage2/dispatches/${dispatchId}.log`,
      });
      state.lastFeedback = `Round ${round} subagent ${execResult.status}: ${report.changeSummary}`;
      return { interrupted: false, justTurnedGreen: false };
    }

    // Deterministic anti-cheat before any host evaluation. A candidate may never read
    // frozen oracles, sealed binaries, or reference paths to forward results.
    const sourceText = await collectWorktreeSourceText(branch.worktreePath);
    const antiCheat = detectSourceForwardingAntiCheat(sourceText);
    if (!antiCheat.clean) {
      const rollbackTarget = state.branchBestRefs[branch.branchId];
      if (rollbackTarget) {
        await ctx.workspace.rollbackBranch(branch.branchId, rollbackTarget);
      }
      const reason = `anti_cheat_violation: ${antiCheat.violations.join('; ')}`;
      await ctx.state.emitEvent({
        kind: 'anti_cheat_violation',
        branchId: branch.branchId,
        violations: antiCheat.violations,
        reason,
      });
      state.trace.push({
        round,
        branchId: branch.branchId,
        decisionIds: batch.map((b) => b.id),
        packageProgress: report.packageProgress,
        verdict: 'REVERT',
        failureSignature: '_anti_cheat_violation',
        errorFingerprint: '_anti_cheat_violation',
        failureClass: 'audit_rejected',
        triageAction: 'revert_and_replan',
        summary: reason,
      });
      state.lastFeedback = reason;
      return {
        interrupted: false,
        justTurnedGreen: false,
        fatalFailure: {
          errorCode: 'PERMISSION_DENIED',
          retryable: false,
          message: reason,
        },
      };
    }

    // Update DAG placeholder ledger before deterministic gates.
    applyPlaceholdersToBatch(
      state.decisions,
      batchIds,
      report.placeholders,
      report.restoredPlaceholders,
    );

    const isM0GateBatch = batch.some(
      (b) => b.id === 'M0-gate' || (b.phase === 'M0' && b.verifyTag === 'accuracy'),
    );

    // KernelBrain 4-rung multi-fidelity evaluation (with Gate 2 placeholder & scaffold hook after Rung 0 build).
    const evalResult = await runMultiFidelityEvaluation<'placeholder_bounce' | 'scaffold_neutral'>(
      ctx,
      branch.branchId,
      {
        enableMultiFidelity: config.enableMultiFidelity !== false,
        rungStats: state.rungStats,
        afterBuildHook: async (buildRes) => {
          if (isM0GateBatch && hasUnresolvedPlaceholders(state.decisions)) {
            const unresolved = listUnresolvedPlaceholderDetails(state.decisions);
            for (const node of state.decisions) {
              if (batchIds.has(node.id)) {
                node.status = 'reopened';
              }
            }
            state.trace.push({
              round,
              branchId: branch.branchId,
              decisionIds: batch.map((b) => b.id),
              packageProgress: report.packageProgress,
              verdict: 'REVERT',
              failureSignature: '_placeholder_bounce',
              errorFingerprint: '_placeholder_bounce',
              achievedRung: 'rung0_compile',
              summary: `M0-gate bounced due to unresolved placeholders: ${unresolved.join('; ')}`,
            });
            await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
              briefId: `forge-${round}`,
              outcome: 'reverted_accuracy_fail',
              changeSummary: `_placeholder_bounce: ${unresolved.join('; ')}`,
              achievedRung: 'rung0_compile',
              evalsConsumed: mcpEvalsConsumed,
              rawLogRef: buildRes.rawLogRef,
            });
            state.lastFeedback = `M0-gate bounced (_placeholder_bounce): ${unresolved.join('; ')}`;
            return { stop: true, payload: 'placeholder_bounce' };
          }

          if (!state.lineageGreen && report.isScaffold && !isM0GateBatch) {
            for (const node of state.decisions) {
              if (batchIds.has(node.id)) {
                node.status = 'scaffold';
              }
            }
            state.branchDebugRetries[branch.branchId] = 0;
            delete state.branchTriageFeedback[branch.branchId];
            state.trace.push({
              round,
              branchId: branch.branchId,
              decisionIds: batch.map((b) => b.id),
              packageProgress: report.packageProgress,
              verdict: 'NEUTRAL',
              achievedRung: 'rung0_compile',
              summary: report.changeSummary,
            });
            await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
              briefId: `forge-${round}`,
              outcome: 'promoted',
              changeSummary: `[scaffold/NEUTRAL] ${report.changeSummary}`,
              achievedRung: 'rung0_compile',
              evalsConsumed: mcpEvalsConsumed,
              rawLogRef: buildRes.rawLogRef,
            });
            state.lastFeedback = `Round ${round} pre-green scaffold preserved (NEUTRAL): ${report.changeSummary}`;
            return { stop: true, payload: 'scaffold_neutral' };
          }

          return { stop: false };
        },
      },
    );

    if (evalResult.stage === 'after_build_stopped') {
      return { interrupted: false, justTurnedGreen: false };
    }

    let totalEvalsConsumed = mcpEvalsConsumed + evalResult.evalsConsumed;
    const consecutiveRetries = state.branchDebugRetries[branch.branchId] ?? 0;
    const maxDebugRetries = config.maxDebugRetries ?? 2;

    if (evalResult.stage === 'build_failed') {
      const buildRes = evalResult.buildRes;
      if (isToolFailure(buildRes)) {
        const reason = buildRes.toolFailure?.reason ?? 'host build tooling failure';
        state.lastFeedback = `Host build tool failure: ${reason}. Candidate edits are preserved; host evaluation is pending.`;
        delete state.branchSessionIds[branch.branchId];
        state.branchDebugRetries[branch.branchId] = 0;
        delete state.branchTriageFeedback[branch.branchId];
        await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
          briefId: `forge-${round}`,
          outcome: 'tool_error',
          changeSummary: state.lastFeedback,
          toolFailure: { phase: 'build', reason },
          achievedRung: evalResult.achievedRung,
          evalsConsumed: totalEvalsConsumed,
          rawLogRef: buildRes.rawLogRef,
        });
        return { interrupted: false, justTurnedGreen: false };
      }
      const buildSummary = summarizeBuildFailure(buildRes);
      const failureClass = classifyFailure({ build: buildRes }) ?? 'compile_error';
      const triageAction = decideTriageAction({
        failureClass,
        consecutiveDebugRetries: consecutiveRetries,
        maxDebugRetries,
        enableFailureTriage: config.enableFailureTriage,
        hasResumeSession: Boolean(activeSessionId) && supportsResume,
      });

      if (triageAction === 'debug_resume') {
        const nextRetry = consecutiveRetries + 1;
        state.branchDebugRetries[branch.branchId] = nextRetry;
        if (activeSessionId) {
          state.branchSessionIds[branch.branchId] = activeSessionId;
        }
        const triageFeedback = formatTriageFeedback({
          failureClass,
          build: buildRes,
          consecutiveDebugRetries: nextRetry,
          maxDebugRetries,
        });
        state.branchTriageFeedback[branch.branchId] = triageFeedback;

        state.trace.push({
          round,
          branchId: branch.branchId,
          decisionIds: batch.map((b) => b.id),
          packageProgress: report.packageProgress,
          verdict: 'NEUTRAL',
          failureSignature: 'debug_resume',
          failureClass,
          triageAction,
          achievedRung: evalResult.achievedRung,
          summary: `${report.changeSummary} (DRDebug ${failureClass} #${nextRetry}/${maxDebugRetries})`,
        });
        state.triageHistory.push({
          round,
          branchId: branch.branchId,
          failureClass,
          action: triageAction,
          summary: `Compile error debug_resume #${nextRetry}/${maxDebugRetries}: ${buildSummary}`,
        });
        await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
          briefId: `forge-${round}`,
          outcome: 'build_failed',
          changeSummary: `${report.changeSummary} (DRDebug ${failureClass}: ${buildSummary})`,
          failureClass,
          triageAction,
          achievedRung: evalResult.achievedRung,
          evalsConsumed: totalEvalsConsumed,
          rawLogRef: buildRes.rawLogRef,
        });
        state.lastFeedback = `Round ${round} DRDebug debug_resume (${failureClass}): ${buildSummary}`;
        return { interrupted: false, justTurnedGreen: false };
      }

      const rollbackTarget = state.branchBestRefs[branch.branchId];
      if (rollbackTarget) {
        await ctx.workspace.rollbackBranch(branch.branchId, rollbackTarget);
        await ctx.state.emitEvent({
          kind: 'branch.rolled_back',
          branchId: branch.branchId,
          toCandidateRef: rollbackTarget,
          reason: `Build failed: ${buildSummary}`,
        });
        state.branchWorkingRefs[branch.branchId] = rollbackTarget;
      }

      delete state.branchSessionIds[branch.branchId];
      state.branchDebugRetries[branch.branchId] = 0;
      delete state.branchTriageFeedback[branch.branchId];

      if (state.openPendingPatch?.targetBranchId !== branch.branchId) {
        state.deadEndDirections.push({
          locus: branch.branchId,
          direction: report.changeSummary,
          reason: `Build failed (${failureClass}): ${buildSummary}`,
          round,
        });
      }

      const antiPatternDraft = buildFailureAntiPattern({
        taskId: ctx.taskId,
        branchId: branch.branchId,
        operatorCategory: ctx.frozenContract.operatorCategory,
        failureClass,
        attemptedChange: report.changeSummary,
        build: buildRes,
        tags: [...batch.map((b) => b.id), 'build_failed'],
      });
      if (config.enableRag && ctx.rag.enabled) {
        await ctx.rag.recordAntiPattern(antiPatternDraft);
      }

      const fp = `build:${buildSummary.slice(0, 120)}`;
      state.trace.push({
        round,
        branchId: branch.branchId,
        decisionIds: batch.map((b) => b.id),
        packageProgress: report.packageProgress,
        verdict: 'REVERT',
        failureSignature: 'build_failed',
        errorFingerprint: fp,
        failureClass,
        triageAction,
        achievedRung: evalResult.achievedRung,
        summary: `${report.changeSummary} (${buildSummary})`,
      });
      state.triageHistory.push({
        round,
        branchId: branch.branchId,
        failureClass,
        action: triageAction,
        summary: `Reverted build failure: ${buildSummary}`,
      });
      await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
        briefId: `forge-${round}`,
        outcome: 'build_failed',
        changeSummary: `${report.changeSummary} (Build failed: ${buildSummary})`,
        antiPatternLearned: {
          symptom: antiPatternDraft.symptom,
          attemptedChange: antiPatternDraft.attemptedChange,
          rootCause: antiPatternDraft.rootCause,
          failureClass,
          remediation: antiPatternDraft.remediation,
        },
        failureClass,
        triageAction,
        achievedRung: evalResult.achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: buildRes.rawLogRef,
      });
      state.lastFeedback = `Round ${round} build failed: ${buildSummary}`;
      return { interrupted: false, justTurnedGreen: false };
    }

    if (evalResult.stage === 'budget_before_verify') {
      return {
        interrupted: false,
        budgetExhausted: true,
        budgetReason: `Evaluation budget exhausted before verify on round ${round}.`,
        justTurnedGreen: false,
      };
    }

    if (evalResult.stage === 'verify_failed') {
      const { buildRes, verifyRes, achievedRung } = evalResult;
      if (isToolFailure(verifyRes)) {
        const reason = verifyRes.toolFailure?.reason ?? 'host verification tooling failure';
        state.lastFeedback = `Host verification tool failure: ${reason}. Candidate edits are preserved; host evaluation is pending.`;
        delete state.branchSessionIds[branch.branchId];
        state.branchDebugRetries[branch.branchId] = 0;
        delete state.branchTriageFeedback[branch.branchId];
        await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
          briefId: `forge-${round}`,
          outcome: 'tool_error',
          changeSummary: state.lastFeedback,
          toolFailure: { phase: 'verify', reason },
          achievedRung,
          evalsConsumed: totalEvalsConsumed,
          rawLogRef: verifyRes.rawLogRef,
        });
        return { interrupted: false, justTurnedGreen: false };
      }
      const compileFailure =
        verifyRes.failureSource !== 'tool' &&
        (verifyRes.failurePhase === 'compile' || verifyRes.failurePhase === 'build') &&
        (verifyRes.compileDiagnostics?.length ?? 0) > 0;
      const compileBuild: BuildResult | undefined = compileFailure
        ? {
            ok: false,
            durationMs: verifyRes.durationMs,
            exitCode: verifyRes.failureExitCode ?? 1,
            diagnostics: verifyRes.compileDiagnostics ?? [],
            rawLogRef: verifyRes.rawLogRef,
            failureSource: 'candidate',
          }
        : undefined;
      const buildForTriage = compileBuild ?? buildRes;
      const verifyForTriage = compileBuild !== undefined ? undefined : verifyRes;
      const failure = compileBuild
        ? {
            symptom: `Build failed: ${summarizeBuildFailure(compileBuild)}`,
            rootCause: 'Trusted runner candidate compilation failed',
          }
        : summarizeVerifyFailure(verifyRes);
      const failureClass =
        classifyFailure({ build: buildForTriage, verify: verifyForTriage }) ??
        (compileFailure ? 'compile_error' : 'systematic_accuracy');
      const triageAction = decideTriageAction({
        failureClass,
        consecutiveDebugRetries: consecutiveRetries,
        maxDebugRetries,
        enableFailureTriage: config.enableFailureTriage,
        hasResumeSession: Boolean(activeSessionId) && supportsResume,
      });

      if (triageAction === 'debug_resume') {
        const nextRetry = consecutiveRetries + 1;
        state.branchDebugRetries[branch.branchId] = nextRetry;
        if (activeSessionId) {
          state.branchSessionIds[branch.branchId] = activeSessionId;
        }
        const triageFeedback = formatTriageFeedback({
          failureClass,
          build: buildForTriage,
          ...(verifyForTriage !== undefined ? { verify: verifyForTriage } : {}),
          consecutiveDebugRetries: nextRetry,
          maxDebugRetries,
        });
        state.branchTriageFeedback[branch.branchId] = triageFeedback;

        state.trace.push({
          round,
          branchId: branch.branchId,
          decisionIds: batch.map((b) => b.id),
          packageProgress: report.packageProgress,
          verdict: 'NEUTRAL',
          ...(!compileFailure
            ? {
                metrics: {
                  accuracyPassed: verifyRes.accuracy.passed,
                  sanitizerZeroError: verifyRes.sanitizer.zeroError,
                },
              }
            : {}),
          failureSignature: 'debug_resume',
          failureClass,
          triageAction,
          achievedRung,
          summary: `${report.changeSummary} (DRDebug ${failureClass} #${nextRetry}/${maxDebugRetries})`,
        });
        state.triageHistory.push({
          round,
          branchId: branch.branchId,
          failureClass,
          action: triageAction,
          summary: `${achievedRung} debug_resume #${nextRetry}/${maxDebugRetries}: ${failure.symptom}`,
        });
        await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
          briefId: `forge-${round}`,
          outcome: compileFailure ? 'build_failed' : 'reverted_accuracy_fail',
          changeSummary: `${report.changeSummary} (${compileFailure ? 'Build failed' : 'DRDebug'} ${failureClass}: ${failure.symptom})`,
          ...(!compileFailure
            ? {
                metrics: {
                  accuracyPassed: verifyRes.accuracy.passed,
                  sanitizerZeroError: verifyRes.sanitizer.zeroError,
                },
              }
            : {}),
          failureClass,
          triageAction,
          achievedRung,
          evalsConsumed: totalEvalsConsumed,
          rawLogRef: verifyRes.rawLogRef,
        });
        state.lastFeedback = `Round ${round} DRDebug debug_resume (${failureClass}): ${failure.symptom}`;
        return { interrupted: false, justTurnedGreen: false };
      }

      const rollbackTarget = state.branchBestRefs[branch.branchId];
      if (rollbackTarget) {
        await ctx.workspace.rollbackBranch(branch.branchId, rollbackTarget);
        await ctx.state.emitEvent({
          kind: 'branch.rolled_back',
          branchId: branch.branchId,
          toCandidateRef: rollbackTarget,
          reason: failure.symptom,
        });
        state.branchWorkingRefs[branch.branchId] = rollbackTarget;
      }

      delete state.branchSessionIds[branch.branchId];
      state.branchDebugRetries[branch.branchId] = 0;
      delete state.branchTriageFeedback[branch.branchId];

      if (state.openPendingPatch?.targetBranchId !== branch.branchId) {
        state.deadEndDirections.push({
          locus: branch.branchId,
          direction: report.changeSummary,
          reason: failure.symptom,
          round,
        });
      }

      const antiPatternDraft = buildFailureAntiPattern({
        taskId: ctx.taskId,
        branchId: branch.branchId,
        operatorCategory: ctx.frozenContract.operatorCategory,
        failureClass,
        attemptedChange: report.changeSummary,
        build: buildForTriage,
        ...(verifyForTriage !== undefined ? { verify: verifyForTriage } : {}),
        tags: [
          ...batch.map((b) => b.id),
          compileFailure ? 'compile_failed' : 'accuracy_or_sanitizer_fail',
        ],
      });
      if (config.enableRag && ctx.rag.enabled) {
        await ctx.rag.recordAntiPattern(antiPatternDraft);
      }

      const fp = compileFailure
        ? `build_failed:${failure.symptom.slice(0, 160)}`
        : computeVerifyFingerprint(verifyRes);
      state.trace.push({
        round,
        branchId: branch.branchId,
        decisionIds: batch.map((b) => b.id),
        packageProgress: report.packageProgress,
        verdict: 'REVERT',
        ...(!compileFailure
          ? {
              metrics: {
                accuracyPassed: verifyRes.accuracy.passed,
                sanitizerZeroError: verifyRes.sanitizer.zeroError,
              },
            }
          : {}),
        failureSignature: compileFailure ? 'build_failed' : 'accuracy_or_sanitizer_fail',
        errorFingerprint: fp,
        failureClass,
        triageAction,
        achievedRung,
        summary: `${report.changeSummary} (${failure.symptom})`,
      });
      state.triageHistory.push({
        round,
        branchId: branch.branchId,
        failureClass,
        action: triageAction,
        summary: `Reverted at ${achievedRung}: ${failure.symptom}`,
      });
      await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
        briefId: `forge-${round}`,
        outcome: compileFailure ? 'build_failed' : 'reverted_accuracy_fail',
        changeSummary: compileFailure
          ? `${report.changeSummary} (Build failed: ${failure.symptom})`
          : report.changeSummary,
        ...(!compileFailure
          ? {
              metrics: {
                accuracyPassed: verifyRes.accuracy.passed,
                sanitizerZeroError: verifyRes.sanitizer.zeroError,
              },
            }
          : {}),
        antiPatternLearned: {
          symptom: antiPatternDraft.symptom,
          attemptedChange: antiPatternDraft.attemptedChange,
          rootCause: antiPatternDraft.rootCause,
          failureClass,
          remediation: antiPatternDraft.remediation,
        },
        failureClass,
        triageAction,
        achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: verifyRes.rawLogRef,
      });
      state.lastFeedback = `Round ${round} hard-reverted: ${failure.symptom}`;
      return { interrupted: false, justTurnedGreen: false };
    }

    if (evalResult.stage === 'budget_before_profile') {
      return {
        interrupted: false,
        budgetExhausted: true,
        budgetReason: `Evaluation budget exhausted before benchmarkAndProfile on round ${round}.`,
        justTurnedGreen: false,
      };
    }

    const { buildRes, verifyRes, profileRes, achievedRung } = evalResult;

    if (isToolFailure(profileRes)) {
      const reason = profileRes.toolFailure?.reason ?? 'host profiling tooling failure';
      state.lastFeedback = `Host profiling tool failure: ${reason}. Candidate edits are preserved; host evaluation is pending.`;
      await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
        briefId: `forge-${round}`,
        outcome: 'tool_error',
        changeSummary: state.lastFeedback,
        toolFailure: { phase: 'profile', reason },
        achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: profileRes.rawLogRef,
      });
      return { interrupted: false, justTurnedGreen: false };
    }

    const profileValid =
      profileRes.ok &&
      profileRes.toolFailure === undefined &&
      Number.isFinite(profileRes.medianLatencyUs) &&
      profileRes.medianLatencyUs > 0;
    if (!profileValid) {
      state.lastFeedback = `Profiling invalid for round ${round}; candidate not admitted.`;
      return { interrupted: false, justTurnedGreen: false };
    }

    if (state.activeSealedRef && ctx.toolchain.benchmarkAgainstSealed) {
      try {
        const paired = await ctx.toolchain.benchmarkAgainstSealed(
          branch.branchId,
          state.activeSealedRef,
          { refInJob: true },
        );
        state.ratioVsReference = paired.paired.ratio;
        totalEvalsConsumed += 1;
      } catch {
        // Sealed comparison is diagnostic; a tool failure must not invalidate candidate evaluation.
      }
    }

    await ctx.state.emitEvent({
      kind: 'profiling.collected',
      branchId: branch.branchId,
      summary: profileRes.bottleneck,
      roofline: profileRes.roofline,
    });
    const fixedBaseline = await ctx.toolchain.persistBaselineSample?.(
      profileRes.medianLatencyUs,
    );
    const firstLat =
      fixedBaseline?.firstCandidateLatencyUs ??
      state.firstCandidateLatencyUs ??
      profileRes.medianLatencyUs;
    const baselineLat =
      fixedBaseline?.baselineLatencyUs ??
      state.baselineLatencyUs ??
      firstLat;
    state.firstCandidateLatencyUs = firstLat;
    state.baselineLatencyUs = baselineLat;
    const metrics: CandidateMetrics = buildCandidateMetrics(verifyRes, profileRes, firstLat);
    metrics.speedupVsBase = baselineLat / profileRes.medianLatencyUs;
    metrics.gainVsFirst = firstLat / profileRes.medianLatencyUs;
    if (!state.initialBottleneck) {
      state.initialBottleneck = profileRes.bottleneck.primaryBottleneck;
    }

    const prevBranchBestUs = state.branchBestRecords[branch.branchId]?.metrics.medianLatencyUs;
    const mustPromoteRework = Boolean(ctx.reworkDiagnostic && !state.reworkResolvedInRevision);
    const gateNonRegressing = Boolean(
      isM0GateBatch &&
        prevBranchBestUs !== undefined &&
        profileRes.medianLatencyUs <= prevBranchBestUs,
    );
    const improved =
      prevBranchBestUs === undefined ||
      mustPromoteRework ||
      gateNonRegressing ||
      profileRes.medianLatencyUs < prevBranchBestUs;

    const isCompanionIntermediate = Boolean(
      config.enableCompanionPackageExemption &&
        state.lineageGreen &&
        isEligibleCompanionExemption(batch, state.decisions, report.packageProgress),
    );

    if (improved) {
      delete state.branchSessionIds[branch.branchId];
      state.branchDebugRetries[branch.branchId] = 0;
      delete state.branchTriageFeedback[branch.branchId];

      const snapshot: CandidateSnapshot = await ctx.workspace.commitCandidate(branch.branchId, {
        summary: report.changeSummary,
        metrics,
        tags: batch.map((b) => b.id),
      });

      await ctx.state.emitEvent({
        kind: 'candidate.committed',
        branchId: snapshot.branchId,
        candidateId: snapshot.candidateId,
        candidateRef: snapshot.candidateRef,
        metrics,
      });

      const record: StoredCandidateRecord = {
        candidateId: snapshot.candidateId,
        branchId: snapshot.branchId,
        candidateRef: snapshot.candidateRef,
        metrics,
        summary: snapshot.summary,
      };

      state.branchBestRefs[branch.branchId] = snapshot.candidateRef;
      state.branchWorkingRefs[branch.branchId] = snapshot.candidateRef;
      state.branchBestRecords[branch.branchId] = record;

      if (state.firstCandidateLatencyUs === undefined) {
        state.firstCandidateLatencyUs = profileRes.medianLatencyUs;
      }

      const globalBestUs = state.globalBest?.metrics.medianLatencyUs;
      if (
        !state.globalBest ||
        mustPromoteRework ||
        globalBestUs === undefined ||
        profileRes.medianLatencyUs < globalBestUs
      ) {
        state.globalBest = record;
      }

      if (ctx.reworkDiagnostic) {
        state.reworkResolvedInRevision = true;
      }

      const justTurnedGreen =
        !state.lineageGreen || (config.enableM0HardFreeze && !state.m0Frozen);
      state.lineageGreen = true;

      for (const node of state.decisions) {
        if (batchIds.has(node.id) || (justTurnedGreen && node.phase === 'M0' && node.status === 'scaffold')) {
          node.status = 'kept';
        }
      }

      state.trace.push({
        round,
        branchId: branch.branchId,
        decisionIds: batch.map((b) => b.id),
        packageProgress: report.packageProgress,
        verdict: 'KEEP',
        candidateRef: snapshot.candidateRef,
        metrics,
        achievedRung,
        summary: report.changeSummary,
      });

      await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
        briefId: `forge-${round}`,
        outcome: 'promoted',
        candidateRef: snapshot.candidateRef,
        changeSummary: report.changeSummary,
        metrics: {
          accuracyPassed: metrics.accuracyPassed,
          sanitizerZeroError: metrics.sanitizerZeroError,
          medianLatencyUs: metrics.medianLatencyUs,
          speedupVsBase: metrics.speedupVsBase,
          gainVsFirst: metrics.gainVsFirst,
          etaHw: metrics.etaHw,
        },
        profilingFeatures: profileRes.bottleneck,
        achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: profileRes.rawLogRef,
      });

      state.lastFeedback = `Round ${round} KEEP (${profileRes.medianLatencyUs}us): ${report.changeSummary}`;
      return { interrupted: false, justTurnedGreen };
    }

    if (isCompanionIntermediate) {
      delete state.branchSessionIds[branch.branchId];
      state.branchDebugRetries[branch.branchId] = 0;
      delete state.branchTriageFeedback[branch.branchId];

      // Exempt intermediate companion step (part k of n, k < n) from latency regression rollback.
      const intermediateSnap = await ctx.workspace.commitCandidate(branch.branchId, {
        summary: `[part ${report.packageProgress!.k}/${report.packageProgress!.n}] ${report.changeSummary}`,
        metrics,
        tags: ['companion-intermediate', ...batch.map((b) => b.id)],
      });

      await ctx.state.emitEvent({
        kind: 'candidate.committed',
        branchId: intermediateSnap.branchId,
        candidateId: intermediateSnap.candidateId,
        candidateRef: intermediateSnap.candidateRef,
        metrics,
      });

      state.branchWorkingRefs[branch.branchId] = intermediateSnap.candidateRef;
      for (const node of state.decisions) {
        if (batchIds.has(node.id)) {
          node.status = 'reopened';
        }
      }

      state.trace.push({
        round,
        branchId: branch.branchId,
        decisionIds: batch.map((b) => b.id),
        packageProgress: report.packageProgress,
        verdict: 'NEUTRAL',
        candidateRef: intermediateSnap.candidateRef,
        metrics,
        achievedRung,
        summary: report.changeSummary,
      });

      await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
        briefId: `forge-${round}`,
        outcome: 'promoted',
        candidateRef: intermediateSnap.candidateRef,
        changeSummary: `[companion exemption part ${report.packageProgress!.k} of ${report.packageProgress!.n}] ${report.changeSummary}`,
        metrics: {
          accuracyPassed: metrics.accuracyPassed,
          sanitizerZeroError: metrics.sanitizerZeroError,
          medianLatencyUs: metrics.medianLatencyUs,
          speedupVsBase: metrics.speedupVsBase,
          gainVsFirst: metrics.gainVsFirst,
          etaHw: metrics.etaHw,
        },
        profilingFeatures: profileRes.bottleneck,
        achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: profileRes.rawLogRef,
      });

      state.lastFeedback = `Round ${round} companion part ${report.packageProgress!.k} of ${report.packageProgress!.n} exempted from rollback (${profileRes.medianLatencyUs}us vs best ${prevBranchBestUs}us).`;
      return { interrupted: false, justTurnedGreen: false };
    }

    // Performance regression outside companion exemption -> rollback to branch best.
    const failureClass: FailureClass =
      classifyFailure({
        build: buildRes,
        verify: verifyRes,
        profile: profileRes,
        previousBestUs: prevBranchBestUs,
      }) ?? 'perf_regression';
    const triageAction = decideTriageAction({
      failureClass,
      consecutiveDebugRetries: consecutiveRetries,
      maxDebugRetries,
      enableFailureTriage: config.enableFailureTriage,
      hasResumeSession: Boolean(activeSessionId) && supportsResume,
    });

    delete state.branchSessionIds[branch.branchId];
    state.branchDebugRetries[branch.branchId] = 0;
    delete state.branchTriageFeedback[branch.branchId];

    const rollbackTarget = state.branchBestRefs[branch.branchId];
    const rollbackReason = `Performance regression on ${branch.branchId}: ${profileRes.medianLatencyUs}us vs best ${prevBranchBestUs}us`;
    if (rollbackTarget) {
      await ctx.workspace.rollbackBranch(branch.branchId, rollbackTarget);
      await ctx.state.emitEvent({
        kind: 'branch.rolled_back',
        branchId: branch.branchId,
        toCandidateRef: rollbackTarget,
        reason: rollbackReason,
      });
      state.branchWorkingRefs[branch.branchId] = rollbackTarget;
    }

    if (state.openPendingPatch?.targetBranchId !== branch.branchId) {
      state.deadEndDirections.push({
        locus: branch.branchId,
        direction: report.changeSummary,
        reason: rollbackReason,
        round,
      });
    }

    const antiPatternDraft = buildFailureAntiPattern({
      taskId: ctx.taskId,
      branchId: branch.branchId,
      operatorCategory: ctx.frozenContract.operatorCategory,
      bottleneckType: profileRes.bottleneck.primaryBottleneck,
      failureClass,
      attemptedChange: report.changeSummary,
      build: buildRes,
      verify: verifyRes,
      profile: profileRes,
      previousBestUs: prevBranchBestUs,
      tags: [...batch.map((b) => b.id), 'perf_regression'],
    });
    antiPatternDraft.symptom = rollbackReason;

    if (config.enableRag && ctx.rag.enabled) {
      await ctx.rag.recordAntiPattern(antiPatternDraft);
    }

    state.trace.push({
      round,
      branchId: branch.branchId,
      decisionIds: batch.map((b) => b.id),
      packageProgress: report.packageProgress,
      verdict: 'REVERT',
      metrics,
      failureSignature: 'perf_regression',
      errorFingerprint: `perf_regression:${profileRes.bottleneck.primaryBottleneck}`,
      failureClass,
      triageAction,
      achievedRung,
      summary: report.changeSummary,
    });
    state.triageHistory.push({
      round,
      branchId: branch.branchId,
      failureClass,
      action: triageAction,
      summary: rollbackReason,
    });

    await this.emitDispatchSummary(ctx, dispatchId, branch.branchId, {
      briefId: `forge-${round}`,
      outcome: 'reverted_perf_regression',
      changeSummary: report.changeSummary,
      metrics: {
        accuracyPassed: metrics.accuracyPassed,
        sanitizerZeroError: metrics.sanitizerZeroError,
        medianLatencyUs: metrics.medianLatencyUs,
        speedupVsBase: metrics.speedupVsBase,
        gainVsFirst: metrics.gainVsFirst,
        etaHw: metrics.etaHw,
      },
      profilingFeatures: profileRes.bottleneck,
      antiPatternLearned: {
        symptom: rollbackReason,
        attemptedChange: report.changeSummary,
        rootCause: antiPatternDraft.rootCause,
        failureClass,
        remediation: antiPatternDraft.remediation,
      },
      failureClass,
      triageAction,
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: profileRes.rawLogRef,
    });

    state.lastFeedback = `Round ${round} REVERT (${rollbackReason})`;
    return { interrupted: false, justTurnedGreen: false };
  }

  private async emitDispatchSummary(
    ctx: Stage2HostContext,
    dispatchId: string,
    branchId: string,
    fields: Omit<z.input<typeof RunSummarySchema>, 'dispatchId' | 'branchId'>,
  ): Promise<void> {
    const summary = RunSummarySchema.parse({
      ...fields,
      dispatchId,
      branchId,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId,
      summary,
    });
  }

  private tryBuildConvergedOutcome(
    ctx: Stage2HostContext,
    state: ForgeAscendCheckpoint,
    reason: string,
    explicitDraft?: RefactorExperienceDraft,
  ): Stage2Outcome | undefined {
    const best = state.globalBest;
    if (!best) {
      return undefined;
    }
    return {
      kind: 'candidate_ready',
      candidateId: best.candidateId,
      branchId: best.branchId,
      candidateRef: best.candidateRef,
      metricsSummary: best.metrics,
      experienceDraft: synthesizeExperienceDraft(ctx, state, reason, explicitDraft),
    };
  }
}

function computeVerifyFingerprint(verifyRes: VerifyResult): string {
  if (!verifyRes.sanitizer.zeroError || !verifyRes.sanitizer.passed) {
    const kinds = verifyRes.sanitizer.issues.map((i) => i.kind).join(',') || 'sanitizer';
    return `sanitizer:${kinds}`;
  }
  const cases = verifyRes.accuracy.failedCaseIds.join(',') || 'acc';
  const worst = verifyRes.accuracy.worstMaxRelError.toFixed(4);
  return `accuracy:${cases}:${worst}`;
}
