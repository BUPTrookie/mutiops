import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CampaignBudgetSchema,
  CampaignStateSchema,
  type BinaryInspectionResult,
  type CampaignBudget,
  type CampaignState,
  type GenerationRecord,
  type PairedBenchmarkResult,
  type SealedBuildResult,
  type SealedRef,
  type Stage2DomainEvent,
} from '@multiops/contracts';
import type { Stage2Outcome } from '@multiops/stage2-spi';
import type { CorrectnessMonitorStatus } from '@multiops/stage3-verify';

export interface CampaignBudgetLimit {
  maxEvals: number;
  maxWallClockMs: number;
  maxBranchesK: number;
}

export interface CampaignGenerationInput {
  genId: string;
  genIndex: number;
  parentGenId?: string;
  targetRatio: number;
  startMode: 'clean-slate' | 'warm-start';
  referenceMode: 'source' | 'blackbox';
  sealedRef?: SealedRef;
  refInspection?: BinaryInspectionResult;
}

export interface CampaignGenerationResult {
  outcome: Stage2Outcome;
  bestCandidateRef?: string;
  bestBranchId?: string;
  bestLatencyUs?: number;
  evalsUsed?: number;
  wallClockMs?: number;
}

export interface CampaignSealInput {
  genId: string;
  branchId: string;
  candidateRef: string;
  soPath?: string;
  soSha256?: string;
  abiVersion?: string;
  entryPoint?: string;
  inspection?: BinaryInspectionResult;
  disasmText?: string;
  sourceFiles?: Record<string, string>;
}

export interface CampaignRunnerDeps {
  taskId: string;
  campaignId?: string;
  taskDir?: string;
  campaignFilePath?: string;
  budgetLimit: CampaignBudgetLimit;
  campaignBudget?: Partial<CampaignBudget>;
  runGeneration(input: CampaignGenerationInput): Promise<CampaignGenerationResult>;
  sealGeneration?(input: CampaignSealInput): Promise<SealedRef>;
  buildSealedRelease?(input: {
    genId: string;
    branchId: string;
    candidateRef: string;
  }): Promise<SealedBuildResult | undefined>;
  inspectArtifact?(soPath: string): Promise<BinaryInspectionResult | undefined>;
  benchmarkAgainstSealed?(input: {
    genId: string;
    branchId: string;
    candidateRef: string;
    sealed: SealedRef;
  }): Promise<{ paired: PairedBenchmarkResult } | undefined>;
  emitEvent?(event: Stage2DomainEvent): Promise<void>;
  referenceMode?: 'source' | 'blackbox';
  generationStartMode?: 'clean-slate' | 'warm-start';
  correctnessMonitor?: {
    run?(): Promise<CorrectnessMonitorStatus>;
    check?(): Promise<CorrectnessMonitorStatus>;
  };
  now?: () => Date;
}

export interface CampaignRunResult {
  state: CampaignState;
  bestOutcome?: Stage2Outcome;
  bestGeneration?: GenerationRecord;
  monitorStatus?: CorrectnessMonitorStatus;
  /** True terminal failure/block outcome when the campaign stops without a deliverable candidate. */
  stopOutcome?: Stage2Outcome;
}

function genIdFor(index: number): string {
  return `gen-${String(index).padStart(4, '0')}`;
}

function campaignPath(deps: CampaignRunnerDeps): string | undefined {
  if (deps.campaignFilePath) return deps.campaignFilePath;
  if (deps.taskDir) return path.join(deps.taskDir, 'stage2', 'campaign.json');
  return undefined;
}

async function persistCampaign(
  deps: CampaignRunnerDeps,
  state: CampaignState,
): Promise<void> {
  const target = campaignPath(deps);
  if (!target) return;
  await fs.mkdir(path.dirname(target), { recursive: true });
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  const temp = `${target}.tmp`;
  await fs.writeFile(temp, payload, 'utf8');
  try {
    await fs.rename(temp, target);
  } catch {
    // Windows cannot atomically replace an existing file; replace after removing it.
    await fs.rm(target, { force: true });
    await fs.rename(temp, target);
  }
}

function normalizeBudget(
  limit: CampaignBudgetLimit,
  overrides?: Partial<CampaignBudget>,
): CampaignBudget {
  return CampaignBudgetSchema.parse({
    ...(overrides ?? {}),
    maxGenerations: overrides?.maxGenerations ?? 1,
  });
}

/**
 * Cross-generation Forge campaign coordinator. Generation execution is injected so the
 * workflow engine, tests, and future remote runners share the same promotion loop.
 */
export class CampaignOrchestrator {
  constructor(private readonly deps: CampaignRunnerDeps) {}

  async run(): Promise<CampaignRunResult> {
    const deps = this.deps;
    const now = deps.now ?? (() => new Date());
    const budget = normalizeBudget(deps.budgetLimit, deps.campaignBudget);
    const campaignId =
      deps.campaignId ?? `campaign-${deps.taskId}-${now().toISOString()}`;
    const state: CampaignState = CampaignStateSchema.parse({
      campaignId,
      taskId: deps.taskId,
      generations: [],
      budget,
      status: 'running',
    });

    let previousSealed: SealedRef | undefined;
    let previousInspection: BinaryInspectionResult | undefined;
    let bestOutcome: Stage2Outcome | undefined;
    let bestGeneration: GenerationRecord | undefined;
    let monitorStatus: CorrectnessMonitorStatus | undefined;
    let stopOutcome: Stage2Outcome | undefined;

    const emit = async (event: Stage2DomainEvent): Promise<void> => {
      await deps.emitEvent?.(event);
    };

    for (let genIndex = 0; genIndex < budget.maxGenerations; genIndex += 1) {
      const genId = genIdFor(genIndex);
      const startedAt = now().toISOString();
      const record: GenerationRecord = {
        genId,
        genIndex,
        ...(genIndex > 0 ? { parentGenId: genIdFor(genIndex - 1) } : {}),
        startMode: deps.generationStartMode ?? 'clean-slate',
        referenceMode: deps.referenceMode ?? 'source',
        targetRatio: genIndex === 0 ? 1 : budget.stepRatio,
        status: 'running',
        noiseFloorPct: budget.noiseFloorPct,
        evalsUsed: 0,
        wallClockMs: 0,
        startedAt,
      };
      state.generations.push(record);
      state.activeGenId = genId;
      await persistCampaign(deps, state);
      await emit({
        kind: 'campaign.generation_started',
        campaignId,
        genId,
        genIndex,
        targetRatio: record.targetRatio,
      });

      const generationStart = Date.now();
      let result: CampaignGenerationResult;
      try {
        result = await deps.runGeneration({
          genId,
          genIndex,
          ...(genIndex > 0 ? { parentGenId: genIdFor(genIndex - 1) } : {}),
          targetRatio: record.targetRatio,
          startMode: record.startMode,
          referenceMode: record.referenceMode,
          ...(previousSealed ? { sealedRef: previousSealed } : {}),
          ...(previousInspection ? { refInspection: previousInspection } : {}),
        });
      } catch (err) {
        record.status = 'stopped';
        record.completedAt = now().toISOString();
        record.wallClockMs = Math.max(1, Date.now() - generationStart);
        const message = err instanceof Error ? err.message : String(err);
        state.status = 'failed';
        state.stopReason = message;
        await persistCampaign(deps, state);
        await emit({
          kind: 'campaign.stopped',
          campaignId,
          reason: state.stopReason,
        });
        return {
          state,
          ...(bestOutcome ? { bestOutcome } : {}),
          ...(bestGeneration ? { bestGeneration } : {}),
          ...(monitorStatus ? { monitorStatus } : {}),
          stopOutcome: {
            kind: 'failed',
            errorCode: 'CAMPAIGN_EXCEPTION',
            retryable: false,
            message,
          },
        };
      }

      record.evalsUsed = Math.max(0, result.evalsUsed ?? 0);
      record.wallClockMs = Math.max(
        result.wallClockMs ?? 0,
        generationStart ? Date.now() - generationStart : 0,
      );
      record.completedAt = now().toISOString();
      record.bestCandidateRef = result.bestCandidateRef;
      record.bestLatencyUs = result.bestLatencyUs;

      if (deps.correctnessMonitor) {
        try {
          monitorStatus = deps.correctnessMonitor.run
            ? await deps.correctnessMonitor.run()
            : await deps.correctnessMonitor.check!();
        } catch (err) {
          monitorStatus = {
            verdict: 'Alarm',
            checkedProfiles: [],
            alarms: [err instanceof Error ? err.message : String(err)],
            warnings: [],
            checkedAt: now().toISOString(),
          };
        }
        if (monitorStatus.verdict === 'Alarm') {
          record.status = 'rejected';
          record.completedAt = now().toISOString();
          state.status = 'stopped';
          state.stopReason = 'correctness_monitor_alarm';
          await persistCampaign(deps, state);
          await emit({
            kind: 'campaign.stopped',
            campaignId,
            reason: 'correctness_monitor_alarm',
          });
          stopOutcome = {
            kind: 'failed',
            errorCode: 'CAMPAIGN_CORRECTNESS_ALARM',
            retryable: false,
            message:
              monitorStatus.alarms.length > 0
                ? `Correctness monitor alarm: ${monitorStatus.alarms.join('; ')}`
                : 'Correctness monitor alarm stopped the campaign',
          };
          break;
        }
      }

      if (result.outcome.kind !== 'candidate_ready' || !result.bestCandidateRef) {
        record.status = 'rejected';
        state.status = 'stopped';
        state.stopReason = 'no_candidate_ready';
        await persistCampaign(deps, state);
        await emit({
          kind: 'campaign.stopped',
          campaignId,
          reason: 'no_candidate_ready',
        });
        stopOutcome =
          result.outcome.kind !== 'candidate_ready'
            ? result.outcome
            : {
                kind: 'failed',
                errorCode: 'CAMPAIGN_MISSING_CANDIDATE_REF',
                retryable: false,
                message: 'Generation returned candidate_ready without a candidate reference',
              };
        break;
      }

      const candidateBranch = result.bestBranchId ?? 'arch-0';
      let sealedRef: SealedRef | undefined;
      let inspection: BinaryInspectionResult | undefined;
      let paired: PairedBenchmarkResult | undefined;

      if (budget.maxGenerations > 1) {
        const build = deps.buildSealedRelease
          ? await deps.buildSealedRelease({
              genId,
              branchId: candidateBranch,
              candidateRef: result.bestCandidateRef,
            })
          : undefined;
        if (build?.ok && deps.sealGeneration) {
          inspection =
            (build.soPath && deps.inspectArtifact
              ? await deps.inspectArtifact(build.soPath)
              : undefined) ?? undefined;
          sealedRef = await deps.sealGeneration({
            genId,
            branchId: candidateBranch,
            candidateRef: result.bestCandidateRef,
            ...(build.soPath ? { soPath: build.soPath } : {}),
            ...(build.soSha256 ? { soSha256: build.soSha256 } : {}),
            ...(build.abiVersion ? { abiVersion: build.abiVersion } : {}),
            ...(build.entryPoint ? { entryPoint: build.entryPoint } : {}),
            ...(inspection ? { inspection } : {}),
          });
          record.sealedRef = sealedRef;
          record.status = 'sealed';
          record.disasmVerdict = inspection?.verdict ?? sealedRef.disasmStatus;
          await emit({
            kind: 'campaign.generation_sealed',
            campaignId,
            genId,
            sealedSoSha256: sealedRef.soSha256,
            disasmVerdict: record.disasmVerdict,
          });
        }
      }

      if (genIndex === 0) {
        record.status = 'promoted';
        record.refLatencyUs = result.bestLatencyUs;
        record.ratioVsRef = 1;
        state.bestGenerationId = genId;
        bestGeneration = record;
        bestOutcome = result.outcome;
        previousSealed = sealedRef;
        previousInspection = inspection;
        await persistCampaign(deps, state);
        await emit({
          kind: 'campaign.generation_promoted',
          campaignId,
          genId,
          noiseFloorPct: budget.noiseFloorPct,
        });
      } else {
        if (!previousSealed || !deps.benchmarkAgainstSealed) {
          record.status = 'stopped';
          state.status = 'stopped';
          state.stopReason = 'paired_benchmark_unavailable';
          await persistCampaign(deps, state);
          await emit({
            kind: 'campaign.stopped',
            campaignId,
            reason: 'paired_benchmark_unavailable',
          });
          break;
        }
        const comparison = await deps.benchmarkAgainstSealed({
          genId,
          branchId: candidateBranch,
          candidateRef: result.bestCandidateRef,
          sealed: previousSealed,
        });
        if (!comparison) {
          record.status = 'stopped';
          state.status = 'stopped';
          state.stopReason = 'paired_benchmark_unavailable';
          await persistCampaign(deps, state);
          await emit({
            kind: 'campaign.stopped',
            campaignId,
            reason: 'paired_benchmark_unavailable',
          });
          break;
        }
        paired = comparison.paired;
        record.refLatencyUs = paired.refLatencyUs;
        record.ratioVsRef = paired.ratio;
        const effectiveNoiseFloor = Math.max(
          budget.noiseFloorPct,
          paired.spreadPct,
        );
        const improvedPct = (paired.ratio - 1) * 100;
        const promoted = improvedPct > effectiveNoiseFloor;
        record.promotionEvidence = {
          genId,
          candidateRef: result.bestCandidateRef,
          sealedSoSha256: sealedRef?.soSha256 ?? previousSealed.soSha256,
          refLatencyUs: paired.refLatencyUs,
          candidateLatencyUs: paired.candidateLatencyUs,
          ratio: paired.ratio,
          spreadPct: paired.spreadPct,
          noiseFloorPct: effectiveNoiseFloor,
          promoted,
          reason: promoted
            ? `ratio ${paired.ratio.toFixed(4)} exceeds noise floor ${effectiveNoiseFloor.toFixed(2)}%`
            : `ratio ${paired.ratio.toFixed(4)} within noise floor ${effectiveNoiseFloor.toFixed(2)}%`,
          confirmedAt: now().toISOString(),
        };
        if (!promoted) {
          record.status = 'rejected';
          state.status = 'stopped';
          state.stopReason = 'within_noise_floor';
          await persistCampaign(deps, state);
          await emit({
            kind: 'campaign.stopped',
            campaignId,
            reason: 'within_noise_floor',
          });
          break;
        }
        record.status = 'promoted';
        state.bestGenerationId = genId;
        bestGeneration = record;
        bestOutcome = result.outcome;
        previousSealed = sealedRef ?? previousSealed;
        previousInspection = inspection ?? previousInspection;
        await persistCampaign(deps, state);
        await emit({
          kind: 'campaign.generation_promoted',
          campaignId,
          genId,
          ratio: paired.ratio,
          noiseFloorPct: effectiveNoiseFloor,
        });
      }

      if (genIndex === budget.maxGenerations - 1) {
        state.status = 'completed';
        state.stopReason = state.stopReason ?? 'max_generations_reached';
      }
      await persistCampaign(deps, state);
    }

    if (state.status === 'running') {
      state.status =
        bestOutcome !== undefined && state.stopReason === undefined
          ? 'completed'
          : 'stopped';
    }
    state.activeGenId = undefined;
    await persistCampaign(deps, state);
    return {
      state,
      ...(bestOutcome ? { bestOutcome } : {}),
      ...(bestGeneration ? { bestGeneration } : {}),
      ...(monitorStatus ? { monitorStatus } : {}),
      ...(stopOutcome ? { stopOutcome } : {}),
    };
  }
}

export async function runForgeCampaign(
  deps: CampaignRunnerDeps,
): Promise<CampaignRunResult> {
  return new CampaignOrchestrator(deps).run();
}
