import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DefaultAgentHarnessRegistry,
  HarnessSessionRegistry,
} from '@multiops/agent-harness';
import {
  NpuDeviceLeaseManager,
  computeSourceSetSha256,
  type AscendToolchainPort,
} from '@multiops/ascend-toolchain';
import {
  BudgetLimitSchema,
  DeliveryModeSchema,
  TaskMetaSchema,
  TensorSpecSchema,
  type BudgetLimit,
  type PrimaryBottleneck,
  type RoleHarnessBinding,
  type RuntimeProfile,
  type TaskCheckpoint,
  type TaskLifecycleState,
  type TaskMeta,
  type TimingEvidence,
} from '@multiops/contracts';
import { createEmbeddingProviderFromEnv, LocalHybridRagEngine } from '@multiops/rag-engine';
import { Stage1ConfirmOverridesSchema } from '@multiops/stage1-design';
import type { AgentHarnessRegistry } from '@multiops/stage2-spi';
import { createDefaultStage2Registry, resolveStage2Config } from '@multiops/stage2-strategies';
import { DurableWorkflowEngine, reconcileEvalUsage } from '@multiops/workflow-engine';
import {
  TaskWorkspaceManager,
  writeFileAtomic,
  writeJsonAtomic,
} from '@multiops/workspace-manager';
import { z } from 'zod';
import {
  buildEnvironmentFingerprint,
  createToolchainPortFromConfig,
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_ROLE_BINDINGS,
  getDefaultDaemonConfig,
  type CannOptions,
  type SshCannOptions,
  type ToolchainMode,
} from './config.js';
import { createDemoHarnessRegistry } from './demo-harness.js';

export const BenchmarkTaskSpecSchema = z.object({
  taskId: z.string().min(1).optional(),
  operatorName: z.string().min(1),
  requirementPrompt: z.string().min(1).optional(),
  initialInputs: z.array(TensorSpecSchema).optional(),
  deliveryMode: DeliveryModeSchema.optional(),
  budgetLimit: BudgetLimitSchema.optional(),
  stagnationWindowW: z.number().int().positive().optional(),
  strategyOptions: z.record(z.unknown()).optional(),
  stage1Overrides: Stage1ConfirmOverridesSchema.optional(),
});

export type BenchmarkTaskSpec = z.infer<typeof BenchmarkTaskSpecSchema>;

export const BenchmarkSuiteObjectSchema = z.object({
  suiteName: z.string().min(1).default('MultiOps-Benchmark-Suite'),
  description: z.string().optional(),
  tasks: z.array(BenchmarkTaskSpecSchema).min(1),
});

export type BenchmarkSuite = z.infer<typeof BenchmarkSuiteObjectSchema>;

export const BenchmarkSuiteFileSchema = z.union([
  BenchmarkSuiteObjectSchema,
  z.array(BenchmarkTaskSpecSchema).min(1),
]);

export interface RunBenchmarkSuiteOptions {
  suitePath?: string;
  suite?: BenchmarkSuite | readonly BenchmarkTaskSpec[];
  outPath?: string;
  markdownOutPath?: string;
  homeDir?: string;
  strategyId?: string;
  enableOuterLoop?: boolean;
  enableRag?: boolean;
  budgetLimit?: BudgetLimit;
  stagnationWindowW?: number;
  concurrency?: number;
  toolchainMode?: ToolchainMode;
  cannOptions?: CannOptions;
  sshCannOptions?: SshCannOptions;
  npuDeviceIds?: number[];
  demoMode?: boolean;
  roleBindings?: readonly RoleHarnessBinding[];
  customProfiles?: readonly RuntimeProfile[];
  harnessRegistry?: AgentHarnessRegistry;
  strategyOptions?: Record<string, unknown>;
  runId?: string;
}

export interface BenchmarkTaskResult {
  taskId: string;
  operatorName: string;
  finalState: TaskLifecycleState | 'ERROR';
  requestedConfig?: Record<string, unknown>;
  effectiveConfig?: Record<string, unknown>;
  durationMs?: number;
  rungDurationsMs?: {
    r0BuildMs?: number;
    r1SmokeMs?: number;
    r2FullMs?: number;
    r3ProfileMs?: number;
  };
  rungStats?: {
    rung0Attempted: number;
    rung0Passed: number;
    rung1Passed: number;
    rung2Passed: number;
    rung3Passed: number;
    earlyPrunedCount: number;
  };
  manifestSha256?: string;
  sourceSha256?: string;
  artifactSha256?: string;
  timing?: TimingEvidence;
  device?: string;
  deliveredCorrectly: boolean;
  accuracyPassed: boolean;
  sanitizerZeroError: boolean;
  wallClockMs: number;
  evalsUsed: number;
  branchesCreated: number;
  reworkAttempt: number;
  medianLatencyUs?: number;
  speedupVsBase?: number;
  gainVsFirst?: number;
  etaHw?: number;
  primaryBottleneck?: PrimaryBottleneck;
  errorMessage?: string;
}

export interface BenchmarkAggregateMetrics {
  totalTasks: number;
  deliveredCount: number;
  deliveryRate: number;
  medianLatencyUs?: number;
  medianWallClockMs: number;
  meanSpeedup?: number;
  medianSpeedup?: number;
  meanGainOpt?: number;
  medianGainOpt?: number;
  meanEtaHw?: number;
  medianEtaHw?: number;
  totalEvalsUsed: number;
}

export interface BenchmarkReport {
  schemaVersion: '1.0';
  runId: string;
  suiteName: string;
  generatedAt: string;
  config: {
    strategyId: string;
    enableOuterLoop: boolean | 'per-task';
    enableRag: boolean | 'per-task';
    demoMode: boolean;
    toolchainMode: ToolchainMode;
    stagnationWindowW: number | 'per-task';
    budgetLimit: BudgetLimit;
    concurrency: number;
  };
  aggregate: BenchmarkAggregateMetrics;
  results: BenchmarkTaskResult[];
  jsonReportPath?: string;
  markdownReportPath?: string;
}

function computeMedian(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function computeMean(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sum = values.reduce((acc, v) => acc + v, 0);
  return sum / values.length;
}

function formatNum(value: number | undefined, decimals = 3): string {
  if (value === undefined || !Number.isFinite(value)) {
    return 'n/a';
  }
  return value.toFixed(decimals);
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return cleaned.length > 0 ? cleaned.slice(0, 24) : 'op';
}

function normalizeSuite(raw: BenchmarkSuite | readonly BenchmarkTaskSpec[]): BenchmarkSuite {
  const parsed = BenchmarkSuiteFileSchema.parse(raw);
  if (Array.isArray(parsed)) {
    return {
      suiteName: 'NPUKernelBench-Custom',
      tasks: parsed,
    };
  }
  return parsed as BenchmarkSuite;
}

/**
 * Render a `BenchmarkReport` into a structured Table-4.4 style Markdown summary.
 */
export function formatBenchmarkMarkdownReport(report: BenchmarkReport): string {
  const { aggregate, config } = report;
  const pct = (aggregate.deliveryRate * 100).toFixed(1);

  const lines: string[] = [
    `# MultiOps Benchmark Report — ${report.suiteName}`,
    '',
    `- **Run ID**: \`${report.runId}\``,
    `- **Generated At**: ${report.generatedAt}`,
    `- **Strategy**: \`${config.strategyId}\``,
    `- **Ablation Flags**: \`enableOuterLoop=${config.enableOuterLoop}\`, \`enableRag=${config.enableRag}\`, \`stagnationWindowW=${config.stagnationWindowW}\``,
    `- **Runtime**: \`toolchainMode=${config.toolchainMode}\`, \`demoMode=${config.demoMode}\`, \`concurrency=${config.concurrency}\``,
    `- **Budget Limit**: \`maxEvals=${config.budgetLimit.maxEvals}\`, \`maxBranchesK=${config.budgetLimit.maxBranchesK}\`, \`maxWallClockMs=${config.budgetLimit.maxWallClockMs}\``,
    '',
    '## Summary Metrics (Table 4.4)',
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| Correct Delivery Rate | ${aggregate.deliveredCount}/${aggregate.totalTasks} (${pct}%) |`,
    `| Median Kernel Latency (us) | ${formatNum(aggregate.medianLatencyUs, 3)} |`,
    `| Median Task Wall-Clock (ms) | ${formatNum(aggregate.medianWallClockMs, 1)} |`,
    `| Mean / Median Speedup | ${formatNum(aggregate.meanSpeedup, 3)}x / ${formatNum(aggregate.medianSpeedup, 3)}x |`,
    `| Mean / Median Gain_opt | ${formatNum(aggregate.meanGainOpt, 3)}x / ${formatNum(aggregate.medianGainOpt, 3)}x |`,
    `| Mean / Median Roofline η_hw | ${formatNum(aggregate.meanEtaHw, 4)} / ${formatNum(aggregate.medianEtaHw, 4)} |`,
    `| Total Evals Consumed | ${aggregate.totalEvalsUsed} |`,
    '',
    '## Per-Operator Results',
    '',
    '| Task ID | Operator | Final State | Delivered | Latency (us) | Speedup | Gain_opt | η_hw | Bottleneck | Evals | Branches |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const r of report.results) {
    lines.push(
      `| ${r.taskId} | ${r.operatorName} | ${r.finalState} | ${r.deliveredCorrectly ? 'PASS' : 'FAIL'} | ${formatNum(r.medianLatencyUs, 3)} | ${formatNum(r.speedupVsBase, 3)} | ${formatNum(r.gainVsFirst, 3)} | ${formatNum(r.etaHw, 4)} | ${r.primaryBottleneck ?? 'n/a'} | ${r.evalsUsed} | ${r.branchesCreated} |`,
    );
  }

  lines.push(
    '',
    '## Per-Task Evidence',
    '',
    '| Task ID | Requested | Effective | Duration (ms) | R0/R1/R2/R3 | Rung ms (R0/R1/R2/R3) | manifest SHA | source SHA | artifact SHA | timing | device |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  );
  for (const r of report.results) {
    const rungs =
      r.rungStats !== undefined
        ? `${r.rungStats.rung0Passed}/${r.rungStats.rung1Passed}/${r.rungStats.rung2Passed}/${r.rungStats.rung3Passed}`
        : 'n/a';
    lines.push(
      `| ${r.taskId} | ${r.requestedConfig ? JSON.stringify(r.requestedConfig) : 'n/a'} | ${r.effectiveConfig ? JSON.stringify(r.effectiveConfig) : 'n/a'} | ${formatNum(r.durationMs, 0)} | ${rungs} | ${[r.rungDurationsMs?.r0BuildMs, r.rungDurationsMs?.r1SmokeMs, r.rungDurationsMs?.r2FullMs, r.rungDurationsMs?.r3ProfileMs].map((v) => formatNum(v, 0)).join('/')} | ${r.manifestSha256 ?? 'n/a'} | ${r.sourceSha256 ?? 'n/a'} | ${r.artifactSha256 ?? 'n/a'} | ${r.timing ? `${r.timing.method}@${r.timing.protocolVersion}` : 'n/a'} | ${r.device ?? 'n/a'} |`,
    );
  }

  lines.push('');
  return lines.join('\n');
}

function resolveMarkdownPath(jsonOutPath: string, explicitMdPath?: string): string {
  if (explicitMdPath) {
    return path.resolve(explicitMdPath);
  }
  if (jsonOutPath.toLowerCase().endsWith('.json')) {
    return `${jsonOutPath.slice(0, -5)}.md`;
  }
  return `${jsonOutPath}.md`;
}

interface RungDurations {
  r0BuildMs?: number;
  r1SmokeMs?: number;
  r2FullMs?: number;
  r3ProfileMs?: number;
}

function taskIdFromWorkDir(workDir: string): string | undefined {
  const normalized = workDir.replaceAll(String.fromCharCode(92), '/');
  const match = /\/tasks\/([^/]+)(?:\/|$)/.exec(normalized);
  return match?.[1];
}

/** Transparent toolchain wrapper that records independent per-rung physical durations. */
function instrumentRungDurations(
  port: AscendToolchainPort,
  sink: Map<string, RungDurations>,
): AscendToolchainPort {
  const record = (workDir: string, key: keyof RungDurations, durationMs: number): void => {
    const taskId = taskIdFromWorkDir(workDir);
    if (taskId === undefined) return;
    const current = sink.get(taskId) ?? {};
    current[key] = (current[key] ?? 0) + Math.max(0, durationMs);
    sink.set(taskId, current);
  };
  return new Proxy(port, {
    get(target, prop, receiver) {
      if (prop === 'build') {
        return async (req: Parameters<AscendToolchainPort['build']>[0]) => {
          const res = await target.build(req);
          record(req.workDir, 'r0BuildMs', res.durationMs);
          return res;
        };
      }
      if (prop === 'verifyAccuracyAndMemory') {
        return async (req: Parameters<AscendToolchainPort['verifyAccuracyAndMemory']>[0]) => {
          const res = await target.verifyAccuracyAndMemory(req);
          record(req.workDir, req.smokeOnly === true ? 'r1SmokeMs' : 'r2FullMs', res.durationMs);
          return res;
        };
      }
      if (prop === 'benchmarkAndProfile') {
        return async (req: Parameters<AscendToolchainPort['benchmarkAndProfile']>[0]) => {
          const res = await target.benchmarkAndProfile(req);
          record(req.workDir, 'r3ProfileMs', res.durationMs);
          return res;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Execute a batch operator benchmark suite across Stage 1 -> Stage 2 -> Stage 3,
 * aggregate Table 4.4 metrics (delivery rate, median latency, Speedup, Gain_opt, eta_hw),
 * and optionally persist JSON + Markdown reports.
 */
export async function runBenchmarkSuite(
  opts: RunBenchmarkSuiteOptions,
): Promise<BenchmarkReport> {
  let suite: BenchmarkSuite;
  if (opts.suite) {
    suite = normalizeSuite(opts.suite);
  } else if (opts.suitePath) {
    const rawText = await fs.readFile(path.resolve(opts.suitePath), 'utf8');
    suite = normalizeSuite(JSON.parse(rawText) as BenchmarkSuite | BenchmarkTaskSpec[]);
  } else {
    throw new Error('runBenchmarkSuite requires either `suitePath` or `suite`');
  }

  const runId = opts.runId ?? `bench-${crypto.randomUUID().slice(0, 8)}`;
  const homeDir = opts.homeDir
    ? path.resolve(opts.homeDir)
    : path.join(os.tmpdir(), 'multiops-benchmarks', runId);

  const strategyId = opts.strategyId ?? 'leader-subagent-dual-loop';
  // Keep omitted global flags undefined so per-task strategyOptions can supply them.
  const globalEnableOuterLoop = opts.enableOuterLoop;
  const globalEnableRag = opts.enableRag;
  const globalStagnationWindowW = opts.stagnationWindowW;
  const budgetLimit = opts.budgetLimit ?? { ...DEFAULT_BUDGET_LIMIT };
  const concurrency = Math.max(1, opts.concurrency ?? 1);
  const toolchainMode = opts.toolchainMode ?? 'mock';
  const demoMode = opts.demoMode ?? false;
  const npuDeviceIds = opts.npuDeviceIds ?? [0];
  const roleBindings = opts.roleBindings ?? DEFAULT_ROLE_BINDINGS;
  const customProfiles = opts.customProfiles;

  const daemonConfig = getDefaultDaemonConfig({
    homeDir,
    toolchainMode,
    cannOptions: opts.cannOptions,
    sshCannOptions: opts.sshCannOptions,
    npuDeviceIds,
    demoMode,
    defaultBudgetLimit: budgetLimit,
    defaultRoleBindings: [...roleBindings],
  });

  const strategyRegistry = createDefaultStage2Registry();
  const stage2InputFor = (spec: BenchmarkTaskSpec) => {
    const taskBudget = spec.budgetLimit ?? budgetLimit;
    const stagnationWindowW = globalStagnationWindowW ?? spec.stagnationWindowW;
    return {
      strategyOptions: {
        ...(opts.strategyOptions ?? {}),
        ...(spec.strategyOptions ?? {}),
      },
      ...(globalEnableRag !== undefined ? { enableRag: globalEnableRag } : {}),
      ...(globalEnableOuterLoop !== undefined
        ? { enableOuterLoop: globalEnableOuterLoop }
        : {}),
      ...(stagnationWindowW !== undefined ? { stagnationWindowW } : {}),
      maxBranchesK: taskBudget.maxBranchesK,
    };
  };
  const stage2Preflight = suite.tasks.map((spec) => {
    try {
      // Use the same strict resolution as per-task execution. Invalid tasks are excluded
      // from shared-service initialization and are reported later as ERROR rows.
      return resolveStage2Config(strategyRegistry, strategyId, stage2InputFor(spec), 'strict');
    } catch {
      return undefined;
    }
  });
  const executableStage2 = stage2Preflight.filter(
    (resolved): resolved is NonNullable<typeof resolved> => resolved !== undefined,
  );
  const preflightValue = (key: string): unknown => {
    const values = executableStage2.map((resolved) => {
      const effective = resolved.effective as Record<string, unknown>;
      const requested = resolved.requested as Record<string, unknown>;
      return effective[key] ?? requested[key];
    });
    if (values.length === 0 || values.some((value) => value === undefined)) {
      return 'per-task';
    }
    return values.every((value) => value === values[0]) ? values[0] : 'per-task';
  };
  const aggregateConfigValue = (key: string, explicit: unknown): unknown =>
    explicit !== undefined ? explicit : preflightValue(key);
  const ragEngineEnabled =
    globalEnableRag !== undefined
      ? globalEnableRag
      : executableStage2.some((resolved) => {
          const effective = resolved.effective as Record<string, unknown>;
          const requested = resolved.requested as Record<string, unknown>;
          return (effective['enableRag'] ?? requested['enableRag']) !== false;
        });

  const workspaceManager = new TaskWorkspaceManager(homeDir);
  const ragEngine = new LocalHybridRagEngine({
    storeDir: path.join(homeDir, 'rag_store'),
    enabled: ragEngineEnabled,
    // A disabled ablation must not construct a remote embedding provider or seed a store.
    ...(ragEngineEnabled ? { embeddingProvider: createEmbeddingProviderFromEnv() } : {}),
  });
  if (ragEngineEnabled) {
    await ragEngine.initialize({ seedDefaultSpecs: true });
  }

  const rungDurations = new Map<string, RungDurations>();
  const toolchainPort: AscendToolchainPort = instrumentRungDurations(
    createToolchainPortFromConfig(daemonConfig),
    rungDurations,
  );

  const leaseManager = new NpuDeviceLeaseManager({ deviceIds: npuDeviceIds });
  const sessionRegistry = new HarnessSessionRegistry();

  const harnessRegistry: AgentHarnessRegistry =
    opts.harnessRegistry ??
    (demoMode
      ? createDemoHarnessRegistry({
          stepDelayMs: 0,
          simulateStage3Rework: false,
          sessionRegistry,
          roleBindings,
          ...(customProfiles !== undefined ? { customProfiles } : {}),
        })
      : new DefaultAgentHarnessRegistry(roleBindings, {
          ...(customProfiles !== undefined ? { customProfiles } : {}),
        }));

  const environment = buildEnvironmentFingerprint(daemonConfig);
  const engine = new DurableWorkflowEngine({
    workspaceManager,
    ragEngine,
    toolchainPort,
    leaseManager,
    strategyRegistry,
    harnessRegistry,
    environmentDefaults: environment,
    armWallClockTimer: true,
  });

  const results: BenchmarkTaskResult[] = new Array(suite.tasks.length);
  let nextIndex = 0;

  const runSingleTask = async (spec: BenchmarkTaskSpec, idx: number): Promise<BenchmarkTaskResult> => {
    const taskId = spec.taskId
      ? `${runId}-${spec.taskId}`
      : `${runId}-${idx + 1}-${sanitizeSlug(spec.operatorName)}`;
    const startedMs = Date.now();

    const taskBudget = spec.budgetLimit ?? budgetLimit;
    let resolvedStage2: ReturnType<typeof resolveStage2Config> | undefined;
    try {
      // Per-task resolution and TaskMeta construction are inside this task's error
      // boundary: an invalid task becomes an ERROR row while later tasks still run.
      resolvedStage2 = resolveStage2Config(
        strategyRegistry,
        strategyId,
        stage2InputFor(spec),
        'strict',
      );
      const resolvedEffective = resolvedStage2.effective as Record<string, unknown>;
      const resolvedMaterialized = {
        ...resolvedStage2.requested,
        ...resolvedEffective,
      };
      const effectiveFlag = (key: string, fallback: boolean): boolean =>
        typeof resolvedMaterialized[key] === 'boolean'
          ? (resolvedMaterialized[key] as boolean)
          : fallback;
      const effectiveNumber = (key: string, fallback: number): number =>
        typeof resolvedMaterialized[key] === 'number'
          ? (resolvedMaterialized[key] as number)
          : fallback;
      const taskMeta: TaskMeta = TaskMetaSchema.parse({
        schemaVersion: '1.0',
        taskId,
        operatorName: spec.operatorName,
        requirementPrompt:
          spec.requirementPrompt ??
          `Implement and optimize ${spec.operatorName} operator on Ascend NPU with double-golden verification.`,
        ...(spec.initialInputs ? { initialInputs: spec.initialInputs } : {}),
        config: {
          stage2StrategyId: strategyId,
          roleBindings: [...roleBindings],
          budgetLimit: taskBudget,
          deliveryMode: spec.deliveryMode ?? { kind: 'budget_optimal' },
          enableRag: effectiveFlag('enableRag', globalEnableRag ?? true),
          enableOuterLoop: effectiveFlag('enableOuterLoop', globalEnableOuterLoop ?? true),
          stagnationWindowW: effectiveNumber(
            'stagnationWindowW',
            globalStagnationWindowW ?? spec.stagnationWindowW ?? 2,
          ),
          strategyOptions: resolvedEffective,
        },
        environment,
        createdAt: new Date().toISOString(),
      });

      await engine.createTask(taskMeta);
      await engine.runStage1(taskId);
      await engine.confirmAndFreezeSpec(taskId, spec.stage1Overrides);
      const snap = await engine.runFromCurrentState(taskId);
      const wallClockMs = Math.max(1, Date.now() - startedMs);

      const bestMetrics = snap.checkpoint.bestCandidate?.metrics;
      const deliveredCorrectly =
        snap.state === 'S7_DELIVERED' &&
        Boolean(bestMetrics?.accuracyPassed) &&
        Boolean(bestMetrics?.sanitizerZeroError);

      const layout = workspaceManager.getLayout(taskId);
      let reportEvidence:
        | {
            verificationEvidence?: {
              accuracy?: { sourceSha256?: string; artifactSha256?: string };
            };
            timing?: TimingEvidence;
          }
        | undefined;
      try {
        reportEvidence = JSON.parse(
          await fs.readFile(
            path.join(layout.deliveryDir, 'verification_report.json'),
            'utf8',
          ),
        ) as typeof reportEvidence;
      } catch {
        reportEvidence = undefined;
      }
      const strategyState = await workspaceManager
        .loadStage2State<{ publicSnapshot?: { rungStats?: NonNullable<BenchmarkTaskResult['rungStats']> } }>(taskId)
        .catch(() => undefined);
      const sourceSha256 = await computeSourceSetSha256(
        path.join(layout.deliveryDir, 'source'),
      ).catch(() => undefined);
      return {
        taskId,
        operatorName: spec.operatorName,
        finalState: snap.state,
        requestedConfig: resolvedStage2.requested,
        effectiveConfig: resolvedStage2.effective as Record<string, unknown>,
        durationMs: wallClockMs,
        ...(rungDurations.has(taskId) ? { rungDurationsMs: rungDurations.get(taskId) } : {}),
        ...(strategyState?.publicSnapshot?.rungStats !== undefined
          ? { rungStats: strategyState.publicSnapshot.rungStats }
          : {}),
        ...(snap.checkpoint.frozenManifestSha256 !== undefined
          ? { manifestSha256: snap.checkpoint.frozenManifestSha256 }
          : {}),
        ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
        ...(reportEvidence?.verificationEvidence?.accuracy?.artifactSha256 !== undefined
          ? { artifactSha256: reportEvidence.verificationEvidence.accuracy.artifactSha256 }
          : {}),
        ...(reportEvidence?.timing !== undefined ? { timing: reportEvidence.timing } : {}),
        device: environment.npuDeviceName,
        deliveredCorrectly,
        accuracyPassed: Boolean(bestMetrics?.accuracyPassed),
        sanitizerZeroError: Boolean(bestMetrics?.sanitizerZeroError),
        wallClockMs,
        evalsUsed: snap.checkpoint.budgetUsage.evalsUsed,
        branchesCreated: snap.checkpoint.budgetUsage.branchesCreated,
        reworkAttempt: snap.checkpoint.reworkAttempt,
        ...(bestMetrics?.medianLatencyUs !== undefined
          ? { medianLatencyUs: bestMetrics.medianLatencyUs }
          : {}),
        ...(bestMetrics?.speedupVsBase !== undefined
          ? { speedupVsBase: bestMetrics.speedupVsBase }
          : {}),
        ...(bestMetrics?.gainVsFirst !== undefined
          ? { gainVsFirst: bestMetrics.gainVsFirst }
          : {}),
        ...(bestMetrics?.etaHw !== undefined ? { etaHw: bestMetrics.etaHw } : {}),
        ...(bestMetrics?.profiling?.primaryBottleneck !== undefined
          ? { primaryBottleneck: bestMetrics.profiling.primaryBottleneck }
          : {}),
      };
    } catch (err) {
      let checkpoint: TaskCheckpoint | undefined;
      try {
        checkpoint = await workspaceManager.loadCheckpoint(taskId);
      } catch {
        checkpoint = undefined;
      }
      const outbox = await workspaceManager.readOutbox(taskId).catch(() => []);
      const reconciledUsage =
        checkpoint !== undefined ? reconcileEvalUsage(checkpoint, outbox) : undefined;
      const bestMetrics = checkpoint?.bestCandidate?.metrics;
      return {
        taskId,
        operatorName: spec.operatorName,
        finalState: 'ERROR',
        requestedConfig:
          resolvedStage2?.requested ?? { ...(spec.strategyOptions ?? {}) },
        effectiveConfig: (resolvedStage2?.effective ?? {}) as Record<string, unknown>,
        durationMs: Math.max(1, Date.now() - startedMs),
        ...(rungDurations.has(taskId) ? { rungDurationsMs: rungDurations.get(taskId) } : {}),
        deliveredCorrectly: false,
        accuracyPassed: Boolean(bestMetrics?.accuracyPassed),
        sanitizerZeroError: Boolean(bestMetrics?.sanitizerZeroError),
        wallClockMs: Math.max(1, Date.now() - startedMs),
        // The outbox may contain started eval executions not yet reflected in an older
        // checkpoint; reconcile by unique operationId so recovery is accurate/idempotent.
        evalsUsed: reconciledUsage?.evalsUsed ?? 0,
        branchesCreated: checkpoint?.budgetUsage.branchesCreated ?? 0,
        reworkAttempt: checkpoint?.reworkAttempt ?? 0,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const workerCount = Math.min(concurrency, suite.tasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= suite.tasks.length) {
          return;
        }
        results[idx] = await runSingleTask(suite.tasks[idx]!, idx);
      }
    }),
  );

  const deliveredCount = results.filter((r) => r.deliveredCorrectly).length;
  const latencies = results
    .map((r) => r.medianLatencyUs)
    .filter((v): v is number => v !== undefined && Number.isFinite(v));
  const speedups = results
    .map((r) => r.speedupVsBase)
    .filter((v): v is number => v !== undefined && Number.isFinite(v));
  const gains = results
    .map((r) => r.gainVsFirst)
    .filter((v): v is number => v !== undefined && Number.isFinite(v));
  const etas = results
    .map((r) => r.etaHw)
    .filter((v): v is number => v !== undefined && Number.isFinite(v));
  const wallClocks = results.map((r) => r.wallClockMs);

  const aggregate: BenchmarkAggregateMetrics = {
    totalTasks: results.length,
    deliveredCount,
    deliveryRate: results.length > 0 ? deliveredCount / results.length : 0,
    ...(latencies.length > 0 ? { medianLatencyUs: computeMedian(latencies) } : {}),
    medianWallClockMs: computeMedian(wallClocks) ?? 0,
    ...(speedups.length > 0
      ? {
          meanSpeedup: computeMean(speedups),
          medianSpeedup: computeMedian(speedups),
        }
      : {}),
    ...(gains.length > 0
      ? {
          meanGainOpt: computeMean(gains),
          medianGainOpt: computeMedian(gains),
        }
      : {}),
    ...(etas.length > 0
      ? {
          meanEtaHw: computeMean(etas),
          medianEtaHw: computeMedian(etas),
        }
      : {}),
    totalEvalsUsed: results.reduce((sum, r) => sum + r.evalsUsed, 0),
  };

  const report: BenchmarkReport = {
    schemaVersion: '1.0',
    runId,
    suiteName: suite.suiteName,
    generatedAt: new Date().toISOString(),
    config: {
      strategyId,
      enableOuterLoop: aggregateConfigValue(
        'enableOuterLoop',
        globalEnableOuterLoop,
      ) as boolean | 'per-task',
      enableRag: aggregateConfigValue('enableRag', globalEnableRag) as
        | boolean
        | 'per-task',
      demoMode,
      toolchainMode,
      stagnationWindowW: aggregateConfigValue(
        'stagnationWindowW',
        globalStagnationWindowW,
      ) as number | 'per-task',
      budgetLimit,
      concurrency,
    },
    aggregate,
    results,
  };

  if (opts.outPath) {
    const jsonOutPath = path.resolve(opts.outPath);
    const mdOutPath = resolveMarkdownPath(jsonOutPath, opts.markdownOutPath);
    report.jsonReportPath = jsonOutPath;
    report.markdownReportPath = mdOutPath;

    await fs.mkdir(path.dirname(jsonOutPath), { recursive: true });
    await writeJsonAtomic(jsonOutPath, report);

    await fs.mkdir(path.dirname(mdOutPath), { recursive: true });
    await writeFileAtomic(mdOutPath, formatBenchmarkMarkdownReport(report));
  } else if (opts.markdownOutPath) {
    const mdOutPath = path.resolve(opts.markdownOutPath);
    report.markdownReportPath = mdOutPath;
    await fs.mkdir(path.dirname(mdOutPath), { recursive: true });
    await writeFileAtomic(mdOutPath, formatBenchmarkMarkdownReport(report));
  }

  return report;
}
