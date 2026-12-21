import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  FrozenSpecContractSchema,
  type AgentErrorCode,
  type Dtype,
  type FrozenSpecContract,
  type RagSnippet,
  type StandardAgentEvent,
  type TaskMeta,
} from '@multiops/contracts';
import type {
  AgentExecutionStatus,
  AgentHarnessInstance,
  AgentSessionHandle,
  AgentTaskEnvelope,
} from '@multiops/stage2-spi';
import { buildCaseManifest } from '@multiops/ascend-toolchain';
import {
  buildExecutionPlanFromDescriptor,
  resolveKernelLanguage,
  validateKernelLanguageOptions,
} from '@multiops/kernel-language';
import {
  freezeSpecDirectory,
  writeJsonAtomic,
  type FreezeSpecResult,
} from '@multiops/workspace-manager';
import {
  buildStage1AutoRepairPrompt,
  buildStage1InitialTurnPrompt,
  buildStage1RevisionPrompt,
  buildStage1StaticBrief,
  type Stage1RagContext,
} from './prompts.js';
import {
  Stage1ConfirmOverridesSchema,
  Stage1DesignDraftSchema,
  Stage1HumanFeedbackSchema,
  type Stage1ConfirmOverrides,
  type Stage1DesignDraft,
  type Stage1HumanFeedback,
} from './schemas.js';
import {
  Stage1ValidationError,
  validateDesignDraft,
  type DesignValidationResult,
} from './validator.js';

export const DRAFT_FILENAME = 'draft.json';
export const DEFAULT_GOLDEN_SCRIPT_REL_PATH = 'golden_reference.py';
export const DEFAULT_TEST_CASES_REL_PATH = 'test_cases.json';
/** Legacy pipeline language used when a task does not select one explicitly. */
export const DEFAULT_KERNEL_LANGUAGE = 'ascendc';

const DEFAULT_MAX_AUTO_REPAIR_ROUNDS = 2;

/**
 * Minimal duck-typed RAG port for Stage 1 design enrichment.
 * Directly compatible with `LocalHybridRagEngine` without adding a hard package dependency.
 */
export interface Stage1RagPort {
  readonly enabled?: boolean;
  isEnabled?: () => boolean;
  queryStaticSpecs(query: {
    queryText: string;
    operatorCategory?: string;
    dtypes?: Dtype[];
    targetSoc?: string;
    cannVersion?: string;
    topK?: number;
  }): Promise<readonly RagSnippet[]>;
  queryAntiPatterns?(query: {
    queryText: string;
    operatorName?: string;
    targetSoc?: string;
    cannVersion?: string;
    topK?: number;
    includeAntiPatterns?: boolean;
  }): Promise<readonly RagSnippet[]>;
}

export interface DesignStageRunnerOptions {
  defaultTimeoutMs?: number;
  defaultMaxAutoRepairRounds?: number;
  ragEngine?: Stage1RagPort;
}

export interface GenerateDraftInput {
  taskMeta: TaskMeta;
  stage1Dir: string;
  harness: AgentHarnessInstance;
  abortSignal: AbortSignal;
  timeoutMs?: number;
  maxAutoRepairRounds?: number;
  readOnlyPaths?: string[];
  modelOverride?: string;
  ragEngine?: Stage1RagPort;
  /** Optional stage-scoped reference-skill overlay; appended to every turn prompt. */
  stageSkillPrompt?: string;
  onEvent?: (event: StandardAgentEvent) => void;
}

export interface ReviseDraftInput {
  taskMeta: TaskMeta;
  currentDraft: Stage1DesignDraft;
  humanFeedback: Stage1HumanFeedback | string;
  stage1Dir: string;
  harness: AgentHarnessInstance;
  abortSignal: AbortSignal;
  timeoutMs?: number;
  maxAutoRepairRounds?: number;
  readOnlyPaths?: string[];
  modelOverride?: string;
  ragEngine?: Stage1RagPort;
  stageSkillPrompt?: string;
  onEvent?: (event: StandardAgentEvent) => void;
}

export interface DesignDraftResult {
  draft: Stage1DesignDraft;
  validation: DesignValidationResult;
  roundsUsed: number;
  dispatchIds: string[];
  draftPath: string;
}

export interface ConfirmAndFreezeInput {
  frozenDir: string;
  draft: Stage1DesignDraft;
  taskId?: string;
  overrides?: Stage1ConfirmOverrides;
  /** Task-level kernel language selection; resolved into the frozen execution plan. */
  kernelLanguage?: string;
  kernelLanguageOptions?: Record<string, unknown>;
}

/**
 * Thrown when the Stage 1 Agent Harness turn fails, times out, or is aborted.
 */
export class Stage1ExecutionError extends Error {
  readonly status: AgentExecutionStatus;
  readonly errorCode?: AgentErrorCode;

  constructor(
    status: AgentExecutionStatus,
    errorCode?: AgentErrorCode,
    message?: string,
  ) {
    super(
      message ??
        `Stage 1 agent execution ended with status "${status}"${
          errorCode ? ` (${errorCode})` : ''
        }`,
    );
    this.name = 'Stage1ExecutionError';
    this.status = status;
    this.errorCode = errorCode;
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) {
    return;
  }
  const reason = signal.reason;
  if (reason instanceof Error) {
    throw reason;
  }
  const err = new Error(
    typeof reason === 'string' && reason.length > 0 ? reason : 'Stage 1 operation aborted',
  );
  err.name = 'AbortError';
  throw err;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCandidateDraft(raw: unknown, taskMeta: TaskMeta): unknown {
  if (!isPlainRecord(raw)) {
    return raw;
  }
  const specRaw = raw.specContract;
  if (!isPlainRecord(specRaw)) {
    return raw;
  }
  return {
    ...raw,
    specContract: {
      ...specRaw,
      schemaVersion: specRaw.schemaVersion ?? '1.0',
      taskId: specRaw.taskId ?? taskMeta.taskId,
      deliveryMode: specRaw.deliveryMode ?? taskMeta.config.deliveryMode,
    },
  };
}

function extractDraftPayload(
  structuredOutput: unknown,
  outputText: string,
): { ok: true; value: unknown } | { ok: false; errorMessage: string } {
  if (structuredOutput !== undefined) {
    return { ok: true, value: structuredOutput };
  }

  const trimmed = outputText.trim();
  if (trimmed.length === 0) {
    return { ok: false, errorMessage: 'Agent1 returned empty outputText and no structuredOutput' };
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

  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch {
      // Try next extraction heuristic.
    }
  }

  return {
    ok: false,
    errorMessage: 'Failed to parse Stage1DesignDraft JSON from Agent1 outputText',
  };
}

function resolveStage1Model(taskMeta: TaskMeta, explicitOverride?: string): string | undefined {
  if (explicitOverride !== undefined && explicitOverride.length > 0) {
    return explicitOverride;
  }
  return taskMeta.config.roleBindings.find((b) => b.role === 'stage1_design')?.model;
}

async function consumeEventsBestEffort(
  handle: AgentSessionHandle<unknown>,
  onEvent: (event: StandardAgentEvent) => void,
): Promise<void> {
  try {
    for await (const event of handle.events) {
      onEvent(event);
    }
  } catch {
    // Event stream termination errors are surfaced through handle.result.
  }
}

/**
 * Orchestrates Stage 1 specification design, deterministic validation + auto-repair,
 * human Batch-annotation revision, and read-only freezing of Payload 1 (`frozen/`).
 */
export class DesignStageRunner {
  private readonly defaultTimeoutMs?: number;
  private readonly defaultMaxAutoRepairRounds: number;
  private readonly ragEngine?: Stage1RagPort;

  constructor(options: DesignStageRunnerOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.defaultMaxAutoRepairRounds =
      options.defaultMaxAutoRepairRounds ?? DEFAULT_MAX_AUTO_REPAIR_ROUNDS;
    this.ragEngine = options.ragEngine;
  }

  private async resolveStage1RagContext(
    taskMeta: TaskMeta,
    overrideRag?: Stage1RagPort,
  ): Promise<Stage1RagContext | undefined> {
    if (taskMeta.config.enableRag === false) {
      return undefined;
    }
    const rag = overrideRag ?? this.ragEngine;
    if (!rag) {
      return undefined;
    }
    if (typeof rag.isEnabled === 'function' && !rag.isEnabled()) {
      return undefined;
    }
    if (rag.enabled === false) {
      return undefined;
    }

    const targetSoc = taskMeta.environment.npuDeviceName;
    const cannVersion = taskMeta.environment.cannVersion;
    const operatorName = taskMeta.operatorName;
    const dtypes = Array.from(
      new Set((taskMeta.initialInputs ?? []).map((input) => input.dtype)),
    );

    const [staticSpecs, antiPatterns] = await Promise.all([
      rag
        .queryStaticSpecs({
          queryText: `${operatorName} ${targetSoc} ${cannVersion} UB 32B 对齐 尾块掩码 FP32 归约`,
          ...(dtypes.length > 0 ? { dtypes } : {}),
          targetSoc,
          cannVersion,
          topK: 4,
        })
        .catch(() => [] as readonly RagSnippet[]),
      rag.queryAntiPatterns
        ? rag
            .queryAntiPatterns({
              queryText: `${operatorName} ${targetSoc} ${cannVersion} 尾块 UB溢出 精度 同步`,
              operatorName,
              targetSoc,
              cannVersion,
              topK: 3,
              includeAntiPatterns: true,
            })
            .catch(() => [] as readonly RagSnippet[])
        : Promise.resolve([] as readonly RagSnippet[]),
    ]);

    if (staticSpecs.length === 0 && antiPatterns.length === 0) {
      return undefined;
    }
    return {
      staticSpecs: staticSpecs.slice(0, 4),
      antiPatterns: antiPatterns.slice(0, 3),
    };
  }

  /**
   * Invoke Agent1 in an isolated `read_only` `stage1Dir` context, validate the draft,
   * automatically run up to `maxAutoRepairRounds` repair turns on failure, and persist
   * the validated draft atomically to `<stage1Dir>/draft.json`.
   */
  async generateDraft(input: GenerateDraftInput): Promise<DesignDraftResult> {
    const ragContext = await this.resolveStage1RagContext(input.taskMeta, input.ragEngine);
    return this.runDraftLoop({
      taskMeta: input.taskMeta,
      stage1Dir: input.stage1Dir,
      harness: input.harness,
      abortSignal: input.abortSignal,
      initialPrompt: buildStage1InitialTurnPrompt(input.taskMeta, ragContext),
      timeoutMs: input.timeoutMs,
      maxAutoRepairRounds: input.maxAutoRepairRounds,
      readOnlyPaths: input.readOnlyPaths,
      modelOverride: input.modelOverride,
      stageSkillPrompt: input.stageSkillPrompt,
      onEvent: input.onEvent,
    });
  }

  /**
   * Apply human review feedback or desktop Batch annotations to an existing draft,
   * regenerate via Agent1 in `read_only` mode, validate (with auto-repair), and
   * overwrite `<stage1Dir>/draft.json`.
   */
  async reviseDraft(input: ReviseDraftInput): Promise<DesignDraftResult> {
    const validatedCurrent = Stage1DesignDraftSchema.parse(input.currentDraft);
    const feedback =
      typeof input.humanFeedback === 'string'
        ? input.humanFeedback
        : Stage1HumanFeedbackSchema.parse(input.humanFeedback);
    const ragContext = await this.resolveStage1RagContext(input.taskMeta, input.ragEngine);

    return this.runDraftLoop({
      taskMeta: input.taskMeta,
      stage1Dir: input.stage1Dir,
      harness: input.harness,
      abortSignal: input.abortSignal,
      initialPrompt: buildStage1RevisionPrompt({
        taskMeta: input.taskMeta,
        currentDraft: validatedCurrent,
        humanFeedback: feedback,
        ragContext,
      }),
      timeoutMs: input.timeoutMs,
      maxAutoRepairRounds: input.maxAutoRepairRounds,
      readOnlyPaths: input.readOnlyPaths,
      modelOverride: input.modelOverride,
      stageSkillPrompt: input.stageSkillPrompt,
      onEvent: input.onEvent,
    });
  }

  /**
   * Merge human confirmation overrides (such as accuracy thresholds or deliveryMode),
   * re-validate the resulting draft, and freeze Payload 1 into `frozenDir` read-only
   * with `manifest.sha256` via `@multiops/workspace-manager`.
   */
  async confirmAndFreeze(input: ConfirmAndFreezeInput): Promise<FreezeSpecResult> {
    const baseDraft = Stage1DesignDraftSchema.parse(input.draft);
    const overrides = input.overrides
      ? Stage1ConfirmOverridesSchema.parse(input.overrides)
      : undefined;

    const mergedDraft: Stage1DesignDraft = {
      specContract: {
        ...baseDraft.specContract,
        ...(overrides?.taskId !== undefined ? { taskId: overrides.taskId } : {}),
        ...(overrides?.operatorCategory !== undefined
          ? { operatorCategory: overrides.operatorCategory }
          : {}),
        ...(overrides?.mathSpec !== undefined ? { mathSpec: overrides.mathSpec } : {}),
        ...(overrides?.inputs !== undefined ? { inputs: overrides.inputs } : {}),
        ...(overrides?.outputs !== undefined ? { outputs: overrides.outputs } : {}),
        attributes: overrides?.attributes
          ? { ...baseDraft.specContract.attributes, ...overrides.attributes }
          : baseDraft.specContract.attributes,
        theoreticalCost: overrides?.theoreticalCost
          ? { ...baseDraft.specContract.theoreticalCost, ...overrides.theoreticalCost }
          : baseDraft.specContract.theoreticalCost,
        accuracyPolicy: overrides?.accuracyPolicy
          ? { ...baseDraft.specContract.accuracyPolicy, ...overrides.accuracyPolicy }
          : baseDraft.specContract.accuracyPolicy,
        deliveryMode:
          overrides?.deliveryMode ??
          baseDraft.specContract.deliveryMode ?? { kind: 'budget_optimal' },
      },
      goldenScriptContent: overrides?.goldenScriptContent ?? baseDraft.goldenScriptContent,
      testCases: overrides?.testCases ?? baseDraft.testCases,
      rationale: baseDraft.rationale,
    };

    const validation = validateDesignDraft(mergedDraft);
    if (!validation.ok || !validation.draft) {
      throw new Stage1ValidationError(validation.errors, validation.warnings);
    }

    const resolvedTaskId =
      overrides?.taskId ?? input.taskId ?? validation.draft.specContract.taskId;
    if (!resolvedTaskId) {
      throw new Error(
        'confirmAndFreeze requires taskId via draft.specContract.taskId, input.taskId, or overrides.taskId',
      );
    }

    const goldenScriptRelPath =
      overrides?.goldenScriptRelPath ?? DEFAULT_GOLDEN_SCRIPT_REL_PATH;
    const testCasesRelPath = overrides?.testCasesRelPath ?? DEFAULT_TEST_CASES_REL_PATH;

    const languageId = input.kernelLanguage ?? DEFAULT_KERNEL_LANGUAGE;
    const descriptor = resolveKernelLanguage(languageId);
    validateKernelLanguageOptions(languageId, input.kernelLanguageOptions);
    const executionPlan = buildExecutionPlanFromDescriptor(
      descriptor,
      validation.draft.specContract.operatorName,
    );

    const frozenContract: FrozenSpecContract = FrozenSpecContractSchema.parse({
      schemaVersion: '1.1',
      taskId: resolvedTaskId,
      operatorName: validation.draft.specContract.operatorName,
      ...(validation.draft.specContract.operatorCategory !== undefined
        ? { operatorCategory: validation.draft.specContract.operatorCategory }
        : {}),
      mathSpec: validation.draft.specContract.mathSpec,
      inputs: validation.draft.specContract.inputs,
      outputs: validation.draft.specContract.outputs,
      attributes: validation.draft.specContract.attributes,
      theoreticalCost: validation.draft.specContract.theoreticalCost,
      accuracyPolicy: validation.draft.specContract.accuracyPolicy,
      deliveryMode: validation.draft.specContract.deliveryMode ?? { kind: 'budget_optimal' },
      frozenFiles: {
        goldenScriptRelPath,
        testCasesRelPath,
        manifestSha256: '0'.repeat(64),
      },
      executionPlan,
    });

    // Freeze only after the exact manifest normalizer/admission entry used by the runners
    // accepts the cases (same format/layout/name/rank/byte/dtype rules).
    try {
      buildCaseManifest(validation.draft.testCases, frozenContract);
    } catch (err) {
      throw new Stage1ValidationError(
        [err instanceof Error ? err.message : String(err)],
        [],
        `Stage 1 device admission failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return freezeSpecDirectory(input.frozenDir, {
      specContract: frozenContract,
      goldenScriptContent: validation.draft.goldenScriptContent,
      testCasesContent: validation.draft.testCases,
    });
  }

  private async runDraftLoop(params: {
    taskMeta: TaskMeta;
    stage1Dir: string;
    harness: AgentHarnessInstance;
    abortSignal: AbortSignal;
    initialPrompt: string;
    timeoutMs?: number;
    maxAutoRepairRounds?: number;
    readOnlyPaths?: string[];
    modelOverride?: string;
    stageSkillPrompt?: string;
    onEvent?: (event: StandardAgentEvent) => void;
  }): Promise<DesignDraftResult> {
    throwIfAborted(params.abortSignal);

    const resolvedStage1Dir = path.resolve(params.stage1Dir);
    await fs.mkdir(resolvedStage1Dir, { recursive: true });

    const timeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;
    const maxRepairRounds = Math.max(
      0,
      params.maxAutoRepairRounds ?? this.defaultMaxAutoRepairRounds,
    );
    const staticBriefMarkdown = buildStage1StaticBrief(params.taskMeta);
    const modelOverride = resolveStage1Model(params.taskMeta, params.modelOverride);
    const supportsResume = params.harness.getCapabilities().supportsSessionResume;

    const dispatchIds: string[] = [];
    let resumeSessionId: string | undefined;
    let currentPrompt = params.initialPrompt;
    let lastValidation: DesignValidationResult = {
      ok: false,
      errors: ['No draft produced'],
      warnings: [],
    };

    for (let round = 0; round <= maxRepairRounds; round += 1) {
      throwIfAborted(params.abortSignal);

      const execResult = await this.executeSingleTurn({
        taskMeta: params.taskMeta,
        stage1Dir: resolvedStage1Dir,
        harness: params.harness,
        staticBriefMarkdown,
        perTurnPrompt: currentPrompt,
        stageSkillPrompt: params.stageSkillPrompt,
        timeoutMs,
        abortSignal: params.abortSignal,
        readOnlyPaths: params.readOnlyPaths ?? [],
        modelOverride,
        resumeSessionId: supportsResume ? resumeSessionId : undefined,
        onEvent: params.onEvent,
        dispatchIds,
      });

      if (supportsResume && execResult.providerSessionId && !execResult.resumeRejected) {
        resumeSessionId = execResult.providerSessionId;
      } else if (execResult.resumeRejected) {
        resumeSessionId = undefined;
      }

      const extracted = extractDraftPayload(
        execResult.structuredOutput,
        execResult.outputText,
      );

      let candidateRaw: unknown;
      if (extracted.ok) {
        candidateRaw = normalizeCandidateDraft(extracted.value, params.taskMeta);
        lastValidation = validateDesignDraft(candidateRaw);
      } else {
        candidateRaw = { rawOutputText: execResult.outputText };
        lastValidation = {
          ok: false,
          errors: [extracted.errorMessage],
          warnings: [],
        };
      }

      if (lastValidation.ok && lastValidation.draft) {
        const draftPath = path.join(resolvedStage1Dir, DRAFT_FILENAME);
        await writeJsonAtomic(draftPath, lastValidation.draft);
        return {
          draft: lastValidation.draft,
          validation: lastValidation,
          roundsUsed: round + 1,
          dispatchIds,
          draftPath,
        };
      }

      if (round < maxRepairRounds) {
        currentPrompt = buildStage1AutoRepairPrompt({
          taskMeta: params.taskMeta,
          previousDraft: candidateRaw,
          validationResult: lastValidation,
          round: round + 1,
        });
      }
    }

    throw new Stage1ValidationError(lastValidation.errors, lastValidation.warnings);
  }

  private async executeSingleTurn(params: {
    taskMeta: TaskMeta;
    stage1Dir: string;
    harness: AgentHarnessInstance;
    staticBriefMarkdown: string;
    perTurnPrompt: string;
    stageSkillPrompt?: string;
    timeoutMs?: number;
    abortSignal: AbortSignal;
    readOnlyPaths: string[];
    modelOverride?: string;
    resumeSessionId?: string;
    onEvent?: (event: StandardAgentEvent) => void;
    dispatchIds: string[];
  }) {
    let resumeId = params.resumeSessionId;
    let rateLimitRetries = 0;

    // Retry once without resumeSessionId if the provider explicitly rejected session resumption,
    // or with backoff on transient RATE_LIMITED responses.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      throwIfAborted(params.abortSignal);
      const dispatchId = `stage1-${params.taskMeta.taskId}-${crypto.randomUUID().slice(0, 8)}`;
      params.dispatchIds.push(dispatchId);

      const envelope: AgentTaskEnvelope = {
        dispatchId,
        role: 'stage1_design',
        workingDirectory: params.stage1Dir,
        readOnlyPaths: params.readOnlyPaths,
        permissionMode: 'read_only',
        ...(params.modelOverride !== undefined ? { modelOverride: params.modelOverride } : {}),
        ...(resumeId !== undefined ? { resumeSessionId: resumeId } : {}),
        staticBriefMarkdown: params.staticBriefMarkdown,
        perTurnPrompt:
          params.stageSkillPrompt !== undefined && params.stageSkillPrompt.length > 0
            ? `${params.perTurnPrompt}\n\n${params.stageSkillPrompt}`.trim()
            : params.perTurnPrompt,
        outputSchema: Stage1DesignDraftSchema,
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        abortSignal: params.abortSignal,
      };

      const handle = await params.harness.execute(envelope);
      const eventsDone = params.onEvent
        ? consumeEventsBestEffort(handle, params.onEvent)
        : Promise.resolve();

      const onAbort = () => {
        void handle.abort('Stage 1 execution aborted').catch(() => undefined);
      };
      params.abortSignal.addEventListener('abort', onAbort, { once: true });

      let result;
      try {
        result = await handle.result;
      } finally {
        params.abortSignal.removeEventListener('abort', onAbort);
        await eventsDone;
      }

      throwIfAborted(params.abortSignal);

      if (result.resumeRejected && resumeId !== undefined) {
        resumeId = undefined;
        continue;
      }

      if (result.status === 'failed' && result.errorCode === 'RATE_LIMITED' && rateLimitRetries < 2) {
        const delayMs = rateLimitRetries === 0 ? 30_000 : 90_000;
        rateLimitRetries += 1;
        await sleepWithAbort(delayMs, params.abortSignal);
        continue;
      }

      if (result.status !== 'completed') {
        if (
          result.status === 'failed' &&
          result.errorCode === 'SCHEMA_VALIDATION_FAILED' &&
          result.outputText.trim().length > 0
        ) {
          return result;
        }
        throw new Stage1ExecutionError(result.status, result.errorCode, result.errorMessage);
      }

      return result;
    }

    throw new Stage1ExecutionError('failed', 'RESUME_REJECTED', 'Session resume rejected');
  }
}
