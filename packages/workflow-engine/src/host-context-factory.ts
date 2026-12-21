import crypto from 'node:crypto';
import path from 'node:path';
import {
  BudgetExhaustedError,
  type BudgetTracker,
  type HttpMcpRelayServer,
  type MeteredToolchainService,
} from '@multiops/ascend-toolchain';
import type {
  AgentCommsMessage,
  AgentErrorCode,
  CandidateMetrics,
  FrozenSpecContract,
  ProfilingBottleneckSummary,
  RagSnippet,
  RooflineMetrics,
  SealedBuildResult,
  SealedRef,
  HardwareMechanismDraft,
  HardwareMechanismEntry,
  BinaryInspectionResult,
  PairedBenchmarkResult,
  Stage2DomainEvent,
  TaskMeta,
} from '@multiops/contracts';
import type { LocalHybridRagEngine } from '@multiops/rag-engine';
import {
  buildHardwareMechanismReviewPrompt,
  parseHardwareMechanismReviewOutput,
  type LlmMechanismReviewer,
} from '@multiops/rag-engine';
import type {
  AgentHarnessInstance,
  AgentHarnessRegistry,
  AgentTaskEnvelope,
  BranchWorkspaceHandle,
  BuildResult,
  CandidateCommitMeta,
  CandidateSnapshot,
  HumanAssistanceRequest,
  HumanAssistanceResponse,
  InitProjectResult,
  ProfileResult,
  RagAntiPatternQuery,
  ScopedMcpEndpoint,
  ScopedMcpToolCall,
  ScopedMcpToolResult,
  SealGenerationRequest,
  Stage2HostContext,
  ToolchainProfileOptions,
  ToolchainVerifyOptions,
  UnifiedDiffResult,
  VerifyResult,
  VerifyWithFidelityResult,
} from '@multiops/stage2-spi';
import {
  SealedArtifactStore,
  writeFileAtomic,
  type CollaborationStore,
  type Stage2GitWorkspace,
  type TaskWorkspaceManager,
} from '@multiops/workspace-manager';
import { createCollaborationV2Adapter } from './collaboration-v2-adapter.js';
import type { Stage2SkillOverlay } from './stage-skills.js';
import { buildOutboxEntry, settleOutboxEntry } from './state-machine.js';

/**
 * Dependencies required to assemble a guardrailed `Stage2HostContext`.
 */
export interface CreateStage2HostContextDeps {
  taskMeta: TaskMeta;
  stageRevision: number;
  frozenContract: FrozenSpecContract;
  frozenDirPath: string;
  workspaceManager: TaskWorkspaceManager;
  gitWorkspace: Stage2GitWorkspace;
  meteredToolchain: MeteredToolchainService;
  ragEngine: LocalHybridRagEngine;
  harnessRegistry: AgentHarnessRegistry;
  stage2Skills?: Stage2SkillOverlay;
  budgetTracker: BudgetTracker;
  mcpRelayServer?: HttpMcpRelayServer;
  reworkDiagnostic?: Stage2HostContext['reworkDiagnostic'];
  abortSignal?: AbortSignal;
  dispatchId?: string;
  baselineLatencyUs?: number;
  firstCandidateLatencyUs?: number;
  onLatencyUpdated?: (
    baselineLatencyUs: number,
    firstCandidateLatencyUs: number,
    timing?: {
      timingProtocolVersion?: string;
      primaryCaseId?: string;
      device?: string;
    },
  ) => void | Promise<void>;
  onHumanAssistanceRequest?: (req: HumanAssistanceRequest) => Promise<HumanAssistanceResponse>;
  emitDomainEvent?: (event: Stage2DomainEvent) => Promise<void>;
  onSnapshotSaved?: (info: {
    snapshotSeq: number;
    stageRevision: number;
  }) => void | Promise<void>;
  onAgentMessage?: (message: AgentCommsMessage) => void;
  /**
   * Durable collaboration v2 store (阶段1 `CollaborationStore`). When provided and
   * `collaborationV2Enabled` is not false, the host context additionally exposes
   * `collaborationV2`, which switches the Stage 2 Leader/Student dispatch and
   * report control flow onto the persistent mailbox. Absent/unavailable stores
   * keep the v1 JSONL mailbox semantics unchanged.
   */
  collaborationStore?: CollaborationStore;
  /** Explicit capability switch (defaults to true when `collaborationStore` exists). */
  collaborationV2Enabled?: boolean;
  /** Notified after the engine commits collaboration records, so hosts can drain events. */
  onCollaborationActivity?: (info: { runId: string; operation: string }) => void | Promise<void>;
  /** Diagnostics sink for best-effort collaboration hooks. */
  collaborationWarn?: (message: string, meta?: Record<string, unknown>) => void;
}

function candidateMetricLevel(metrics: CandidateMetrics | undefined): 0 | 1 | 2 {
  if (metrics === undefined) {
    return 0;
  }
  const finalRatios =
    metrics.speedupVsBase !== undefined &&
    metrics.gainVsFirst !== undefined &&
    metrics.roofline?.speedup !== undefined &&
    metrics.roofline?.gainOpt !== undefined;
  return finalRatios ? 2 : 1;
}

function mapToolErrorCode(err: unknown): AgentErrorCode {
  if (err instanceof BudgetExhaustedError) {
    return 'QUOTA_EXCEEDED';
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return 'ABORTED';
  }
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code: unknown }).code === 'string'
  ) {
    const code = (err as { code: string }).code;
    if (code === 'LOCAL_QUOTA_EXCEEDED' || code === 'GLOBAL_BUDGET_EXHAUSTED') {
      return 'QUOTA_EXCEEDED';
    }
    if (code === 'RAG_NOT_ALLOWED' || code === 'DISPATCH_REVOKED') {
      return 'PERMISSION_DENIED';
    }
  }
  return 'TOOLCHAIN_RUNTIME_ERROR';
}

function countDiffLines(patch: string): { insertions: number; deletions: number } {
  const lines = patch.split(/\r?\n/);
  let insertions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      insertions += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
    }
  }
  return { insertions, deletions };
}

function resolveHarnessByRole(
  taskMeta: TaskMeta,
  harnessRegistry: AgentHarnessRegistry,
  role: string,
): AgentHarnessInstance {
  const taskAware = harnessRegistry as AgentHarnessRegistry & {
    resolveForTaskRole?: (taskMeta: TaskMeta, role: string) => AgentHarnessInstance;
  };
  if (typeof taskAware.resolveForTaskRole === 'function') {
    return taskAware.resolveForTaskRole(taskMeta, role);
  }
  const binding = taskMeta.config.roleBindings.find((b) => b.role === role);
  if (binding) {
    const bound = harnessRegistry.get(binding.instanceId);
    if (bound) {
      return bound;
    }
  }
  return harnessRegistry.resolveForRole(role);
}

/**
 * Assemble a strictly typed, guardrailed `Stage2HostContext` bridging workspace branches,
 * metered Ascend toolchain execution with real raw-log persistence, isolated RAG ablation,
 * budget B enforcement, heterogeneous harnesses, and human-in-the-loop callbacks.
 */
export function createStage2HostContext(deps: CreateStage2HostContextDeps): Stage2HostContext {
  const {
    taskMeta,
    stageRevision,
    frozenContract,
    frozenDirPath,
    workspaceManager,
    gitWorkspace,
    meteredToolchain,
    ragEngine,
    harnessRegistry,
    budgetTracker,
  } = deps;

  const taskId = taskMeta.taskId;
  const layout = workspaceManager.getLayout(taskId);
  const sealedStore = new SealedArtifactStore(layout.stage2Dir);
  const contextDispatchId =
    deps.dispatchId ?? `s2-r${stageRevision}-${crypto.randomUUID().slice(0, 8)}`;

  const branchCreatedAt = new Map<string, string>();
  const branchWorktrees = new Map<string, string>();
  const branchHeadRefs = new Map<string, string>();
  const emittedCreatedBranches = new Set<string>();
  const emittedCommitRefs = new Map<string, 0 | 1 | 2>();
  const pendingRollbackKeys = new Set<string>();

  let candidateSeq = 0;
  let logSeq = 0;
  let baselineLatencyUs = deps.baselineLatencyUs;
  let firstCandidateLatencyUs = deps.firstCandidateLatencyUs;
  let lastProfileTiming: import('@multiops/contracts').TimingEvidence | undefined;
  let lastProfileDevice: string | undefined;
  const verifiedBranches = new Set<string>();

  const abortSignal = deps.abortSignal ?? new AbortController().signal;
  let eventEmitQueue: Promise<void> = Promise.resolve();
  let gitMutationQueue: Promise<void> = Promise.resolve();

  const enqueueSerial = <T>(
    getQueue: () => Promise<void>,
    setQueue: (next: Promise<void>) => void,
    task: () => Promise<T>,
  ): Promise<T> => {
    const run = getQueue().then(task, task);
    setQueue(
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  };

  const withGitMutationLock = <T>(task: () => Promise<T>): Promise<T> =>
    enqueueSerial(
      () => gitMutationQueue,
      (next) => {
        gitMutationQueue = next;
      },
      task,
    );

  const rawEmitDomainEvent =
    deps.emitDomainEvent ??
    (async (event: Stage2DomainEvent): Promise<void> => {
      await workspaceManager.appendEvent(taskId, {
        taskId,
        stageRevision,
        type: 'stage2.domain',
        payload: event,
      });
    });

  const emitDomainEvent = (event: Stage2DomainEvent): Promise<void> =>
    enqueueSerial(
      () => eventEmitQueue,
      (next) => {
        eventEmitQueue = next;
      },
      () => rawEmitDomainEvent(event),
    );

  const persistRawLog = async (prefix: string, branchId: string, rawLog: string): Promise<string> => {
    logSeq += 1;
    const safeBranch = branchId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const dispatchDir = layout.getDispatchDir(contextDispatchId);
    const logPath = path.join(dispatchDir, `${prefix}-${logSeq}-${safeBranch}.log`);
    await writeFileAtomic(logPath, rawLog);
    return logPath;
  };

  const safePathSegment = (value: string, fallback: string): string => {
    const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
    return cleaned.length > 0 ? cleaned.slice(0, 120) : fallback;
  };

  const collaborationArtifactsDir = path.join(layout.stage2Dir, 'collaboration', 'artifacts');

  /**
   * Capability-gated v2 collaboration port. Creating the adapter performs no I/O;
   * when no store is supplied (sqlite unavailable, feature disabled or an older
   * host) the strategies keep using the v1 mailbox port unchanged.
   */
  const harnessProviderFor = (role: string): string => {
    try {
      return resolveHarnessByRole(taskMeta, harnessRegistry, role).presetId || 'unknown';
    } catch {
      return 'unknown';
    }
  };
  const collaborationV2 =
    deps.collaborationStore !== undefined && deps.collaborationV2Enabled !== false
      ? createCollaborationV2Adapter({
          store: deps.collaborationStore,
          stageRevision,
          leaderProvider: harnessProviderFor('stage2_leader'),
          studentProvider: harnessProviderFor('stage2_subagent'),
          workingDir: layout.taskDir,
          onActivity: deps.onCollaborationActivity,
          warn: deps.collaborationWarn,
        })
      : undefined;

  const resolveWorktree = async (branchId: string): Promise<string> => {
    const cached = branchWorktrees.get(branchId);
    if (cached) {
      await deps.stage2Skills?.ensureBranchMounts(cached);
      return cached;
    }
    const listed = await gitWorkspace.listBranches();
    const found = listed.find((b) => b.branchId === branchId);
    if (!found) {
      throw new Error(`Stage 2 branch "${branchId}" does not exist`);
    }
    branchWorktrees.set(branchId, found.worktreePath);
    await deps.stage2Skills?.ensureBranchMounts(found.worktreePath);
    return found.worktreePath;
  };

  const hostContext: Stage2HostContext = {
    taskId,
    stageRevision,
    frozenContract,
    frozenDirReadOnlyPath: frozenDirPath,
    ...(deps.reworkDiagnostic !== undefined ? { reworkDiagnostic: deps.reworkDiagnostic } : {}),
    abortSignal,

    workspace: {
      async createBranch(
        branchId: string,
        fromCandidateRef?: string,
        opts?: { cleanSlate?: boolean },
      ): Promise<BranchWorkspaceHandle> {
        return withGitMutationLock(async () => {
          budgetTracker.registerBranch(branchId);
          const handle = await gitWorkspace.createBranch(branchId, fromCandidateRef, opts);
          await deps.stage2Skills?.ensureBranchMounts(handle.worktreePath);
          const nowIso = new Date().toISOString();
          branchCreatedAt.set(branchId, nowIso);
          branchWorktrees.set(branchId, handle.worktreePath);
          if (fromCandidateRef && opts?.cleanSlate !== true) {
            branchHeadRefs.set(branchId, fromCandidateRef);
          }
          emittedCreatedBranches.add(branchId);
          await emitDomainEvent({
            kind: 'branch.created',
            branchId,
            ...(fromCandidateRef && opts?.cleanSlate !== true
              ? { fromCandidateRef }
              : {}),
          });
          return {
            branchId: handle.branchId,
            worktreePath: handle.worktreePath,
            ...(handle.baseCandidateRef ? { baseCandidateRef: handle.baseCandidateRef } : {}),
            ...(fromCandidateRef && opts?.cleanSlate !== true
              ? { headCandidateRef: fromCandidateRef }
              : {}),
            createdAt: nowIso,
          };
        });
      },

      async listBranches(): Promise<BranchWorkspaceHandle[]> {
        const branches = await gitWorkspace.listBranches();
        return branches.map((b) => {
          branchWorktrees.set(b.branchId, b.worktreePath);
          const createdAt = branchCreatedAt.get(b.branchId) ?? new Date().toISOString();
          branchCreatedAt.set(b.branchId, createdAt);
          const headRef = branchHeadRefs.get(b.branchId);
          return {
            branchId: b.branchId,
            worktreePath: b.worktreePath,
            ...(b.baseCandidateRef ? { baseCandidateRef: b.baseCandidateRef } : {}),
            ...(headRef ? { headCandidateRef: headRef } : {}),
            createdAt,
          };
        });
      },

      async commitCandidate(
        branchId: string,
        meta: CandidateCommitMeta,
      ): Promise<CandidateSnapshot> {
        candidateSeq += 1;
        const candidateId = meta.candidateId ?? `cand-r${stageRevision}-${candidateSeq}`;
        const operationId = `${taskId}:${branchId}:${candidateId}`;
        const intent = buildOutboxEntry({
          entryId: `cand-${operationId}`,
          taskId,
          stageRevision,
          actionType: 'candidate.commit',
          replayClass: 'PROCESS_BOUND',
          status: 'in_flight',
          payload: {
            candidateId,
            operationId,
            branchId,
            summary: meta.summary,
            ...(meta.metrics ? { metrics: meta.metrics } : {}),
          },
        });
        await workspaceManager.appendOutbox(taskId, intent);
        let snap: CandidateSnapshot;
        try {
          snap = await withGitMutationLock(async () => {
            const committed = await gitWorkspace.commitCandidate(branchId, {
              candidateId,
              summary: meta.summary,
              operationId,
              ...(meta.tags ? { tags: meta.tags } : {}),
            });
            branchHeadRefs.set(branchId, committed.candidateRef);
            emittedCommitRefs.set(`${branchId}\0${committed.candidateRef}`, candidateMetricLevel(meta.metrics));
            return committed;
          });
        } catch (err) {
          await workspaceManager.appendOutbox(
            taskId,
            settleOutboxEntry(intent, 'failed', err instanceof Error ? err.message : String(err)),
          );
          throw err;
        }
        await workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(
            {
              ...intent,
              payload: {
                ...(intent.payload as Record<string, unknown>),
                candidateRef: snap.candidateRef,
                commitSha: snap.commitSha,
                ...(meta.metrics ? { metrics: meta.metrics } : {}),
              },
            },
            'completed',
          ),
        );
        await emitDomainEvent({
          kind: 'candidate.committed',
          branchId,
          candidateId: snap.candidateId,
          candidateRef: snap.candidateRef,
          ...(meta.metrics ? { metrics: meta.metrics } : {}),
        });
        return {
          candidateId: snap.candidateId,
          branchId: snap.branchId,
          candidateRef: snap.candidateRef,
          commitSha: snap.commitSha,
          summary: snap.summary,
          ...(meta.metrics ? { metrics: meta.metrics } : {}),
          createdAt: snap.createdAt,
        };
      },

      async rollbackBranch(branchId: string, toCandidateRef: string): Promise<void> {
        await withGitMutationLock(async () => {
          await gitWorkspace.rollbackBranch(branchId, toCandidateRef);
          branchHeadRefs.set(branchId, toCandidateRef);
          pendingRollbackKeys.add(`${branchId}\0${toCandidateRef}`);
        });
        await emitDomainEvent({
          kind: 'branch.rolled_back',
          branchId,
          toCandidateRef,
          reason: 'Rolled back branch to prior candidate snapshot',
        });
      },

      async diffCandidates(baseRef: string, targetRef: string): Promise<UnifiedDiffResult> {
        const diff = await gitWorkspace.diffCandidates(baseRef, targetRef);
        const { insertions, deletions } = countDiffLines(diff.unifiedDiff);
        return {
          baseRef: diff.baseRef,
          targetRef: diff.targetRef,
          patch: diff.unifiedDiff,
          filesChanged: diff.changedFiles,
          insertions,
          deletions,
        };
      },

      getSealedStoreDir(): string {
        return sealedStore.getSealedRootPath();
      },

      async sealGeneration(req: SealGenerationRequest): Promise<SealedRef> {
        const entryPoint =
          req.entryPoint ??
          `${frozenContract.operatorName
            .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
            .replace(/[^a-zA-Z0-9]+/g, '_')
            .toLowerCase()}_kernel`;
        return sealedStore.writeSealedGeneration({
          genId: req.genId,
          ...(req.soBytes ? { soBytes: req.soBytes } : {}),
          ...(req.soPath ? { soPath: req.soPath } : {}),
          abiVersion: req.abiVersion ?? '2',
          entryPoint,
          socVersion: req.socVersion ?? taskMeta.environment.npuDeviceName,
          npuArch: req.npuArch ?? 'dav-3510',
          cannVersion: req.cannVersion ?? taskMeta.environment.cannVersion,
          ...(req.sourceCandidateRef
            ? { sourceCandidateRef: req.sourceCandidateRef }
            : {}),
          ...(req.sourceCommitSha ? { sourceCommitSha: req.sourceCommitSha } : {}),
          ...(req.frozenManifestSha256
            ? { frozenManifestSha256: req.frozenManifestSha256 }
            : {}),
          ...(req.referenceLatencyUs !== undefined
            ? { referenceLatencyUs: req.referenceLatencyUs }
            : {}),
          ...(req.inspection ? { inspection: req.inspection } : {}),
          ...(req.disasmText ? { disasmText: req.disasmText } : {}),
          ...(req.sourceFiles ? { sourceFiles: req.sourceFiles } : {}),
          ...(req.provenance ? { provenance: req.provenance } : {}),
        });
      },
    },

    toolchain: {
      async initOperatorProject(
        branchId: string,
        opts?: { skeletonOnly?: boolean },
      ): Promise<InitProjectResult> {
        const workDir = await resolveWorktree(branchId);
        const res = await meteredToolchain.initOperatorProject({
          workDir,
          contract: frozenContract,
          ...(opts?.skeletonOnly !== undefined
            ? { skeletonOnly: opts.skeletonOnly }
            : {}),
          signal: abortSignal,
        });
        return {
          ok: res.ok,
          branchId,
          projectPath: res.projectDir,
          generatedFiles: res.generatedFiles,
          ...(res.message ? { message: res.message } : {}),
        };
      },

      async build(
        branchId: string,
        opts?: { clean?: boolean; timeoutMs?: number },
      ): Promise<BuildResult> {
        const workDir = await resolveWorktree(branchId);
        const res = await meteredToolchain.build({
          workDir,
          operatorName: frozenContract.operatorName,
          clean: opts?.clean,
          timeoutMs: opts?.timeoutMs,
          signal: abortSignal,
        });
        const rawLogRef = await persistRawLog('build', branchId, res.rawLog);
        return {
          ok: res.ok,
          durationMs: res.durationMs,
          exitCode: res.exitCode,
          diagnostics: res.diagnostics,
          rawLogRef,
          ...(res.artifactPath ? { artifactPath: res.artifactPath } : {}),
          ...(res.failureSource !== undefined ? { failureSource: res.failureSource } : {}),
          ...(res.failureSource === 'tool'
            ? {
                toolFailure: {
                  phase: 'build' as const,
                  reason:
                    res.toolFailure?.reason ??
                    res.diagnostics.find((d) => d.severity === 'error')?.message ??
                    res.rawLog.slice(0, 800),
                },
              }
            : {}),
        };
      },

      async buildSealedRelease(
        branchId: string,
        opts?: { stripDebug?: boolean },
      ): Promise<SealedBuildResult> {
        const workDir = await resolveWorktree(branchId);
        return meteredToolchain.buildSealedRelease(
          {
            workDir,
            operatorName: frozenContract.operatorName,
            clean: true,
            useCcache: false,
            signal: abortSignal,
          },
          opts,
        );
      },

      inspectArtifact(
        soPath: string,
        opts?: { allowDisasm?: boolean },
      ): Promise<BinaryInspectionResult> {
        return meteredToolchain.inspectArtifact(soPath, opts);
      },

      async benchmarkAgainstSealed(
        branchId: string,
        sealed: SealedRef,
        opts?: ToolchainProfileOptions & { refInJob?: boolean },
      ): Promise<ProfileResult & { paired: PairedBenchmarkResult }> {
        const workDir = await resolveWorktree(branchId);
        const res = await meteredToolchain.benchmarkAgainstSealed(
          {
            workDir,
            contract: frozenContract,
            ...(frozenDirPath !== undefined ? { frozenDirPath } : {}),
            baselineLatencyUs,
            firstCandidateLatencyUs,
            pPeakOpsPerSec: taskMeta.environment.pPeakOpsPerSec,
            bPeakBytesPerSec: taskMeta.environment.bPeakBytesPerSec,
            warmupRuns: opts?.warmupRuns,
            repeatRuns: opts?.repeatRuns,
            timeoutMs: opts?.timeoutMs,
            smokeOnly: opts?.smokeOnly,
            maxRung: opts?.maxRung,
            skipSanitizer: opts?.skipSanitizer,
            signal: abortSignal,
          },
          sealed,
          {
            ...(opts?.refInJob !== undefined ? { refInJob: opts.refInJob } : {}),
          },
        );
        const rawLogRef = await persistRawLog('paired-profile', branchId, res.rawLog);
        if (res.ok && res.toolFailure === undefined) {
          lastProfileTiming = res.timing;
          lastProfileDevice = res.verificationEvidence?.profiling?.device;
          await emitDomainEvent({
            kind: 'profiling.collected',
            branchId,
            summary: res.profiling,
            roofline: res.roofline,
          });
        }
        return {
          ok: res.ok,
          medianLatencyUs: res.profiling.medianLatencyUs,
          ...(res.timing !== undefined ? { timing: res.timing } : {}),
          ...(res.toolFailure !== undefined
            ? {
                toolFailure: {
                  phase: 'profile' as const,
                  reason: res.toolFailure.reason,
                },
              }
            : {}),
          ...(res.failureSource !== undefined ? { failureSource: res.failureSource } : {}),
          ...(res.failurePhase !== undefined ? { failurePhase: res.failurePhase } : {}),
          ...(res.failureExitCode !== undefined
            ? { failureExitCode: res.failureExitCode }
            : {}),
          ...(res.compileDiagnostics !== undefined
            ? { compileDiagnostics: res.compileDiagnostics }
            : {}),
          speedupVsBase: res.roofline.speedup,
          gainVsFirst: res.roofline.gainOpt,
          roofline: res.roofline,
          bottleneck: res.profiling,
          ...(res.achievedRung !== undefined ? { achievedRung: res.achievedRung } : {}),
          evalConsumed: 1,
          durationMs: res.durationMs,
          rawLogRef,
          paired: res.paired,
        };
      },

      async verifyAccuracyAndMemory(
        branchId: string,
        opts?: ToolchainVerifyOptions,
      ): Promise<VerifyResult> {
        const workDir = await resolveWorktree(branchId);
        const res = await meteredToolchain.verifyAccuracyAndMemory({
          workDir,
          contract: frozenContract,
          frozenDirPath,
          timeoutMs: opts?.timeoutMs,
          smokeOnly: opts?.smokeOnly,
          maxRung: opts?.maxRung,
          skipSanitizer: opts?.skipSanitizer,
          signal: abortSignal,
        });
        if (res.ok && res.accuracy.passed && res.sanitizer.zeroError) {
          verifiedBranches.add(branchId);
        }
        const rawLogRef = await persistRawLog('verify', branchId, res.rawLog);
        return {
          ok: res.ok,
          accuracy: res.accuracy,
          sanitizer: res.sanitizer,
          ...(res.achievedRung !== undefined ? { achievedRung: res.achievedRung } : {}),
          evalConsumed: 1,
          durationMs: res.durationMs,
          rawLogRef,
          ...(res.failureSource !== undefined ? { failureSource: res.failureSource } : {}),
          ...(res.failurePhase !== undefined ? { failurePhase: res.failurePhase } : {}),
          ...(res.failureExitCode !== undefined
            ? { failureExitCode: res.failureExitCode }
            : {}),
          ...(res.compileDiagnostics !== undefined
            ? { compileDiagnostics: res.compileDiagnostics }
            : {}),
          ...(res.failureSource === 'tool'
            ? {
                toolFailure: {
                  phase: 'verify' as const,
                  reason: res.toolFailure?.reason ?? res.rawLog.slice(0, 800),
                },
              }
            : {}),
        };
      },

      async verifyWithFidelity(
        branchId: string,
        opts?: ToolchainVerifyOptions & { enableMultiFidelity?: boolean; operationId?: string },
      ): Promise<VerifyWithFidelityResult> {
        const workDir = await resolveWorktree(branchId);
        const res = await meteredToolchain.verifyWithFidelity(
          {
            workDir,
            contract: frozenContract,
            frozenDirPath,
            timeoutMs: opts?.timeoutMs,
            ...(opts?.operationId !== undefined ? { operationId: opts.operationId } : {}),
            signal: abortSignal,
          },
          {
            enableMultiFidelity: opts?.enableMultiFidelity,
            ...(opts?.operationId !== undefined ? { operationId: opts.operationId } : {}),
          },
        );
        if (res.ok && res.full.accuracy.passed && res.full.sanitizer.zeroError) {
          verifiedBranches.add(branchId);
        }
        const toSpi = async (raw: typeof res.full): Promise<VerifyResult> => ({
          ok: raw.ok,
          accuracy: raw.accuracy,
          sanitizer: raw.sanitizer,
          ...(raw.achievedRung !== undefined ? { achievedRung: raw.achievedRung } : {}),
          evalConsumed: 1,
          durationMs: raw.durationMs,
          rawLogRef: await persistRawLog('verify', branchId, raw.rawLog),
          ...(raw.failureSource !== undefined ? { failureSource: raw.failureSource } : {}),
          ...(raw.failurePhase !== undefined ? { failurePhase: raw.failurePhase } : {}),
          ...(raw.failureExitCode !== undefined
            ? { failureExitCode: raw.failureExitCode }
            : {}),
          ...(raw.compileDiagnostics !== undefined
            ? { compileDiagnostics: raw.compileDiagnostics }
            : {}),
          ...(raw.failureSource === 'tool'
            ? {
                toolFailure: {
                  phase: 'verify' as const,
                  reason: raw.toolFailure?.reason ?? raw.rawLog.slice(0, 800),
                },
              }
            : {}),
        });
        return {
          ok: res.ok,
          ...(res.smoke !== undefined ? { smoke: await toSpi(res.smoke) } : {}),
          full: await toSpi(res.full),
          achievedRung: res.achievedRung,
          evalsConsumed: res.evalsConsumed,
        };
      },

      async benchmarkAndProfile(
        branchId: string,
        opts?: ToolchainProfileOptions,
      ): Promise<ProfileResult> {
        const workDir = await resolveWorktree(branchId);
        const res = await meteredToolchain.benchmarkAndProfile({
          workDir,
          contract: frozenContract,
          ...(frozenDirPath !== undefined ? { frozenDirPath } : {}),
          baselineLatencyUs,
          firstCandidateLatencyUs,
          pPeakOpsPerSec: taskMeta.environment.pPeakOpsPerSec,
          bPeakBytesPerSec: taskMeta.environment.bPeakBytesPerSec,
          warmupRuns: opts?.warmupRuns,
          repeatRuns: opts?.repeatRuns,
          timeoutMs: opts?.timeoutMs,
          smokeOnly: opts?.smokeOnly,
          maxRung: opts?.maxRung,
          skipSanitizer: opts?.skipSanitizer,
          signal: abortSignal,
        });
        const rawLogRef = await persistRawLog('profile', branchId, res.rawLog);
        const profileValid =
          res.ok && res.toolFailure === undefined && res.failureSource !== 'tool';
        if (profileValid) {
          lastProfileTiming = res.timing;
          lastProfileDevice = res.verificationEvidence?.profiling?.device;
          await emitDomainEvent({
            kind: 'profiling.collected',
            branchId,
            summary: res.profiling,
            roofline: res.roofline,
          });
        }
        return {
          ok: res.ok,
          medianLatencyUs: res.profiling.medianLatencyUs,
          ...(res.timing !== undefined ? { timing: res.timing } : {}),
          ...(res.toolFailure !== undefined
            ? {
                toolFailure: {
                  phase: 'profile' as const,
                  reason: res.toolFailure.reason,
                },
              }
            : {}),
          ...(res.failureSource !== undefined ? { failureSource: res.failureSource } : {}),
          ...(res.failurePhase !== undefined ? { failurePhase: res.failurePhase } : {}),
          ...(res.failureExitCode !== undefined
            ? { failureExitCode: res.failureExitCode }
            : {}),
          ...(res.compileDiagnostics !== undefined
            ? { compileDiagnostics: res.compileDiagnostics }
            : {}),
          speedupVsBase: res.roofline.speedup,
          gainVsFirst: res.roofline.gainOpt,
          roofline: res.roofline,
          bottleneck: res.profiling,
          ...(res.achievedRung !== undefined ? { achievedRung: res.achievedRung } : {}),
          evalConsumed: 1,
          durationMs: res.durationMs,
          rawLogRef,
        };
      },

      async persistBaselineSample(
        latencyUs: number,
      ): Promise<
        { baselineLatencyUs: number; firstCandidateLatencyUs: number } | undefined
      > {
        if (
          firstCandidateLatencyUs === undefined &&
          Number.isFinite(latencyUs) &&
          latencyUs > 0
        ) {
          firstCandidateLatencyUs = latencyUs;
          baselineLatencyUs = baselineLatencyUs ?? latencyUs;
          await deps.onLatencyUpdated?.(
            baselineLatencyUs,
            firstCandidateLatencyUs,
            lastProfileTiming !== undefined || lastProfileDevice !== undefined
              ? {
                  ...(lastProfileTiming?.protocolVersion !== undefined
                    ? { timingProtocolVersion: lastProfileTiming.protocolVersion }
                    : {}),
                  ...(lastProfileTiming?.primaryCaseId !== undefined
                    ? { primaryCaseId: lastProfileTiming.primaryCaseId }
                    : {}),
                  ...(lastProfileDevice !== undefined ? { device: lastProfileDevice } : {}),
                }
              : undefined,
          );
        }
        if (baselineLatencyUs === undefined || firstCandidateLatencyUs === undefined) {
          return undefined;
        }
        return {
          baselineLatencyUs,
          firstCandidateLatencyUs,
        };
      },

      async issueBranchMcpRelay(
        branchId: string,
        opts: { maxEvalQuota: number; allowRag: boolean },
      ): Promise<ScopedMcpEndpoint> {
        const worktreePath = await resolveWorktree(branchId);
        const effectiveAllowRag = opts.allowRag && taskMeta.config.enableRag && ragEngine.enabled;
        const dispatcher = meteredToolchain.issueBranchMcpRelay({
          taskId,
          branchId,
          worktreePath,
          contract: frozenContract,
          maxEvalQuota: opts.maxEvalQuota,
          allowRag: effectiveAllowRag,
          ragPort: hostContext.rag,
          frozenDirPath,
          baselineLatencyUs,
          firstCandidateLatencyUs,
          pPeakOpsPerSec: taskMeta.environment.pPeakOpsPerSec,
          bPeakBytesPerSec: taskMeta.environment.bPeakBytesPerSec,
        });

        const rawInvoke = dispatcher.invoke.bind(dispatcher);
        dispatcher.invoke = async (toolName: string, args: unknown = {}): Promise<unknown> => {
          const rawOutput = await rawInvoke(toolName, args);
          let enrichedOutput = rawOutput;

          if (
            typeof rawOutput === 'object' &&
            rawOutput !== null &&
            'rawLog' in rawOutput &&
            typeof (rawOutput as { rawLog: unknown }).rawLog === 'string'
          ) {
            const rawLog = (rawOutput as { rawLog: string }).rawLog;
            const prefix =
              toolName === 'ascend_build'
                ? 'relay-build'
                : toolName === 'ascend_verify'
                  ? 'relay-verify'
                  : toolName === 'ascend_profile'
                    ? 'relay-profile'
                    : 'relay-tool';
            const rawLogRef = await persistRawLog(prefix, branchId, rawLog);
            enrichedOutput = { ...(rawOutput as Record<string, unknown>), rawLogRef };
          }

          if (toolName === 'ascend_profile' && typeof rawOutput === 'object' && rawOutput !== null) {
            const prof = rawOutput as {
              ok?: boolean;
              toolFailure?: unknown;
              failureSource?: string;
              profiling?: ProfilingBottleneckSummary;
              roofline?: RooflineMetrics;
            };
            if (
              prof.profiling &&
              prof.ok !== false &&
              prof.toolFailure === undefined &&
              prof.failureSource !== 'tool'
            ) {
              await emitDomainEvent({
                kind: 'profiling.collected',
                branchId,
                summary: prof.profiling,
                ...(prof.roofline ? { roofline: prof.roofline } : {}),
              });
            }
          }

          return enrichedOutput;
        };

        const descriptor = dispatcher.getEndpoint();
        const mounted = deps.mcpRelayServer?.getAddress()
          ? deps.mcpRelayServer.mountDispatcher(dispatcher)
          : undefined;

        return {
          endpointId: descriptor.endpointId,
          url: mounted ? mounted.url : `mcp://local-relay/${descriptor.endpointId}`,
          bearerToken: descriptor.token,
          branchId: descriptor.branchId,
          allowedTools: descriptor.allowedTools,
          maxEvalQuota: descriptor.maxEvalQuota,
          allowRag: descriptor.allowRag,
          get evalsConsumed(): number {
            return dispatcher.getEvalBudgetConsumed();
          },
          async invokeTool(call: ScopedMcpToolCall): Promise<ScopedMcpToolResult> {
            const startedMs = Date.now();
            try {
              const enrichedOutput = await dispatcher.invoke(call.toolName, call.arguments);
              return {
                ok: true,
                output: enrichedOutput,
                textSummary: `${call.toolName} succeeded`,
                durationMs: Math.max(0, Date.now() - startedMs),
              };
            } catch (err) {
              return {
                ok: false,
                errorCode: mapToolErrorCode(err),
                errorMessage: err instanceof Error ? err.message : String(err),
                durationMs: Math.max(0, Date.now() - startedMs),
              };
            }
          },
          async revoke(): Promise<void> {
            if (mounted) {
              await mounted.revoke('Dispatch completed');
            } else {
              dispatcher.revoke('Dispatch completed');
            }
          },
        };
      },
    },

    harnesses: {
      resolveForRole: (role) => {
        const instance = resolveHarnessByRole(taskMeta, harnessRegistry, role);
        const overlay = deps.stage2Skills;
        if (overlay === undefined) {
          return instance;
        }
        const wrapped: AgentHarnessInstance = {
          instanceId: instance.instanceId,
          presetId: instance.presetId,
          protocolDriver: instance.protocolDriver,
          ...(instance.profile !== undefined ? { profile: instance.profile } : {}),
          getCapabilities: () => instance.getCapabilities(),
          healthCheck: () => instance.healthCheck(),
          execute: async <TOutput = unknown>(envelope: AgentTaskEnvelope) =>
            instance.execute<TOutput>(
              await overlay.prepareEnvelope(role, instance, envelope),
            ),
        };
        return wrapped;
      },
    },

    rag: {
      get enabled(): boolean {
        // Task-level enableRag ablation switch is evaluated per-context without mutating global ragEngine state.
        return taskMeta.config.enableRag && ragEngine.enabled;
      },
      async queryStaticSpecs(query) {
        if (!taskMeta.config.enableRag || !ragEngine.enabled) {
          return [];
        }
        return ragEngine.queryStaticSpecs(query);
      },
      async queryRefactorCases(query) {
        if (!taskMeta.config.enableRag || !ragEngine.enabled) {
          return [];
        }
        return ragEngine.queryRefactorCases({
          ...query,
          includeAntiPatterns: query.includeAntiPatterns ?? true,
          targetSoc: query.targetSoc ?? taskMeta.environment.npuDeviceName,
          cannVersion: query.cannVersion ?? taskMeta.environment.cannVersion,
        });
      },
      async queryAntiPatterns(
        query: RagAntiPatternQuery & {
          queryText?: string;
          operatorCategory?: string;
          includeAntiPatterns?: boolean;
        },
      ): Promise<RagSnippet[]> {
        if (!taskMeta.config.enableRag || !ragEngine.enabled || query.includeAntiPatterns === false) {
          return [];
        }
        return ragEngine.queryAntiPatterns({
          ...query,
          targetSoc: query.targetSoc ?? taskMeta.environment.npuDeviceName,
          cannVersion: query.cannVersion ?? taskMeta.environment.cannVersion,
        });
      },
      async queryMechanisms(query) {
        if (!taskMeta.config.enableRag || !ragEngine.enabled) return [];
        return ragEngine.queryMechanisms(query);
      },
      async submitMechanism(draft: HardwareMechanismDraft): Promise<HardwareMechanismEntry> {
        if (!taskMeta.config.enableRag || !ragEngine.enabled) {
          throw new Error('RAG is disabled for this task');
        }
        const reviewer: LlmMechanismReviewer = async (entry) => {
          let harness: AgentHarnessInstance | undefined;
          for (const role of ['stage3_verify', 'stage2_leader'] as const) {
            try {
              harness = resolveHarnessByRole(taskMeta, harnessRegistry, role);
              break;
            } catch {
              // Try the next read-only role.
            }
          }
          if (!harness) {
            return {
              reviewer: 'llm',
              verdict: 'quarantined',
              operatorAgnostic: false,
              zeroSourceLeak: false,
              evidenceSufficient: false,
              reason: 'no independent reviewer harness is available',
              reviewedAt: new Date().toISOString(),
            };
          }
          try {
            const handle = await harness.execute({
              dispatchId: `mechanism-review-${entry.id}-${Date.now()}`,
              role: 'stage3_verify',
              workingDirectory: layout.taskDir,
              readOnlyPaths: [frozenDirPath],
              permissionMode: 'read_only',
              staticBriefMarkdown:
                'You are an independent hardware mechanism reviewer. Return strict JSON only.',
              perTurnPrompt: buildHardwareMechanismReviewPrompt(entry),
              abortSignal,
            });
            const result = await handle.result;
            return parseHardwareMechanismReviewOutput(result.outputText);
          } catch (err) {
            return {
              reviewer: 'llm',
              verdict: 'quarantined',
              operatorAgnostic: false,
              zeroSourceLeak: false,
              evidenceSufficient: false,
              reason: err instanceof Error ? err.message : String(err),
              reviewedAt: new Date().toISOString(),
            };
          }
        };
        return ragEngine.submitHardwareMechanism(draft, { llmReviewer: reviewer });
      },
      async recordAntiPattern(record) {
        // Respect the task-level `enableRag` ablation and backfill the active hardware
        // fingerprint when a strategy omits it.
        if (!taskMeta.config.enableRag || !ragEngine.enabled) {
          return;
        }
        await ragEngine.recordAntiPattern({
          ...record,
          targetSoc: record.targetSoc ?? taskMeta.environment.npuDeviceName,
          cannVersion: record.cannVersion ?? taskMeta.environment.cannVersion,
        });
      },
    },

    budget: {
      getSnapshot: () => budgetTracker.getSnapshot(),
      hasEvalBudget: (needed?: number) => budgetTracker.hasEvalBudget(needed),
    },

    state: {
      saveStrategyCheckpoint: async (opaqueState) => {
        const saved = await workspaceManager.saveStage2Snapshot(
          taskId,
          opaqueState,
          stageRevision,
        );
        await deps.onSnapshotSaved?.(saved);
      },
      loadStrategyCheckpoint: <T>() => workspaceManager.loadStage2State<T>(taskId),
      async emitEvent(event: Stage2DomainEvent): Promise<void> {
        if (event.kind === 'branch.created') {
          if (!event.reason && emittedCreatedBranches.has(event.branchId)) {
            return;
          }
        } else if (event.kind === 'candidate.committed') {
          const key = `${event.branchId}\0${event.candidateRef}`;
          const incomingLevel = candidateMetricLevel(event.metrics);
          const previousLevel = emittedCommitRefs.get(key);
          if (previousLevel !== undefined && incomingLevel <= previousLevel) {
            return;
          }
          emittedCommitRefs.set(key, incomingLevel);
        } else if (event.kind === 'branch.rolled_back') {
          const key = `${event.branchId}\0${event.toCandidateRef}`;
          if (pendingRollbackKeys.delete(key)) {
            return;
          }
        }
        await emitDomainEvent(event);
      },
      async requestHumanAssistance(req: HumanAssistanceRequest): Promise<HumanAssistanceResponse> {
        await emitDomainEvent({
          kind: 'human.assistance_requested',
          requestId: req.requestId,
          reason: req.reason,
          suggestedActions: req.suggestedActions,
        });
        const abortResponse = (): HumanAssistanceResponse => ({
          requestId: req.requestId,
          decision: 'abort',
          respondedAt: new Date().toISOString(),
        });
        if (abortSignal.aborted) {
          return abortResponse();
        }
        if (deps.onHumanAssistanceRequest) {
          const pending = deps.onHumanAssistanceRequest(req);
          return new Promise<HumanAssistanceResponse>((resolve, reject) => {
            let settled = false;
            const onAbort = (): void => {
              if (settled) return;
              settled = true;
              resolve(abortResponse());
            };
            abortSignal.addEventListener('abort', onAbort, { once: true });
            pending.then(
              (response) => {
                if (settled) return;
                settled = true;
                abortSignal.removeEventListener('abort', onAbort);
                resolve(response);
              },
              (err) => {
                if (settled) return;
                settled = true;
                abortSignal.removeEventListener('abort', onAbort);
                reject(err);
              },
            );
          });
        }
        return abortResponse();
      },
    },

    collaboration: {
      async postMessage(input) {
        const message = await workspaceManager.appendAgentCommsMessage(taskId, {
          messageId: `msg-${crypto.randomUUID()}`,
          taskId,
          stageRevision,
          timestamp: new Date().toISOString(),
          fromRole: input.fromRole,
          toRole: input.toRole,
          kind: input.kind,
          subject: input.subject,
          body: input.body,
          ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
          ...(input.replyToId !== undefined ? { replyToId: input.replyToId } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        });
        try {
          deps.onAgentMessage?.(message);
        } catch {
          // Live notification is best-effort; durable mailbox persistence already succeeded.
        }
        return message;
      },
      async saveArtifact(input) {
        const kindDir = safePathSegment(input.kind, 'artifact');
        const rawExt = input.extension?.trim() || '.md';
        const normalizedExt = /^\.[a-zA-Z0-9]+$/.test(rawExt)
          ? rawExt
          : `.${rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'md'}`;
        const baseName = safePathSegment(input.name, 'artifact');
        const artifactId = `art-${crypto.randomUUID()}`;
        const createdAt = new Date().toISOString();
        const filePath = path.join(
          collaborationArtifactsDir,
          kindDir,
          `${baseName}-${artifactId.slice(4, 12)}${normalizedExt}`,
        );
        await writeFileAtomic(filePath, input.content);
        return {
          artifactId,
          kind: input.kind,
          name: input.name,
          path: filePath,
          createdAt,
          bytes: Buffer.byteLength(input.content, 'utf8'),
          sha256: crypto.createHash('sha256').update(input.content, 'utf8').digest('hex'),
        };
      },
      async listMessages(opts) {
        const messages = await workspaceManager.readAgentCommsMessages(
          taskId,
          opts?.afterSeq ?? 0,
        );
        return opts?.branchId === undefined
          ? messages
          : messages.filter((message) => message.branchId === opts.branchId);
      },
    },
    ...(collaborationV2 !== undefined ? { collaborationV2 } : {}),
  };

  return hostContext;
}
