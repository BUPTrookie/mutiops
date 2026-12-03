import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DefaultAgentHarnessRegistry,
  getBuiltinPreset,
  HarnessSessionRegistry,
  resolveRuntimeProfile,
  ScriptedHarnessInstance,
  type ManagedSessionRecord,
  type ScriptedTurn,
} from '@multiops/agent-harness';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  DeliveryModeSchema,
  type AgentRole,
  type DeliveryMode,
  type RoleHarnessBinding,
  type RuntimeProfile,
  type StandardAgentEvent,
  type TaskMeta,
} from '@multiops/contracts';
import type { Stage1DesignDraft } from '@multiops/stage1-design';
import type {
  AgentExecutionResult,
  AgentHarnessHealthCheckResult,
  AgentHarnessInstance,
  AgentHarnessRegistry,
  AgentSessionHandle,
  AgentTaskEnvelope,
} from '@multiops/stage2-spi';
import { DEFAULT_ROLE_BINDINGS } from './config.js';

export type SessionNotificationAction =
  | 'registered'
  | 'pinned'
  | 'updated'
  | 'handed_off'
  | 'reclaimed'
  | 'closed';

export type SessionChangeListener = (
  action: SessionNotificationAction,
  record: ManagedSessionRecord,
) => void;

export interface ActiveSessionStartInfo {
  dispatchId: string;
  taskId?: string;
  role: string;
  harness: AgentHarnessInstance;
  handle: AgentSessionHandle<unknown>;
  envelope: AgentTaskEnvelope;
}

export interface SessionTrackingWrapperOptions {
  sessionRegistry: HarnessSessionRegistry;
  onSessionChange?: SessionChangeListener;
  onSessionStarted?: (info: ActiveSessionStartInfo) => void | Promise<void>;
  onAgentEvent?: (info: {
    dispatchId: string;
    taskId?: string;
    role: string;
    event: StandardAgentEvent;
  }) => void | Promise<void>;
  onSessionEnded?: (dispatchId: string, handle: AgentSessionHandle<unknown>) => void;
}

function inferTaskIdFromEnvelope(envelope: AgentTaskEnvelope): string {
  const briefMatch = /Task ID:\s*([a-zA-Z0-9._-]+)/.exec(envelope.staticBriefMarkdown);
  if (briefMatch?.[1]) {
    return briefMatch[1];
  }
  const promptMatch = /\*\*taskId\*\*:\s*`([^`]+)`/.exec(envelope.perTurnPrompt);
  if (promptMatch?.[1]) {
    return promptMatch[1];
  }
  const normalized = envelope.workingDirectory.replaceAll('\\', '/');
  const tasksMatch = /\/tasks\/([^/]+)(?:\/|$)/.exec(normalized);
  if (tasksMatch?.[1]) {
    return tasksMatch[1];
  }
  return 'default-task';
}

function inferBranchIdFromEnvelope(envelope: AgentTaskEnvelope): string | undefined {
  const normalized = envelope.workingDirectory.replaceAll('\\', '/');
  const branchMatch = /\/stage2\/branches\/([^/]+)(?:\/|$)/.exec(normalized);
  if (branchMatch?.[1]) {
    return branchMatch[1];
  }
  const promptBranch = /- Branch:\s*([a-zA-Z0-9._-]+)/.exec(envelope.perTurnPrompt);
  return promptBranch?.[1];
}

function inferOperatorNameFromEnvelope(envelope: AgentTaskEnvelope): string {
  const promptMatch = /\*\*operatorName\*\*:\s*`([^`]+)`/.exec(envelope.perTurnPrompt);
  if (promptMatch?.[1]) {
    return promptMatch[1];
  }
  const staticOperator = /- Operator:\s*([^\s(]+)/.exec(envelope.staticBriefMarkdown);
  if (staticOperator?.[1]) {
    return staticOperator[1];
  }
  const stage1Match = /for task `[^`]+` \(`([^`]+)`\)/.exec(envelope.staticBriefMarkdown);
  if (stage1Match?.[1]) {
    return stage1Match[1];
  }
  const revisionMatch = /for `([^`]+)` \(`[^`]+`\)/.exec(envelope.perTurnPrompt);
  if (revisionMatch?.[1]) {
    return revisionMatch[1];
  }
  return 'RmsNorm';
}

function inferDeliveryModeFromEnvelope(envelope: AgentTaskEnvelope): DeliveryMode {
  const match = /\*\*deliveryMode\*\*:\s*`([^`]+)`/.exec(envelope.perTurnPrompt);
  if (match?.[1]) {
    try {
      const parsed = DeliveryModeSchema.safeParse(JSON.parse(match[1]));
      if (parsed.success) {
        return parsed.data;
      }
    } catch {
      // Ignore malformed deliveryMode hint and fall back to budget_optimal.
    }
  }
  return { kind: 'budget_optimal' };
}

function toSnakeCase(name: string): string {
  const sanitized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return sanitized.length > 0 ? sanitized : 'custom_op';
}

function inferOperatorCategory(operatorName: string): {
  category: string;
  dominantUnit: 'cube' | 'vector';
  mathSpec: string;
} {
  const lower = operatorName.toLowerCase();
  if (lower.includes('matmul') || lower.includes('gemm') || lower.includes('conv')) {
    return {
      category: 'matmul',
      dominantUnit: 'cube',
      mathSpec: `C = ${operatorName}(A, B) computed via Cube unit FP16 accumulation into FP32 with non-divisible M/N/K tail tiling.`,
    };
  }
  if (lower.includes('softmax')) {
    return {
      category: 'reduction',
      dominantUnit: 'vector',
      mathSpec: `y = exp(x - max(x, axis=-1)) / sum(exp(x - max(x, axis=-1)), axis=-1) with FP32 numerical stabilization and tail-block alignment.`,
    };
  }
  if (lower.includes('attention') || lower.includes('flash')) {
    return {
      category: 'attention',
      dominantUnit: 'cube',
      mathSpec: `O = softmax((Q @ K^T) / sqrt(d)) @ V using tiled online softmax and Cube/Vector UB ping-pong overlap.`,
    };
  }
  if (lower.includes('layernorm')) {
    return {
      category: 'normalization',
      dominantUnit: 'vector',
      mathSpec: `y = ((x - mean(x, axis=-1)) / sqrt(var(x, axis=-1) + eps)) * gamma + beta with FP32 reduction and 32B tail padding.`,
    };
  }
  if (lower.includes('gelu') || lower.includes('silu') || lower.includes('relu')) {
    return {
      category: 'activation',
      dominantUnit: 'vector',
      mathSpec: `y = ${operatorName}(x) computed element-wise on Ascend Vector pipes with 32B aligned UB slices and tail masking.`,
    };
  }
  return {
    category: 'normalization',
    dominantUnit: 'vector',
    mathSpec: `y = ${operatorName}(x, weight) = x * rsqrt(mean(x^2, axis=-1) + eps) * weight with FP32 accumulation and non-divisible tail handling.`,
  };
}

/**
 * Dynamically synthesize a valid double-golden Stage 1 specification draft for any `operatorName`.
 */
export function buildDemoStage1Draft(
  taskId: string,
  operatorName: string,
  deliveryMode: DeliveryMode = { kind: 'budget_optimal' },
  feedbackHint?: string,
): Stage1DesignDraft {
  const profile = inferOperatorCategory(operatorName);
  const isCube = profile.dominantUnit === 'cube';

  const inputs = isCube
    ? [
        {
          name: 'a',
          dtype: 'FP16' as const,
          format: 'ND' as const,
          targetShapes: [
            [128, 256],
            [33, 131],
          ],
        },
        {
          name: 'b',
          dtype: 'FP16' as const,
          format: 'ND' as const,
          targetShapes: [
            [256, 128],
            [131, 67],
          ],
        },
      ]
    : [
        {
          name: 'x',
          dtype: 'FP16' as const,
          format: 'ND' as const,
          targetShapes: [
            [128, 4096],
            [33, 4099],
          ],
        },
        {
          name: 'weight',
          dtype: 'FP16' as const,
          format: 'ND' as const,
          targetShapes: [[4096], [4099]],
        },
      ];

  const outputs = isCube
    ? [
        {
          name: 'c',
          dtype: 'FP16' as const,
          format: 'ND' as const,
          targetShapes: [
            [128, 128],
            [33, 67],
          ],
        },
      ]
    : [
        {
          name: 'y',
          dtype: 'FP16' as const,
          format: 'ND' as const,
          targetShapes: [
            [128, 4096],
            [33, 4099],
          ],
        },
      ];

  const goldenScriptContent = isCube
    ? `import torch

def compute_golden(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
    # High-precision FP64 golden reference for ${operatorName}
    return torch.matmul(a.to(torch.float64), b.to(torch.float64))

def compute_baseline(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
    # Same-precision FP16 baseline reference for ${operatorName}
    return torch.matmul(a.to(torch.float16), b.to(torch.float16))
`
    : `import torch

def compute_golden(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    # High-precision FP64 golden reference for ${operatorName}
    x_f64 = x.to(torch.float64)
    w_f64 = weight.to(torch.float64)
    rms = torch.sqrt(torch.mean(x_f64 * x_f64, dim=-1, keepdim=True) + eps)
    return (x_f64 / rms) * w_f64

def compute_baseline(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    # Same-precision target-dtype baseline for ${operatorName}
    rms = torch.sqrt(torch.mean(x.float() * x.float(), dim=-1, keepdim=True) + eps)
    return (x.float() / rms).to(x.dtype) * weight
`;

  const cases = isCube
    ? [
        {
          caseId: 'normal_128x256',
          category: 'normal' as const,
          description: `Aligned 16x16 Cube workload for ${operatorName}`,
          inputShapes: { a: [128, 256], b: [256, 128] },
          distribution: 'uniform',
          seed: 101,
        },
        {
          caseId: 'boundary_16x16',
          category: 'boundary' as const,
          description: 'Minimal single-fractal boundary tile',
          inputShapes: { a: [16, 16], b: [16, 16] },
          distribution: 'near_zero',
          seed: 102,
        },
        {
          caseId: 'tail_33x131',
          category: 'tail' as const,
          description: 'Non-divisible M/K/N tail dimensions requiring L0/UB padding',
          inputShapes: { a: [33, 131], b: [131, 67] },
          distribution: 'mixed_scale',
          seed: 103,
        },
      ]
    : [
        {
          caseId: 'normal_128x4096',
          category: 'normal' as const,
          description: `Standard 32B aligned workload for ${operatorName}`,
          inputShapes: { x: [128, 4096], weight: [4096] },
          distribution: 'uniform',
          seed: 101,
        },
        {
          caseId: 'boundary_1x32',
          category: 'boundary' as const,
          description: 'Minimal 32B vector boundary shape',
          inputShapes: { x: [1, 32], weight: [32] },
          distribution: 'near_zero',
          seed: 102,
        },
        {
          caseId: 'tail_33x4099',
          category: 'tail' as const,
          description: 'Non-divisible tail shape (not a multiple of 16/32B)',
          inputShapes: { x: [33, 4099], weight: [4099] },
          distribution: 'mixed_scale',
          seed: 103,
        },
      ];

  const revisionNote = feedbackHint
    ? ` Revised according to review feedback: ${feedbackHint.slice(0, 120)}.`
    : '';

  return {
    specContract: {
      schemaVersion: '1.0',
      taskId,
      operatorName,
      operatorCategory: profile.category,
      mathSpec: profile.mathSpec,
      inputs,
      outputs,
      attributes: isCube ? { transposeA: false, transposeB: false } : { eps: 1e-6 },
      theoreticalCost: {
        ops: isCube ? 8.38e6 : 2.5e7,
        minBytes: isCube ? 1.64e5 : 4.0e6,
        dominantUnit: profile.dominantUnit,
      },
      accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
      deliveryMode,
    },
    goldenScriptContent,
    testCases: {
      randomSeed: 42,
      cases,
    },
    rationale: `Double-golden FP16 specification for ${operatorName} (${profile.category}, ${profile.dominantUnit}) covering normal, boundary, and non-divisible tail shapes.${revisionNote}`,
  };
}

/**
 * Wrap any `AgentHarnessInstance` so every dispatch is automatically recorded in
 * `HarnessSessionRegistry`, providerSessionId is pinned early from `session.started`,
 * and session ownership transitions to `managed_idle` upon completion.
 */
export function wrapHarnessWithSessionTracking(
  inner: AgentHarnessInstance,
  opts: SessionTrackingWrapperOptions,
): AgentHarnessInstance {
  const { sessionRegistry, onSessionChange, onSessionStarted, onAgentEvent, onSessionEnded } = opts;

  const wrappedSelf: AgentHarnessInstance = {
    get instanceId() {
      return inner.instanceId;
    },
    get presetId() {
      return inner.presetId;
    },
    get protocolDriver() {
      return inner.protocolDriver;
    },
    get profile() {
      return inner.profile;
    },
    getCapabilities() {
      return inner.getCapabilities();
    },
    healthCheck(): Promise<AgentHarnessHealthCheckResult> {
      return inner.healthCheck();
    },
    async execute<TOutput = unknown>(
      envelope: AgentTaskEnvelope,
    ): Promise<AgentSessionHandle<TOutput>> {
      const existing = sessionRegistry.get(envelope.dispatchId);
      const taskId = existing?.taskId ?? inferTaskIdFromEnvelope(envelope);
      const branchId = existing?.branchId ?? inferBranchIdFromEnvelope(envelope);
      const profile = inner.profile ?? getBuiltinPreset(inner.presetId);

      let registered: ManagedSessionRecord;
      if (existing) {
        sessionRegistry.assertCanExecute(envelope.dispatchId);
        registered = sessionRegistry.markRunning(envelope.dispatchId);
        onSessionChange?.('updated', registered);
      } else {
        registered = sessionRegistry.registerDispatch({
          dispatchId: envelope.dispatchId,
          taskId,
          branchId,
          role: envelope.role,
          instanceId: inner.instanceId,
          presetId: inner.presetId,
          protocolDriver: inner.protocolDriver,
          workingDirectory: envelope.workingDirectory,
          profile,
        });
        onSessionChange?.('registered', registered);
      }

      let innerHandle: AgentSessionHandle<TOutput>;
      try {
        innerHandle = await inner.execute<TOutput>(envelope);
      } catch (err) {
        const current = sessionRegistry.get(envelope.dispatchId);
        if (current && current.ownershipState === 'managed_running') {
          const idle = sessionRegistry.markIdle(envelope.dispatchId);
          onSessionChange?.('updated', idle);
        }
        throw err;
      }

      async function* trackedEvents(): AsyncIterable<StandardAgentEvent> {
        for await (const ev of innerHandle.events) {
          if (ev.type === 'session.started' && ev.providerSessionId) {
            const current = sessionRegistry.get(envelope.dispatchId);
            if (current && current.providerSessionId !== ev.providerSessionId) {
              const pinned = sessionRegistry.pinProviderSession(
                envelope.dispatchId,
                ev.providerSessionId,
                profile,
              );
              onSessionChange?.('pinned', pinned);
            }
          }
          await onAgentEvent?.({
            dispatchId: envelope.dispatchId,
            taskId: registered.taskId,
            role: envelope.role,
            event: ev,
          });
          yield ev;
        }
      }

      let wrappedHandle!: AgentSessionHandle<TOutput>;

      const trackedResult: Promise<AgentExecutionResult<TOutput>> = innerHandle.result.then(
        (res) => {
          if (res.providerSessionId) {
            const current = sessionRegistry.get(envelope.dispatchId);
            if (current && current.providerSessionId !== res.providerSessionId) {
              const pinned = sessionRegistry.pinProviderSession(
                envelope.dispatchId,
                res.providerSessionId,
                profile,
              );
              onSessionChange?.('pinned', pinned);
            }
          }
          const current = sessionRegistry.get(envelope.dispatchId);
          if (current && current.ownershipState === 'managed_running') {
            const idle = sessionRegistry.markIdle(envelope.dispatchId);
            onSessionChange?.('updated', idle);
          }
          onSessionEnded?.(envelope.dispatchId, wrappedHandle as AgentSessionHandle<unknown>);
          return res;
        },
        (err) => {
          const current = sessionRegistry.get(envelope.dispatchId);
          if (current && current.ownershipState === 'managed_running') {
            const idle = sessionRegistry.markIdle(envelope.dispatchId);
            onSessionChange?.('updated', idle);
          }
          onSessionEnded?.(envelope.dispatchId, wrappedHandle as AgentSessionHandle<unknown>);
          throw err;
        },
      );

      wrappedHandle = {
        dispatchId: innerHandle.dispatchId,
        events: trackedEvents(),
        result: trackedResult,
        ...(innerHandle.steer ? { steer: innerHandle.steer.bind(innerHandle) } : {}),
        ...(innerHandle.respondToRequest
          ? { respondToRequest: innerHandle.respondToRequest.bind(innerHandle) }
          : {}),
        abort: innerHandle.abort.bind(innerHandle),
      };

      await onSessionStarted?.({
        dispatchId: envelope.dispatchId,
        taskId: registered.taskId,
        role: envelope.role,
        harness: wrappedSelf,
        handle: wrappedHandle as AgentSessionHandle<unknown>,
        envelope,
      });

      return wrappedHandle;
    },
  };

  return wrappedSelf;
}

/**
 * Wrap all instances of an existing `AgentHarnessRegistry` with `HarnessSessionRegistry` tracking.
 */
export function wrapHarnessRegistryWithSessionTracking(
  registry: AgentHarnessRegistry,
  opts: SessionTrackingWrapperOptions,
): AgentHarnessRegistry {
  const wrappedByInstance = new WeakMap<AgentHarnessInstance, AgentHarnessInstance>();
  const wrap = (inst: AgentHarnessInstance): AgentHarnessInstance => {
    let wrapped = wrappedByInstance.get(inst);
    if (!wrapped) {
      wrapped = wrapHarnessWithSessionTracking(inst, opts);
      wrappedByInstance.set(inst, wrapped);
    }
    return wrapped;
  };

  for (const inst of registry.list()) {
    wrap(inst);
  }

  const taskAware = registry as AgentHarnessRegistry & {
    resolveForTaskRole?: (taskMeta: TaskMeta, role: AgentRole | (string & {})) => AgentHarnessInstance;
  };

  return {
    ...(typeof taskAware.resolveForTaskRole === 'function'
      ? {
          resolveForTaskRole(
            taskMeta: TaskMeta,
            role: AgentRole | (string & {}),
          ): AgentHarnessInstance {
            return wrap(taskAware.resolveForTaskRole!(taskMeta, role));
          },
        }
      : {}),
    resolveForRole(role: AgentRole | (string & {})): AgentHarnessInstance {
      return wrap(registry.resolveForRole(role));
    },
    get(instanceId: string): AgentHarnessInstance | undefined {
      const raw = registry.get(instanceId);
      return raw ? wrap(raw) : undefined;
    },
    require(instanceId: string): AgentHarnessInstance {
      return wrap(registry.require(instanceId));
    },
    list(): readonly AgentHarnessInstance[] {
      return registry.list().map(wrap);
    },
  };
}

export interface DemoHarnessFactoryOptions {
  stepDelayMs?: number;
  simulateStage3Rework?: boolean;
  sessionRegistry?: HarnessSessionRegistry;
  onSessionChange?: SessionChangeListener;
  onSessionStarted?: (info: ActiveSessionStartInfo) => void | Promise<void>;
  onAgentEvent?: (info: {
    dispatchId: string;
    taskId?: string;
    role: string;
    event: StandardAgentEvent;
  }) => void | Promise<void>;
  onSessionEnded?: (dispatchId: string, handle: AgentSessionHandle<unknown>) => void;
  roleBindings?: readonly RoleHarnessBinding[];
  customProfiles?: readonly RuntimeProfile[];
}

interface TaskDemoProgress {
  coordSeq: number;
  stage1Seq: number;
  leaderRound: number;
  subagentCallsByBranch: Map<string, number>;
  outerLoopTriggered: boolean;
  accuracyFailureInjected: boolean;
  reworkInjected: boolean;
  reworkCleared: boolean;
  stage3Seq: number;
}

async function resolveKernelFilePath(
  workDir: string,
  operatorName: string,
): Promise<string> {
  const kernelDir = path.join(workDir, 'op_kernel');
  try {
    const entries = await fs.readdir(kernelDir);
    const cpp = entries.find((e) => /\.(cpp|cc|c)$/i.test(e));
    if (cpp) {
      return path.join(kernelDir, cpp);
    }
  } catch {
    // Fall back to snake_case naming.
  }
  return path.join(kernelDir, `${toSnakeCase(operatorName)}.cpp`);
}

function parseOuterLoopEnabledFromLeaderPrompt(prompt: string): boolean {
  const match = /- Outer Loop Enabled:\s*(true|false)/i.exec(prompt);
  return match ? match[1]!.toLowerCase() === 'true' : true;
}

function parseIsStagnantFromLeaderPrompt(prompt: string): boolean {
  const match = /- Is Stagnant:\s*(true|false)/i.exec(prompt);
  return match ? match[1]!.toLowerCase() === 'true' : false;
}

function parseActiveBranchFromLeaderPrompt(prompt: string): string {
  const match = /- Active Branch:\s*([a-zA-Z0-9._-]+)/.exec(prompt);
  return match?.[1] ?? 'arch-0';
}

function hasGlobalBestInLeaderPrompt(prompt: string): boolean {
  return prompt.includes('## Global Best Candidate');
}

function hasReworkDiagnosticInPrompt(prompt: string): boolean {
  return prompt.includes('## Stage 3 Rejection Diagnostic');
}

type ForgeLeaderPhase = 'distill' | 'm0_audit' | 'meta_diagnose';

/**
 * Detect which Forge-Ascend leader turn the prompt represents by its distinctive
 * schema / heading markers, returning `undefined` for non-Forge strategies.
 */
function detectForgeLeaderPhase(prompt: string): ForgeLeaderPhase | undefined {
  if (
    prompt.includes('# Mandatory M0 Audit-on-Green') ||
    prompt.includes('M0AuditOutputSchema')
  ) {
    return 'm0_audit';
  }
  if (
    prompt.includes('# Outer Meta-Loop Diagnosis') ||
    prompt.includes('MetaDiagnoseOutputSchema')
  ) {
    return 'meta_diagnose';
  }
  if (
    prompt.includes('# Phase 0: Distill Initial Ascend Optimization DAG') ||
    prompt.includes('DistilledDagOutputSchema')
  ) {
    return 'distill';
  }
  return undefined;
}

function isForgeAscendSubagentEnvelope(envelope: AgentTaskEnvelope): boolean {
  return (
    envelope.staticBriefMarkdown.includes('Forge-Ascend Subagent Execution Brief') ||
    envelope.perTurnPrompt.includes('# Forge-Ascend Turn')
  );
}

function buildForgeDistillOutput(operatorName: string): Record<string, unknown> {
  return {
    rationale: `M0-first Ascend C optimization DAG for ${operatorName}: establish correctness with 32B-aligned double buffering, gate on double-golden + msSanitizer, then tune M1 pipeline overlap.`,
    decisions: [
      {
        id: 'D0.1',
        phase: 'M0',
        action: `Implement baseline Ascend C kernel for ${operatorName} with 32B-aligned UB buffers and double buffering`,
        purpose: 'Establish a correct, memory-safe M0 baseline',
        triggerCondition: 'always',
        cost: 'low',
        dependsOn: [],
        companions: [],
        verifyTag: 'msprof',
        status: 'pending',
      },
      {
        id: 'M0-gate',
        phase: 'M0',
        action: 'Run double-golden accuracy and msSanitizer M0 correctness gate',
        purpose: 'Prove numerical correctness and zero sanitizer errors',
        triggerCondition: 'D0.1 implemented',
        cost: 'low',
        dependsOn: ['D0.1'],
        companions: [],
        verifyTag: 'accuracy',
        status: 'pending',
      },
      {
        id: 'D1.1',
        phase: 'M1',
        action: 'Improve UB tiling alignment and MTE2/Vector/MTE3 pipeline overlap',
        purpose: 'Reduce bubble ratio and raise Roofline efficiency',
        triggerCondition: 'M0-gate passed',
        cost: 'medium',
        dependsOn: ['M0-gate'],
        companions: [],
        verifyTag: 'msprof',
        status: 'pending',
      },
    ],
  };
}

function buildForgeMetaDiagnoseOutput(
  taskId: string,
  operatorName: string,
  operatorCategory: string,
): Record<string, unknown> {
  return {
    diagnosisClass: 'CONVERGE',
    reason: `Verified best ${operatorName} candidate satisfies the delivery mode after M0/M1 optimization; converged.`,
    reopenIds: [],
    updatedNodes: [],
    newNodes: [],
    suggestedActions: [],
    experienceDraft: {
      taskId,
      operatorName,
      operatorCategory,
      inputShapeSummary: 'operator target shapes from frozen contract',
      initialBottleneck: 'memory_gm_ub',
      refactorAction: '32B-aligned UB tiling with double-buffered overlap',
      architectureSummary: `M0-M1 verified Ascend C kernel for ${operatorName}`,
      etaHwBefore: 0.2,
      etaHwAfter: 0.65,
      gainOpt: 1.4,
      speedupVsBase: 1.5,
      targetSoc: 'Ascend-A5',
      tags: ['forge_ascend_loop', 'converged'],
    },
  };
}

function canonicalizeProfileValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(canonicalizeProfileValue);
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      const child = (val as Record<string, unknown>)[key];
      if (child !== undefined) {
        out[key] = canonicalizeProfileValue(child);
      }
    }
    return out;
  }
  return val;
}

function fingerprintRuntimeProfile(profile: RuntimeProfile): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalizeProfileValue(profile)))
    .digest('hex')
    .slice(0, 16);
}

function isInteractiveFollowupEnvelope(envelope: AgentTaskEnvelope): boolean {
  return envelope.staticBriefMarkdown.includes('Mode: interactive_followup');
}

function buildDemoFollowupTurn(
  role: string,
  profile: RuntimeProfile,
  envelope: AgentTaskEnvelope,
  stepDelayMs: number,
): ScriptedTurn {
  const taskId = inferTaskIdFromEnvelope(envelope);
  const modelName =
    envelope.modelOverride ??
    (typeof profile.protocolOptions?.['model'] === 'string'
      ? profile.protocolOptions['model']
      : undefined);
  const providerSessionId =
    envelope.resumeSessionId ?? `sess_${profile.profileId}_${taskId}_${role}_followup`;
  const callId = `call-followup-${crypto.randomUUID().slice(0, 6)}`;
  const userMsg = envelope.perTurnPrompt.trim();
  const replyText = [
    `[${profile.profileId}${modelName ? ` / ${modelName}` : ''}] 已接收您在 \`${role}\` 会话中的追问：「${userMsg}」。`,
    envelope.resumeSessionId
      ? `当前已基于上游会话 \`${envelope.resumeSessionId}\`（工作目录 \`${envelope.workingDirectory}\`）继续上下文分析：`
      : `当前已在工作目录 \`${envelope.workingDirectory}\` 重建会话上下文：`,
    `针对任务 \`${taskId}\` 的当前状态，我已完成工作区上下文检视，并可根据您的指令继续调整实现或给出详细解释。`,
  ].join('\n\n');

  return {
    delayMs: stepDelayMs,
    events: [
      { type: 'session.started', providerSessionId },
      {
        type: 'thinking.delta',
        text: `[${profile.profileId}] Processing follow-up for ${role} (${envelope.resumeSessionId ? `resumed ${envelope.resumeSessionId}` : 'fresh session'}): ${userMsg.slice(0, 100)}`,
      },
      {
        type: 'tool.started',
        callId,
        toolName: 'workspace_inspect',
        argsSummary: JSON.stringify({ taskId, role, cwd: envelope.workingDirectory }),
      },
      {
        type: 'tool.finished',
        callId,
        ok: true,
        resultSummary: `Workspace inspection ok (${role}, ${profile.profileId})`,
        durationMs: 4,
      },
      {
        type: 'text.delta',
        text: replyText,
      },
      {
        type: 'usage.updated',
        inputTokens: 320,
        outputTokens: 180,
      },
    ],
    result: {
      providerSessionId,
      outputText: replyText,
      usage: { inputTokens: 320, outputTokens: 180 },
    },
  };
}

/**
 * Create a high-fidelity demo `AgentHarnessRegistry` driven by `ScriptedHarnessInstance`
 * and wired to `HarnessSessionRegistry` so Stage 1, Stage 2 dual-loop, and Stage 3 audit
 * execute end-to-end with real Git branches, MCP relay calls, MockAscendToolchainRunner,
 * and LocalHybridRagEngine persistence.
 */
export function createDemoHarnessRegistry(
  options: DemoHarnessFactoryOptions = {},
): AgentHarnessRegistry {
  const stepDelayMs = options.stepDelayMs ?? 0;
  const simulateStage3Rework = options.simulateStage3Rework ?? false;
  const sessionRegistry = options.sessionRegistry ?? new HarnessSessionRegistry();
  const bindings = options.roleBindings ?? DEFAULT_ROLE_BINDINGS;

  const taskProgressMap = new Map<string, TaskDemoProgress>();
  const getTaskProgress = (taskId: string): TaskDemoProgress => {
    let progress = taskProgressMap.get(taskId);
    if (!progress) {
      progress = {
        coordSeq: 0,
        stage1Seq: 0,
        leaderRound: 0,
        subagentCallsByBranch: new Map(),
        outerLoopTriggered: false,
        accuracyFailureInjected: false,
        reworkInjected: false,
        reworkCleared: false,
        stage3Seq: 0,
      };
      taskProgressMap.set(taskId, progress);
    }
    return progress;
  };

  const resolveDefaultBinding = (role: AgentRole | string): RoleHarnessBinding => {
    const explicit = bindings.find((b) => b.role === role);
    if (explicit) {
      return explicit;
    }
    const fallback = DEFAULT_ROLE_BINDINGS.find((b) => b.role === role);
    if (fallback) {
      return fallback;
    }
    return DEFAULT_ROLE_BINDINGS[0]!;
  };

  const pooledDemoInstances = new Map<string, AgentHarnessInstance>();

  const createDemoInstanceForBinding = (
    role: AgentRole | string,
    binding: RoleHarnessBinding,
  ): AgentHarnessInstance => {
    const profile = resolveRuntimeProfile(binding, options.customProfiles);
    const poolKey = `${role}::${binding.instanceId}::${fingerprintRuntimeProfile(profile)}`;
    const cached = pooledDemoInstances.get(poolKey);
    if (cached) {
      return cached;
    }

    let instance: AgentHarnessInstance;

    if (role === 'stage1_design') {
      instance = new ScriptedHarnessInstance({
        instanceId: binding.instanceId,
        presetId: profile.profileId,
        protocolDriver: profile.protocolDriver,
        profile,
        turns: async (envelope) => {
          if (isInteractiveFollowupEnvelope(envelope)) {
            return buildDemoFollowupTurn(role, profile, envelope, stepDelayMs);
          }
          const taskId = inferTaskIdFromEnvelope(envelope);
          const operatorName = inferOperatorNameFromEnvelope(envelope);
          const deliveryMode = inferDeliveryModeFromEnvelope(envelope);
          const progress = getTaskProgress(taskId);
          progress.stage1Seq += 1;

          const isRevision = envelope.perTurnPrompt.includes('Human Review Revision Request');
          const feedbackMatch = /### Human Instruction\s*\n([\s\S]*?)(?:\n###|$)/.exec(
            envelope.perTurnPrompt,
          );
          const feedbackHint = isRevision ? feedbackMatch?.[1]?.trim() : undefined;
          const draft = buildDemoStage1Draft(taskId, operatorName, deliveryMode, feedbackHint);
          const providerSessionId = `sess_${profile.profileId}_${taskId}_s1_${progress.stage1Seq}`;
          const toolCallId = `call-s1-${progress.stage1Seq}`;

          return {
            delayMs: stepDelayMs,
            events: [
              { type: 'session.started', providerSessionId },
              {
                type: 'thinking.delta',
                text: `Deriving double-golden spec and Roofline static cost for ${operatorName}...`,
              },
              {
                type: 'tool.started',
                callId: toolCallId,
                toolName: 'ascend_spec_check',
                argsSummary: JSON.stringify({ operatorName, deliveryMode: deliveryMode.kind }),
              },
              {
                type: 'tool.finished',
                callId: toolCallId,
                ok: true,
                resultSummary: `Validated double-golden test cases for ${operatorName}`,
                durationMs: 3,
              },
              {
                type: 'text.delta',
                text: `Generated Stage 1 design draft for ${operatorName} (normal + boundary + tail cases).`,
              },
              {
                type: 'usage.updated',
                inputTokens: 640,
                outputTokens: 920,
              },
            ],
            result: {
              providerSessionId,
              outputText: JSON.stringify(draft),
              usage: { inputTokens: 640, outputTokens: 920 },
            },
          };
        },
      });
    } else if (role === 'stage2_leader') {
      instance = new ScriptedHarnessInstance({
        instanceId: binding.instanceId,
        presetId: profile.profileId,
        protocolDriver: profile.protocolDriver,
        profile,
        turns: async (envelope) => {
          if (isInteractiveFollowupEnvelope(envelope)) {
            return buildDemoFollowupTurn(role, profile, envelope, stepDelayMs);
          }
          const taskId = inferTaskIdFromEnvelope(envelope);
          const operatorName = inferOperatorNameFromEnvelope(envelope);
          const progress = getTaskProgress(taskId);
          progress.leaderRound += 1;
          const providerSessionId = `sess_${profile.profileId}_${taskId}_r${progress.leaderRound}`;

          const forgePhase = detectForgeLeaderPhase(envelope.perTurnPrompt);
          if (forgePhase !== undefined) {
            const category = inferOperatorCategory(operatorName).category;
            const forgeOutput =
              forgePhase === 'distill'
                ? buildForgeDistillOutput(operatorName)
                : forgePhase === 'm0_audit'
                  ? {
                      verdict: 'OK',
                      diagnosis: `M0 baseline for ${operatorName} is structurally sound: 32B-aligned UB buffers, FP32 accumulation and double buffering are in place.`,
                      reopenIds: [],
                      updatedNodes: [],
                      newNodes: [],
                    }
                  : buildForgeMetaDiagnoseOutput(taskId, operatorName, category);

            return {
              delayMs: stepDelayMs,
              events: [
                { type: 'session.started', providerSessionId },
                {
                  type: 'thinking.delta',
                  text: `Forge-Ascend ${forgePhase} for ${operatorName} on ${taskId}...`,
                },
                {
                  type: 'text.delta',
                  text: `Emitted ${forgePhase} structured output for ${operatorName}.`,
                },
                {
                  type: 'usage.updated',
                  inputTokens: 520,
                  outputTokens: 260,
                },
              ],
              result: {
                providerSessionId,
                outputText: JSON.stringify(forgeOutput),
                structuredOutput: forgeOutput,
                usage: { inputTokens: 520, outputTokens: 260 },
              },
            };
          }

          const activeBranch = parseActiveBranchFromLeaderPrompt(envelope.perTurnPrompt);
          const outerLoopEnabled = parseOuterLoopEnabledFromLeaderPrompt(envelope.perTurnPrompt);
          const isStagnant = parseIsStagnantFromLeaderPrompt(envelope.perTurnPrompt);
          const hasGlobalBest = hasGlobalBestInLeaderPrompt(envelope.perTurnPrompt);
          const hasRework = hasReworkDiagnosticInPrompt(envelope.perTurnPrompt);

          let decision: Record<string, unknown>;

          if (hasRework) {
            decision = {
              action: 'dispatch_inner',
              reason: `Resolve Stage 3 semantic audit finding on ${activeBranch}`,
              taskBrief: {
                loopKind: 'rework_fix',
                objective: `Remove prohibited high_level_api_bypass and keep pure Ascend C kernel for ${operatorName}`,
                ragSnippets: [],
                constraints: ['Zero high-level framework bypass', 'Pass double-golden + msSanitizer'],
              },
            };
          } else if (!hasGlobalBest) {
            decision = {
              action: 'dispatch_inner',
              reason: `Implement initial ${operatorName} kernel with double buffering on ${activeBranch}`,
              taskBrief: {
                loopKind: 'initial_impl',
                objective: `Implement FP16 ${operatorName} Ascend C kernel with OPT: DOUBLE_BUFFER on ${activeBranch}`,
                ragSnippets: [],
                constraints: ['Verify via MCP relay and pass double-golden + msSanitizer'],
              },
            };
          } else if (!progress.accuracyFailureInjected) {
            decision = {
              action: 'dispatch_inner',
              reason: `Probe aggressive UB unaligned tiling on ${activeBranch}`,
              taskBrief: {
                loopKind: 'inner_tuning',
                objective: `Explore speculative tail unrolling on ${activeBranch}`,
                ragSnippets: [],
                constraints: ['Roll back immediately if double-golden accuracy drifts'],
              },
            };
          } else if (outerLoopEnabled && !progress.outerLoopTriggered && isStagnant) {
            progress.outerLoopTriggered = true;
            decision = {
              action: 'trigger_outer_refactor',
              newBranchName: 'arch-1',
              reason: `Local tuning on ${activeBranch} stagnated; refactoring architecture on arch-1 with 32B aligned tiling and UB fusion`,
              taskBrief: {
                loopKind: 'outer_refactor',
                objective: `Apply OPT: ARCH_REFACTOR and OPT: TILING_ALIGN for ${operatorName} on arch-1`,
                architecturePlan: {
                  tilingStrategy: '32B UB-aligned tile partitioning with vector tail masking',
                  ubLayoutAndReuse: 'Ping-pong double buffer in VECOUT/VECIN with zero redundant GM reload',
                  pipelineStages: 'MTE2 -> Vector -> MTE3 3-stage overlapped pipeline',
                  syncStrategy: 'PipeBarrier + SetFlag/WaitFlag deterministic event pairing',
                  computeInstructions: 'FP32 intermediate accumulation with Cast to FP16',
                },
                ragSnippets: [],
                constraints: ['Include ARCH_REFACTOR and TILING_ALIGN markers'],
              },
            };
          } else if (outerLoopEnabled && !progress.outerLoopTriggered && !isStagnant) {
            decision = {
              action: 'dispatch_inner',
              reason: `Attempt scalar loop tuning on ${activeBranch} to check remaining local headroom`,
              taskBrief: {
                loopKind: 'inner_tuning',
                objective: `Adjust inner scalar prefetch hint on ${activeBranch}`,
                ragSnippets: [],
                constraints: ['Preserve double-golden accuracy'],
              },
            };
          } else if (activeBranch === 'arch-1' || !outerLoopEnabled) {
            decision = {
              action: 'converge',
              reason:
                activeBranch === 'arch-1'
                  ? `Outer-loop refactor on arch-1 achieved optimal Roofline eta_hw and speedup for ${operatorName}`
                  : `Single-branch tuning on ${activeBranch} converged for ${operatorName}`,
            };
          } else {
            decision = {
              action: 'converge',
              reason: `Converged best candidate on ${activeBranch} for ${operatorName}`,
            };
          }

          return {
            delayMs: stepDelayMs,
            events: [
              { type: 'session.started', providerSessionId },
              {
                type: 'thinking.delta',
                text: `Evaluating ${activeBranch} telemetry (stagnant=${String(isStagnant)}, outerLoop=${String(outerLoopEnabled)}) for ${operatorName}...`,
              },
              {
                type: 'text.delta',
                text: `Leader decision (${String(decision.action)}): ${String(decision.reason)}`,
              },
              {
                type: 'usage.updated',
                inputTokens: 480,
                outputTokens: 210,
              },
            ],
            result: {
              providerSessionId,
              outputText: JSON.stringify(decision),
              usage: { inputTokens: 480, outputTokens: 210 },
            },
          };
        },
      });
    } else if (role === 'stage2_subagent') {
      instance = new ScriptedHarnessInstance({
        instanceId: binding.instanceId,
        presetId: profile.profileId,
        protocolDriver: profile.protocolDriver,
        profile,
        turns: async (envelope) => {
          if (isInteractiveFollowupEnvelope(envelope)) {
            return buildDemoFollowupTurn(role, profile, envelope, stepDelayMs);
          }
          const taskId = inferTaskIdFromEnvelope(envelope);
          const operatorName = inferOperatorNameFromEnvelope(envelope);
          const branchId = inferBranchIdFromEnvelope(envelope) ?? 'arch-0';
          const progress = getTaskProgress(taskId);

          const branchCount = (progress.subagentCallsByBranch.get(branchId) ?? 0) + 1;
          progress.subagentCallsByBranch.set(branchId, branchCount);

          const forgeEnvelope = isForgeAscendSubagentEnvelope(envelope);
          const providerSessionId = `sess_${profile.profileId}_${taskId}_${branchId}_${branchCount}`;

          if (forgeEnvelope) {
            const kernelPath = await resolveKernelFilePath(envelope.workingDirectory, operatorName);
            const currentSource = await fs.readFile(kernelPath, 'utf8');
            const relay = envelope.mcpEndpoints?.[0];
            if (relay) {
              await relay
                .invokeTool({
                  toolName: 'ascend_rag_query',
                  arguments: {
                    collection: 'static_specs',
                    queryText: `${operatorName} Ascend C 32B UB alignment double buffer`,
                    topK: 2,
                  },
                })
                .catch(() => undefined);
            }

            const marker =
              branchCount === 1
                ? '// OPT: DOUBLE_BUFFER'
                : branchCount === 2
                  ? '// OPT: TILING_ALIGN'
                  : '// OPT: PIPELINE_OVERLAP';
            if (!currentSource.includes(marker)) {
              await fs.writeFile(kernelPath, `${marker}\n${currentSource}`, 'utf8');
            }

            const outputText = `Applied ${marker.replace('// OPT: ', 'OPT: ')} on ${branchId} for ${operatorName} (forge round ${branchCount}).`;
            return {
              delayMs: stepDelayMs,
              events: [
                { type: 'session.started', providerSessionId },
                {
                  type: 'thinking.delta',
                  text: `[forge] Planning Ascend C update on ${branchId} (round ${branchCount}) for ${operatorName}...`,
                },
                { type: 'text.delta', text: outputText },
                { type: 'usage.updated', inputTokens: 760, outputTokens: 380 },
              ],
              result: {
                providerSessionId,
                outputText,
                structuredOutput: {
                  changeSummary: outputText,
                  isScaffold: false,
                  placeholders: [],
                  restoredPlaceholders: [],
                },
                usage: { inputTokens: 760, outputTokens: 380 },
              },
            };
          }

          const kernelPath = await resolveKernelFilePath(envelope.workingDirectory, operatorName);
          const currentSource = await fs.readFile(kernelPath, 'utf8');
          const isBaselineSingle = envelope.staticBriefMarkdown.includes('Single-Agent');
          const isRework =
            envelope.perTurnPrompt.includes('Loop Kind: rework_fix') ||
            hasReworkDiagnosticInPrompt(envelope.perTurnPrompt);

          const relay = envelope.mcpEndpoints?.[0];
          const events: StandardAgentEvent[] = [
            { type: 'session.started', providerSessionId },
            {
              type: 'thinking.delta',
              text: `[${profile.profileId}] Planning Ascend C kernel update on ${branchId} (call #${branchCount}) for ${operatorName}...`,
            },
          ];

          let outputText: string;

          if (isRework && !progress.reworkCleared) {
            progress.reworkCleared = true;
            const cleaned = currentSource
              .replace(/^\/\/\s*SPECULATIVE:.*high_level_api_bypass.*\r?\n?/gm, '')
              .trimStart();
            await fs.writeFile(kernelPath, cleaned, 'utf8');
            outputText = `Removed speculative high_level_api_bypass and restored native Ascend C implementation on ${branchId}.`;
          } else if (branchId === 'arch-1') {
            if (relay) {
              await relay.invokeTool({
                toolName: 'ascend_rag_query',
                arguments: {
                  kind: 'refactor_cases',
                  queryText: `${operatorName} UB alignment tiling memory_gm_ub`,
                  topK: 2,
                },
              });
            }
            const prefix = ['// OPT: ARCH_REFACTOR', '// OPT: TILING_ALIGN'];
            const updated = `${prefix.join('\n')}\n${currentSource}`;
            await fs.writeFile(kernelPath, updated, 'utf8');
            events.push({
              type: 'tool.started',
              callId: `call-${branchId}-${branchCount}`,
              toolName: 'ascend_build',
              argsSummary: '{}',
            });
            if (relay) {
              const buildRes = await relay.invokeTool({ toolName: 'ascend_build', arguments: {} });
              events.push({
                type: 'tool.finished',
                callId: `call-${branchId}-${branchCount}`,
                ok: buildRes.ok,
                resultSummary: buildRes.ok ? 'Build succeeded' : 'Build failed',
                durationMs: buildRes.durationMs ?? 5,
              });
            }
            outputText = `Refactored ${operatorName} on ${branchId} with OPT: ARCH_REFACTOR and OPT: TILING_ALIGN.`;
          } else if (branchCount === 1) {
            if (relay) {
              await relay.invokeTool({
                toolName: 'ascend_rag_query',
                arguments: {
                  kind: 'static_specs',
                  queryText: `${operatorName} Ascend C DataCopy 32B alignment`,
                  topK: 2,
                },
              });
            }
            const markers = ['// OPT: DOUBLE_BUFFER'];
            if (simulateStage3Rework && !progress.reworkInjected) {
              progress.reworkInjected = true;
              markers.push('// SPECULATIVE: torch.nn.functional.rms_norm high_level_api_bypass');
            }
            await fs.writeFile(kernelPath, `${markers.join('\n')}\n${currentSource}`, 'utf8');
            events.push({
              type: 'tool.started',
              callId: `call-${branchId}-${branchCount}`,
              toolName: 'ascend_build',
              argsSummary: '{}',
            });
            if (relay) {
              const buildRes = await relay.invokeTool({ toolName: 'ascend_build', arguments: {} });
              events.push({
                type: 'tool.finished',
                callId: `call-${branchId}-${branchCount}`,
                ok: buildRes.ok,
                resultSummary: buildRes.ok ? 'Build succeeded' : 'Build failed',
                durationMs: buildRes.durationMs ?? 5,
              });
            } else {
              events.push({
                type: 'tool.finished',
                callId: `call-${branchId}-${branchCount}`,
                ok: true,
                resultSummary: 'Kernel updated',
                durationMs: 2,
              });
            }
            outputText = `Implemented initial ${operatorName} kernel with OPT: DOUBLE_BUFFER on ${branchId}.`;
          } else if (!progress.accuracyFailureInjected && !isBaselineSingle) {
            progress.accuracyFailureInjected = true;
            await fs.writeFile(
              kernelPath,
              `// MOCK_ACCURACY_FAIL: precision drift on non_divisible_tail\n${currentSource}`,
              'utf8',
            );
            outputText = `Attempted unaligned tail vectorization on ${branchId} (expected accuracy gate check).`;
          } else if (isBaselineSingle && branchCount === 2) {
            progress.accuracyFailureInjected = true;
            await fs.writeFile(
              kernelPath,
              `// MOCK_ACCURACY_FAIL: precision drift on non_divisible_tail\n${currentSource}`,
              'utf8',
            );
            outputText = `Baseline attempted speculative unaligned tail optimization on ${branchId}.`;
          } else {
            await fs.writeFile(
              kernelPath,
              `// inner scalar loop prefetch hint (round ${branchCount})\n${currentSource}`,
              'utf8',
            );
            outputText = `Applied incremental inner-loop scalar hint on ${branchId} (round ${branchCount}).`;
          }

          events.push({ type: 'text.delta', text: outputText });
          events.push({ type: 'usage.updated', inputTokens: 820, outputTokens: 430 });

          return {
            delayMs: stepDelayMs,
            events,
            result: {
              providerSessionId,
              outputText,
              usage: { inputTokens: 820, outputTokens: 430 },
            },
          };
        },
      });
    } else if (role === 'stage3_verify') {
      instance = new ScriptedHarnessInstance({
        instanceId: binding.instanceId,
        presetId: profile.profileId,
        protocolDriver: profile.protocolDriver,
        profile,
        turns: async (envelope) => {
          if (isInteractiveFollowupEnvelope(envelope)) {
            return buildDemoFollowupTurn(role, profile, envelope, stepDelayMs);
          }
          const taskId = inferTaskIdFromEnvelope(envelope);
          const progress = getTaskProgress(taskId);
          progress.stage3Seq += 1;
          const providerSessionId = `sess_${profile.profileId}_${taskId}_audit_${progress.stage3Seq}`;
          const callId = `call-s3-${progress.stage3Seq}`;

          // Inspect only the candidate source section: RAG anti-pattern snippets injected
          // into the audit prompt may also mention `high_level_api_bypass` as a known trap.
          const sourceSection =
            envelope.perTurnPrompt.split('## Candidate Source Code').at(-1) ?? '';
          const hasBypass = sourceSection.includes('high_level_api_bypass');
          if (hasBypass) {
            return {
              delayMs: stepDelayMs,
              events: [
                { type: 'session.started', providerSessionId },
                {
                  type: 'thinking.delta',
                  text: `Auditing delivered kernel files for ${taskId} against bypass and shape-hardcoding rules...`,
                },
                {
                  type: 'tool.started',
                  callId,
                  toolName: 'clean_build_audit',
                  argsSummary: JSON.stringify({ taskId, attempt: progress.stage3Seq }),
                },
                {
                  type: 'tool.finished',
                  callId,
                  ok: false,
                  resultSummary: 'Semantic audit rejected: high_level_api_bypass detected',
                  durationMs: 4,
                },
                {
                  type: 'text.delta',
                  text: 'Semantic audit detected high_level_api_bypass violation.',
                },
                { type: 'usage.updated', inputTokens: 410, outputTokens: 190 },
              ],
              result: {
                providerSessionId,
                outputText: JSON.stringify({
                  verdict: 'reject',
                  summary: 'Detected prohibited high_level_api_bypass marker in kernel source.',
                  violations: [
                    {
                      rule: 'high_level_api_bypass',
                      file: 'op_kernel',
                      lineRange: [1, 3],
                      explanation:
                        'Speculative high-level framework bypass is forbidden in delivered Ascend C kernels.',
                    },
                  ],
                  checkedFiles: ['op_kernel'],
                }),
              },
            };
          }

          return {
            delayMs: stepDelayMs,
            events: [
              { type: 'session.started', providerSessionId },
              {
                type: 'thinking.delta',
                text: `Auditing delivered kernel files for ${taskId} against bypass and shape-hardcoding rules...`,
              },
              {
                type: 'tool.started',
                callId,
                toolName: 'clean_build_audit',
                argsSummary: JSON.stringify({ taskId, attempt: progress.stage3Seq }),
              },
              {
                type: 'tool.finished',
                callId,
                ok: true,
                resultSummary: 'Semantic audit passed cleanly',
                durationMs: 4,
              },
              { type: 'text.delta', text: 'Semantic audit passed: native Ascend C kernel verified.' },
              { type: 'usage.updated', inputTokens: 410, outputTokens: 160 },
            ],
            result: {
              providerSessionId,
              outputText: JSON.stringify({
                verdict: 'pass',
                summary: 'Clean native Ascend C kernel without bypasses or shape hardcoding.',
                violations: [],
                checkedFiles: ['op_kernel'],
              }),
            },
          };
        },
      });
    } else {
      instance = new ScriptedHarnessInstance({
        instanceId: binding.instanceId,
        presetId: profile.profileId,
        protocolDriver: profile.protocolDriver,
        profile,
        turns: async (envelope) => {
          if (isInteractiveFollowupEnvelope(envelope)) {
            return buildDemoFollowupTurn(role, profile, envelope, stepDelayMs);
          }
          const taskId = inferTaskIdFromEnvelope(envelope);
          const operatorName = inferOperatorNameFromEnvelope(envelope);
          const progress = getTaskProgress(taskId);
          progress.coordSeq += 1;

          const prompt = envelope.perTurnPrompt;
          const providerSessionId = `sess_coord_${profile.profileId}_${taskId}_${progress.coordSeq}`;

          const triggerState =
            /\*\*triggerState\*\*:\s*`([^`]+)`/.exec(prompt)?.[1] ?? 'S1_SPEC_DESIGNING';
          const triggerReason =
            /\*\*triggerReason\*\*:\s*`([^`]+)`/.exec(prompt)?.[1] ?? 'manual_request';
          const userQuestion = /\*\*userQuestion\*\*:\s*(.+)/.exec(prompt)?.[1]?.trim();
          const shaMatch = /- Frozen SHA-256:\s*`([^`]+)`/.exec(prompt)?.[1];
          const budgetMatch = /- Budget Usage:\s*(.+)/.exec(prompt)?.[1]?.trim();
          const branchesMatch = /- Branches Created:\s*(.+)/.exec(prompt)?.[1]?.trim();
          const latencyMatch =
            /Median Latency:\s*([0-9.]+)\s*us/.exec(prompt)?.[1] ??
            /medianLatencyUs=([0-9.]+)/.exec(prompt)?.[1];
          const speedupMatch =
            /Speedup:\s*([0-9.]+)x/.exec(prompt)?.[1] ??
            /speedup=([0-9.]+)/.exec(prompt)?.[1];
          const etaHwMatch =
            /η_hw:\s*([0-9.]+)/.exec(prompt)?.[1] ?? /etaHw=([0-9.]+)/.exec(prompt)?.[1];
          const bottleneckMatch = /primaryBottleneck=([a-zA-Z0-9_-]+)/.exec(prompt)?.[1];
          const failedGatesMatch = /- Failed Gates:\s*(.+)/.exec(prompt)?.[1]?.trim();
          const deliveredFilesMatch = /- Delivered Files \((\d+)\):\s*(.+)/.exec(prompt);

          let draft: {
            headline: string;
            summaryMarkdown: string;
            highlights: string[];
            risksOrBlockers: string[];
            recommendedActions: string[];
          };

          if (userQuestion) {
            const perfPart =
              latencyMatch && speedupMatch
                ? `当前最优内核中位延迟为 **${latencyMatch} μs**，相对基线提速 **${speedupMatch}x**，Roofline 硬件利用率 $\\eta_{hw}$ 达到 **${etaHwMatch ?? 'N/A'}**。`
                : '当前暂未完成性能基准评测，建议待 Stage 2 首个有效候选提交后查看实时指标。';
            const bottleneckPart = bottleneckMatch
              ? `核心性能瓶颈位于 **\`${bottleneckMatch}\`**（GM 与 UB 之间数据搬运受限），已通过 \`arch-1\` 分支的 32B 对齐 Tiling 与双缓冲流水线（\`OPT: ARCH_REFACTOR\` / \`OPT: TILING_ALIGN\`）显著缓解。`
              : '当前尚未定位到显式硬件瓶颈或处于规格设计阶段。';

            draft = {
              headline: `[总控问答] ${operatorName}：${userQuestion.slice(0, 32)}`,
              summaryMarkdown: [
                `针对您的提问「**${userQuestion}**」，总控智能体结合 \`${taskId}\`（\`${triggerState}\`）实时上下文研判如下：`,
                '',
                `- **算子性能与加速比**：${perfPart}`,
                `- **关键瓶颈分析**：${bottleneckPart}`,
                `- **演进分支与预算**：已创建分支 \`${branchesMatch ?? 'none'}\`；资源统计 ${budgetMatch ?? 'N/A'}。`,
              ].join('\n'),
              highlights: [
                ...(speedupMatch
                  ? [
                      `最终加速比 ${speedupMatch}x，中位延迟 ${latencyMatch} μs，η_hw=${etaHwMatch ?? 'N/A'}`,
                    ]
                  : [`当前生命周期状态：${triggerState}`]),
                ...(bottleneckMatch ? [`已针对 ${bottleneckMatch} 瓶颈完成双缓冲/对齐重构`] : []),
              ],
              risksOrBlockers: failedGatesMatch ? [`此前曾触发门禁返工：${failedGatesMatch}`] : [],
              recommendedActions:
                triggerState === 'S7_DELIVERED'
                  ? ['所有门禁已通过，可使用 task.delivery.export 导出 Ascend C 算子交付包']
                  : ['可继续观察实时演进事件或通过 task.steer 下发约束微调'],
            };
          } else if (
            triggerReason === 'stage1.draft_ready' ||
            triggerReason === 'stage1.draft_revised'
          ) {
            const casesMatch = /- Test Cases \((\d+)\):\s*(.+)/.exec(prompt);
            const caseCount = casesMatch?.[1] ?? '3';
            const caseList = casesMatch?.[2] ?? 'normal, boundary, tail';
            draft = {
              headline: `${operatorName} Stage 1 规格与双黄金用例已就绪，请审核冻结`,
              summaryMarkdown: [
                `总控巡检：**${operatorName}** 的 Stage 1 数学规格、FP64 Golden + 同精度 Baseline 参考脚本及 ${caseCount} 组测试用例已生成。`,
                '',
                `- **用例覆盖**：\`${caseList}\`（包含非整除尾块校验）。`,
                '- **审核建议**：请确认算子输入输出 Shape 与精度容差阈值，冻结后将锁定只读 SHA-256 契约。',
              ].join('\n'),
              highlights: [
                `已完成 ${caseCount} 组用例覆盖（normal / boundary / tail）`,
                '双黄金参考实现校验通过，可安全进入冻结确认',
              ],
              risksOrBlockers: [],
              recommendedActions: ['审核 Stage 1 规格草案并执行冻结（S1 -> S2）'],
            };
          } else if (triggerState === 'S2_SPEC_FROZEN' || triggerReason === 'S2_SPEC_FROZEN') {
            draft = {
              headline: `${operatorName} 契约已通过 SHA-256 冻结锁定，准备进入 Stage 2`,
              summaryMarkdown: [
                `Stage 1 规格清单已完成只读权限加锁与 SHA-256 摘要固化，任务状态已推进至 \`S2_SPEC_FROZEN\`。`,
                '',
                `- **契约指纹**：\`${shaMatch ?? '已校验'}\``,
                `- **预算基线**：${budgetMatch ?? '已初始化'}`,
              ].join('\n'),
              highlights: [
                `SHA-256 清单锁定完成（${shaMatch ? shaMatch.slice(0, 16) + '...' : 'verified'}）`,
                'Stage 2 双循环隔离 Git Worktree 环境就绪',
              ],
              risksOrBlockers: [],
              recommendedActions: ['启动 task.run 进入 Stage 2 架构演进与性能调优'],
            };
          } else if (triggerReason === 'outer_loop.triggered') {
            draft = {
              headline: `${operatorName} 触发 Outer-Loop：瓶颈停滞，已切换至新架构分支重构`,
              summaryMarkdown: [
                `Stage 2 Leader 检测到内循环局部调优收益停滞，已果断触发 Outer-Loop 架构级分支切换。`,
                '',
                `- **主要瓶颈**：\`${bottleneckMatch ?? 'memory_gm_ub'}\`（GM/UB 搬运与流水线气泡）`,
                `- **分支迁移**：已从 \`arch-0\` 切换至 \`arch-1\`，实施 32B 对齐分块与乒乓双缓冲（\`OPT: ARCH_REFACTOR\`）。`,
              ].join('\n'),
              highlights: [
                `识别主瓶颈 ${bottleneckMatch ?? 'memory_gm_ub'}，已创建重构分支 arch-1`,
                `当前预算状态：${budgetMatch ?? '正常'}`,
              ],
              risksOrBlockers: ['arch-0 内循环微调已达局部极限，需依赖结构级重构突破瓶颈'],
              recommendedActions: ['跟踪 arch-1 首个重构候选的双黄金精度与 Roofline η_hw 跃升'],
            };
          } else if (triggerState === 'S5_REJECTED_REWORK') {
            draft = {
              headline: `[异常告警] ${operatorName} Stage 3 验证打回（${failedGatesMatch ?? 'gate_rejected'}），已进入返工`,
              summaryMarkdown: [
                `候选内核在 Stage 3 干净构建与隔离审计中未通过校验，状态机已转入 \`S5_REJECTED_REWORK\`。`,
                '',
                `- **打回门禁**：\`${failedGatesMatch ?? 'semantic_audit'}\``,
                '- **返工策略**：已将结构化违规诊断回传至 Stage 2 Leader，自动清除违规旁路标记后重新提交干净验证。',
              ].join('\n'),
              highlights: ['结构化 RejectionDiagnostic 已注入返工轮次上下文'],
              risksOrBlockers: [`Stage 3 门禁未通过：${failedGatesMatch ?? 'semantic_audit'}`],
              recommendedActions: ['监控返工轮次修复情况，确保零旁路原生 Ascend C 实现'],
            };
          } else if (triggerState === 'S4_INTERRUPTED') {
            const extraJsonMatch = /## Extra Trigger Context\s*\n([^\n]+)/.exec(prompt)?.[1];
            let interruptReason = '收到人工中断或异常挂起信号';
            if (extraJsonMatch) {
              try {
                const parsedExtra = JSON.parse(extraJsonMatch) as { reason?: unknown };
                if (typeof parsedExtra.reason === 'string' && parsedExtra.reason.trim()) {
                  interruptReason = parsedExtra.reason.trim();
                }
              } catch {
                // Keep default interruptReason
              }
            }
            draft = {
              headline: `[中断告警] ${operatorName} 任务挂起（S4_INTERRUPTED），可从检查点恢复`,
              summaryMarkdown: [
                `任务在执行过程中被安全中断并落盘检查点，所有进程级 Outbox 与 NPU 租约已安全释放。`,
                '',
                `- **中断原因**：${interruptReason}`,
                `- **进度快照**：${budgetMatch ?? '已保存'}`,
                '- **恢复建议**：调用 `task.recover` 并启用 `autoResume` 即可从当前阶段无损续跑。',
              ].join('\n'),
              highlights: ['检查点与工作区状态已原子持久化'],
              risksOrBlockers: [`任务中断：${interruptReason}`],
              recommendedActions: ['核查中断原因后执行 task.recover 恢复工作流'],
            };
          } else if (triggerState === 'S7_DELIVERED') {
            const fileCount = deliveredFilesMatch?.[1] ?? '0';
            const fileList = deliveredFilesMatch?.[2] ?? 'verification_report.json';
            draft = {
              headline: `${operatorName} 完成全门禁验证并交付：${speedupMatch ?? 'N/A'}x 加速（η_hw=${etaHwMatch ?? 'N/A'}）`,
              summaryMarkdown: [
                `**${operatorName}** 已顺利完成 Stage 1-3 全链路自动化研发与干净环境审计，进入终态 \`S7_DELIVERED\`。`,
                '',
                `- **最终实测**：中位延迟 **${latencyMatch ?? 'N/A'} μs**，相对基线加速 **${speedupMatch ?? 'N/A'}x**，Roofline 效率 $\\eta_{hw}$ = **${etaHwMatch ?? 'N/A'}**。`,
                `- **预算消耗**：${budgetMatch ?? 'N/A'}（分支：${branchesMatch ?? 'arch-0, arch-1'}）。`,
                `- **交付产物（${fileCount} 项）**：${fileList}`,
              ].join('\n'),
              highlights: [
                `最终延迟 ${latencyMatch ?? 'N/A'} μs · 加速比 ${speedupMatch ?? 'N/A'}x · η_hw=${etaHwMatch ?? 'N/A'}`,
                `Clean Build / 双黄金精度 / msSanitizer / 语义审计全通过，产出 ${fileCount} 个交付文件`,
              ],
              risksOrBlockers: [],
              recommendedActions: ['通过 task.delivery.export 导出完整交付工程与验证报告'],
            };
          } else if (triggerState === 'S8_BUDGET_STOP') {
            draft = {
              headline: `${operatorName} 触及硬预算上限并完成最佳候选归档（S8_BUDGET_STOP）`,
              summaryMarkdown: [
                `任务因预算配额耗尽优雅终止，已归档当前全局最优候选与预算总结报告。`,
                '',
                `- **最佳指标**：延迟 ${latencyMatch ?? 'N/A'} μs，加速比 ${speedupMatch ?? 'N/A'}x，η_hw=${etaHwMatch ?? 'N/A'}。`,
                `- **预算消耗**：${budgetMatch ?? '已耗尽'}`,
              ].join('\n'),
              highlights: ['已完成 Best-Effort 成果归档'],
              risksOrBlockers: ['评测次数或墙钟预算已达到硬上限 B'],
              recommendedActions: ['审阅 budget_stop_summary.json，如需继续优化可调整预算后重跑'],
            };
          } else {
            draft = {
              headline: `${operatorName} 阶段巡检汇报（${triggerState}）`,
              summaryMarkdown: [
                `任务 \`${taskId}\`（**${operatorName}**）当前位于 \`${triggerState}\` 阶段。`,
                '',
                `- **预算消耗**：${budgetMatch ?? 'N/A'}`,
                `- **分支轨迹**：${branchesMatch ?? '尚未创建分支'}`,
              ].join('\n'),
              highlights: [`当前状态 ${triggerState}`],
              risksOrBlockers: [],
              recommendedActions: ['继续按工作流推进执行'],
            };
          }

          return {
            delayMs: stepDelayMs,
            events: [
              { type: 'session.started', providerSessionId },
              {
                type: 'thinking.delta',
                text: `Analyzing ${operatorName} cross-stage telemetry (${triggerState}, ${triggerReason}) in read-only mode...`,
              },
              {
                type: 'text.delta',
                text: draft.headline,
              },
              {
                type: 'usage.updated',
                inputTokens: 520,
                outputTokens: 340,
              },
            ],
            result: {
              providerSessionId,
              outputText: JSON.stringify(draft),
              usage: { inputTokens: 520, outputTokens: 340 },
            },
          };
        },
      });
    }

    pooledDemoInstances.set(poolKey, instance);
    return instance;
  };

  const bCoord = resolveDefaultBinding('coordinator');
  const b1 = resolveDefaultBinding('stage1_design');
  const b2Leader = resolveDefaultBinding('stage2_leader');
  const b2Sub = resolveDefaultBinding('stage2_subagent');
  const b3 = resolveDefaultBinding('stage3_verify');

  const coordinatorRaw = createDemoInstanceForBinding('coordinator', bCoord);
  const stage1Raw = createDemoInstanceForBinding('stage1_design', b1);
  const leaderRaw = createDemoInstanceForBinding('stage2_leader', b2Leader);
  const subagentRaw = createDemoInstanceForBinding('stage2_subagent', b2Sub);
  const stage3Raw = createDemoInstanceForBinding('stage3_verify', b3);

  const rawRegistry = new DefaultAgentHarnessRegistry(bindings, {
    customProfiles: options.customProfiles,
  });

  const demoByRole = new Map<string, AgentHarnessInstance>([
    ['coordinator', coordinatorRaw],
    ['stage1_design', stage1Raw],
    ['stage2_leader', leaderRaw],
    ['stage2_subagent', subagentRaw],
    ['stage3_verify', stage3Raw],
  ]);

  const demoById = new Map<string, AgentHarnessInstance>([
    [bCoord.instanceId, coordinatorRaw],
    [b1.instanceId, stage1Raw],
    [b2Leader.instanceId, leaderRaw],
    [b2Sub.instanceId, subagentRaw],
    [b3.instanceId, stage3Raw],
  ]);

  const demoRegistry: AgentHarnessRegistry & {
    resolveForTaskRole(taskMeta: TaskMeta, role: AgentRole | (string & {})): AgentHarnessInstance;
  } = {
    resolveForTaskRole(taskMeta: TaskMeta, role: AgentRole | (string & {})): AgentHarnessInstance {
      const taskBinding = taskMeta.config.roleBindings.find((b) => b.role === role);
      if (taskBinding) {
        return createDemoInstanceForBinding(role, taskBinding);
      }
      return demoByRole.get(role) ?? rawRegistry.resolveForRole(role);
    },
    resolveForRole(role: AgentRole | (string & {})): AgentHarnessInstance {
      return demoByRole.get(role) ?? rawRegistry.resolveForRole(role);
    },
    get(instanceId: string): AgentHarnessInstance | undefined {
      return demoById.get(instanceId) ?? rawRegistry.get(instanceId);
    },
    require(instanceId: string): AgentHarnessInstance {
      const found = demoById.get(instanceId) ?? rawRegistry.get(instanceId);
      if (!found) {
        throw new Error(`No demo AgentHarnessInstance registered with id "${instanceId}"`);
      }
      return found;
    },
    list(): readonly AgentHarnessInstance[] {
      return Array.from(demoById.values());
    },
  };

  return wrapHarnessRegistryWithSessionTracking(demoRegistry, {
    sessionRegistry,
    onSessionChange: options.onSessionChange,
    onSessionStarted: options.onSessionStarted,
    onAgentEvent: options.onAgentEvent,
    onSessionEnded: options.onSessionEnded,
  });
}
