import type {
  AntiPatternDraft,
  FailureClass,
  PrimaryBottleneck,
  RagRefactorCase,
  RagSnippet,
  TriageAction,
} from '@multiops/contracts';
import type {
  AgentExecutionStatus,
  BuildResult,
  ProfileResult,
  Stage2HostContext,
  VerifyResult,
} from '@multiops/stage2-spi';
import type { DeadEndDirection } from '../forge-ascend/types.js';
import { summarizeBuildFailure, summarizeVerifyFailure } from './host-helpers.js';

export interface ClassifyFailureInput {
  build?: BuildResult;
  verify?: VerifyResult;
  profile?: ProfileResult;
  previousBestUs?: number;
  timedOut?: boolean;
  subagentStatus?: AgentExecutionStatus;
  errorCode?: string;
  auditRejected?: boolean;
}

export interface DecideTriageActionInput {
  failureClass: FailureClass;
  consecutiveDebugRetries: number;
  maxDebugRetries?: number;
  enableFailureTriage?: boolean;
  hasResumeSession: boolean;
  canOuterRefactor?: boolean;
}

/** True when a host toolchain result is an infrastructure/tool fault, not a candidate fault. */
export function isToolFailure(result?: {
  failureSource?: 'candidate' | 'tool';
  toolFailure?: { reason: string };
}): boolean {
  return result?.failureSource === 'tool' || result?.toolFailure !== undefined;
}

const RECOVERABLE_DEBUG_FAILURES: ReadonlySet<FailureClass> = new Set<FailureClass>([
  'compile_error',
  'near_miss_accuracy',
  'memory_violation',
]);

const BOUNDARY_OR_TAIL_CASE_REGEX = /(boundary|tail)/i;

/**
 * Deterministically classify a Stage 2 build, verification, or profiling failure
 * into the DRDebug failure taxonomy. Returns `undefined` when no failure occurred.
 */
export function classifyFailure(input: ClassifyFailureInput): FailureClass | undefined {
  if (
    input.timedOut ||
    input.subagentStatus === 'timeout' ||
    input.errorCode === 'REQUEST_TIMEOUT' ||
    input.errorCode === 'TOOLCHAIN_NPU_LEASE_TIMEOUT'
  ) {
    return 'timeout';
  }

  if (input.auditRejected) {
    return 'audit_rejected';
  }

  if (input.build && !input.build.ok) {
    const isBuildTimeout =
      input.build.exitCode === 124 ||
      input.build.diagnostics.some((d) => d.code === 'TIMEOUT' || /timed out/i.test(d.message));
    return isBuildTimeout ? 'timeout' : 'compile_error';
  }

  if (input.verify) {
    if (input.verify.failurePhase === 'compile' || input.verify.failurePhase === 'build') {
      return 'compile_error';
    }
    const { sanitizer, accuracy } = input.verify;
    if (!sanitizer.zeroError || !sanitizer.passed || sanitizer.issueCount > 0) {
      return 'memory_violation';
    }

    if (!accuracy.passed) {
      const hasNanOrInf =
        accuracy.cases.some((c) => c.hasNanOrInf) ||
        !Number.isFinite(accuracy.worstMaxRelError) ||
        !Number.isFinite(accuracy.worstRmse) ||
        !Number.isFinite(accuracy.worstAbsErrorBalance);

      if (hasNanOrInf) {
        return 'systematic_accuracy';
      }

      const failedIds =
        accuracy.failedCaseIds.length > 0
          ? accuracy.failedCaseIds
          : accuracy.cases.filter((c) => !c.passed).map((c) => c.caseId);

      const onlyBoundaryOrTail =
        failedIds.length > 0 &&
        failedIds.every((id) => BOUNDARY_OR_TAIL_CASE_REGEX.test(id));

      const finiteNearMiss =
        Number.isFinite(accuracy.worstMaxRelError) && accuracy.worstMaxRelError < 0.5;

      if (finiteNearMiss || onlyBoundaryOrTail) {
        return 'near_miss_accuracy';
      }
      return 'systematic_accuracy';
    }

    if (!input.verify.ok) {
      const rawSummary = sanitizer.rawSummary ?? '';
      return /timeout|timed out/i.test(rawSummary) ? 'timeout' : 'systematic_accuracy';
    }
  }

  if (input.profile) {
    if (input.profile.failurePhase === 'compile' || input.profile.failurePhase === 'build') {
      return 'compile_error';
    }
    if (!input.profile.ok) {
      return 'timeout';
    }
    if (
      input.previousBestUs !== undefined &&
      input.previousBestUs > 0 &&
      input.profile.medianLatencyUs > input.previousBestUs
    ) {
      return 'perf_regression';
    }
  }

  return undefined;
}

/**
 * Select the DRDebug triage action for a classified failure.
 * Returns `'debug_resume'` to keep worktree edits and repair in-place for recoverable
 * compile/near-miss/memory failures while consecutive retries remain below `maxDebugRetries`.
 */
export function decideTriageAction(input: DecideTriageActionInput): TriageAction {
  const enableTriage = input.enableFailureTriage !== false;
  const maxRetries = input.maxDebugRetries ?? 2;

  if (
    enableTriage &&
    RECOVERABLE_DEBUG_FAILURES.has(input.failureClass) &&
    input.consecutiveDebugRetries < maxRetries
  ) {
    return 'debug_resume';
  }

  if (input.canOuterRefactor) {
    return 'outer_refactor';
  }

  return 'revert_and_replan';
}

/**
 * Format targeted error stacks, sanitizer bounds violations, or accuracy tensor diagnostics
 * for bounded DRDebug `reproduce -> diagnose -> patch -> validate` repair turns.
 */
export function formatTriageFeedback(input: {
  failureClass: FailureClass;
  build?: BuildResult;
  verify?: VerifyResult;
  profile?: ProfileResult;
  previousBestUs?: number;
  consecutiveDebugRetries: number;
  maxDebugRetries: number;
}): string {
  const lines: string[] = [
    `DRDebug Triage [${input.failureClass}] (debug attempt ${input.consecutiveDebugRetries}/${input.maxDebugRetries})`,
    `Protocol: reproduce -> diagnose -> patch -> validate. Your current worktree edits are PRESERVED—fix the specific fault below without discarding valid structure.`,
  ];

  if (input.build && !input.build.ok) {
    const errors = input.build.diagnostics.filter((d) => d.severity === 'error');
    const chosen = (errors.length > 0 ? errors : input.build.diagnostics).slice(0, 8);
    lines.push(`Build Exit Code: ${input.build.exitCode} (log: ${input.build.rawLogRef})`);
    if (chosen.length > 0) {
      lines.push('Compiler Diagnostics:');
      for (const d of chosen) {
        const loc = `${d.file}${d.line !== undefined ? `:${d.line}` : ''}${d.column !== undefined ? `:${d.column}` : ''}`;
        lines.push(`  - [${d.severity}${d.code ? ` ${d.code}` : ''}] ${loc}: ${d.message}`);
      }
    }
  }

  if (input.verify) {
    const { sanitizer, accuracy } = input.verify;
    if (!sanitizer.zeroError || !sanitizer.passed || sanitizer.issueCount > 0) {
      lines.push(`msSanitizer Violations (count=${sanitizer.issueCount}, log=${input.verify.rawLogRef}):`);
      for (const issue of sanitizer.issues.slice(0, 6)) {
        const loc = issue.sourceLocation ? ` at ${issue.sourceLocation}` : '';
        const addr = issue.address ? ` [addr=${issue.address}]` : '';
        const kernel = issue.kernelName ? ` (kernel=${issue.kernelName})` : '';
        lines.push(`  - [${issue.kind}]${kernel}${loc}${addr}: ${issue.message}`);
      }
      if (sanitizer.rawSummary) {
        lines.push(`  Summary: ${sanitizer.rawSummary}`);
      }
    }

    if (!accuracy.passed) {
      lines.push(
        `Double-Golden Accuracy Mismatch (failedCases=[${accuracy.failedCaseIds.join(', ') || 'unknown'}]):`,
      );
      lines.push(
        `  worstMaxRelError=${accuracy.worstMaxRelError}, worstMaxAbsError=${accuracy.worstMaxAbsError}, worstRmse=${accuracy.worstRmse}, worstAbsEB=${accuracy.worstAbsErrorBalance}`,
      );
      const failedCases = accuracy.cases.filter((c) => !c.passed).slice(0, 5);
      for (const c of failedCases) {
        lines.push(
          `  - Case ${c.caseId}: elements=${c.totalElements}, nanOrInf=${c.hasNanOrInf}, failCount=${c.elementwiseFailCount}, maxRelErr=${c.maxRelError}, maxAbsErr=${c.maxAbsError}, rmse=${c.rmse} (base=${c.rmseBaseline}), eb=${c.errorBalance}`,
        );
      }
    }
  }

  if (input.profile && input.previousBestUs !== undefined) {
    lines.push(
      `Performance Regression: ${input.profile.medianLatencyUs.toFixed(2)}us vs best ${input.previousBestUs.toFixed(2)}us (bottleneck=${input.profile.bottleneck.primaryBottleneck}, mte=${(input.profile.bottleneck.mteRatio * 100).toFixed(1)}%, bubble=${(input.profile.bottleneck.bubbleRatio * 100).toFixed(1)}%).`,
    );
  }

  return lines.join('\n');
}

/**
 * Construct a structured AntiPatternDraft for any exhausted failure (including compile_error)
 * so RAG stores the failure mode and remediation cleanly.
 */
export function buildFailureAntiPattern(input: {
  taskId: string;
  branchId: string;
  operatorCategory?: string;
  bottleneckType?: PrimaryBottleneck;
  failureClass: FailureClass;
  attemptedChange: string;
  build?: BuildResult;
  verify?: VerifyResult;
  profile?: ProfileResult;
  previousBestUs?: number;
  tags?: readonly string[];
}): AntiPatternDraft {
  let symptom = `Failure classified as ${input.failureClass}`;
  let rootCause = `Exhausted retries or unrecoverable ${input.failureClass}`;
  let remediation = 'Revert to last known good candidate and explore an alternative design.';

  if (input.failureClass === 'compile_error' && input.build) {
    const summary = summarizeBuildFailure(input.build);
    symptom = `Compile error: ${summary}`;
    rootCause = summary;
    remediation = 'Verify Ascend C API signatures, template parameters, and header includes before editing.';
  } else if (
    (input.failureClass === 'memory_violation' ||
      input.failureClass === 'near_miss_accuracy' ||
      input.failureClass === 'systematic_accuracy') &&
    input.verify
  ) {
    const details = summarizeVerifyFailure(input.verify);
    symptom = details.symptom;
    rootCause = details.rootCause;
    remediation =
      input.failureClass === 'memory_violation'
        ? 'Ensure 32-byte alignment on GM/UB DataCopy, valid tail bounds, and TQue capacity checks.'
        : 'Use FP32 intermediate accumulators and verify tail-element masking and normalization scaling.';
  } else if (input.failureClass === 'perf_regression' && input.profile) {
    symptom = `Performance regression: ${input.profile.medianLatencyUs}us vs best ${input.previousBestUs ?? 'n/a'}us`;
    rootCause = `Primary bottleneck ${input.profile.bottleneck.primaryBottleneck} (mte=${input.profile.bottleneck.mteRatio.toFixed(2)}, bubble=${input.profile.bottleneck.bubbleRatio.toFixed(2)})`;
    remediation = 'Avoid increasing GM-UB traffic or pipeline bubbles; prefer double-buffered vector/cube overlap.';
  } else if (input.failureClass === 'timeout') {
    symptom = 'Execution timed out during subagent or toolchain verification';
    rootCause = 'Infinite kernel loop, deadlock/sync stall, or excessive dispatch latency';
    remediation = 'Check loop termination bounds, EnQue/DeQue pairing, and PipeBarrier synchronization.';
  }

  return {
    taskId: input.taskId,
    branchId: input.branchId,
    operatorCategory: input.operatorCategory,
    bottleneckType: input.bottleneckType ?? input.profile?.bottleneck.primaryBottleneck,
    failureClass: input.failureClass,
    remediation,
    symptom,
    attemptedChange: input.attemptedChange || 'Kernel modification attempt',
    rootCause,
    tags: Array.from(new Set([...(input.tags ?? []), input.failureClass])),
  };
}

/**
 * Retrieve and deduplicate relevant anti-patterns via optional `ctx.rag.queryAntiPatterns`
 * and any anti-patterns attached to retrieved `RagRefactorCase`s.
 */
export async function queryBranchAntiPatterns(
  ctx: Stage2HostContext,
  options: {
    enableRag: boolean;
    failureClass?: FailureClass;
    bottleneck?: PrimaryBottleneck;
    refactorCases?: readonly RagRefactorCase[];
    topK?: number;
  },
): Promise<RagSnippet[]> {
  if (!options.enableRag || !ctx.rag.enabled) {
    return [];
  }

  const byId = new Map<string, RagSnippet>();
  for (const rc of options.refactorCases ?? []) {
    for (const ap of rc.antiPatterns ?? []) {
      if (!byId.has(ap.id)) {
        byId.set(ap.id, ap);
      }
    }
  }

  if (ctx.rag.queryAntiPatterns) {
    const queried = await ctx.rag.queryAntiPatterns({
      operatorName: ctx.frozenContract.operatorName,
      failureClass: options.failureClass,
      bottleneck: options.bottleneck,
      topK: options.topK ?? 5,
    });
    for (const ap of queried) {
      if (!byId.has(ap.id)) {
        byId.set(ap.id, ap);
      }
    }
  }

  return Array.from(byId.values());
}

/**
 * Format the most recent dead-end directions (capped to `limit`, default 8) for Subagent prompts.
 */
export function formatDeadEndsForSubagent(
  deadEnds: readonly DeadEndDirection[] | undefined,
  limit = 8,
): string | undefined {
  if (!deadEnds || deadEnds.length === 0) {
    return undefined;
  }
  const recent = deadEnds.slice(-limit);
  const lines = recent.map(
    (d) =>
      `- [dead end] R${d.round} locus=${d.locus} | direction="${d.direction}" | reason="${d.reason}" — DO NOT REPEAT`,
  );
  return `## Dead-End Directions (Recent ${recent.length}, DO NOT REVISIT)\n${lines.join('\n')}`;
}

/**
 * Format retrieved RAG anti-pattern snippets for Subagent prompts.
 */
export function formatAntiPatternsForSubagent(
  antiPatterns: readonly RagSnippet[] | undefined,
): string | undefined {
  if (!antiPatterns || antiPatterns.length === 0) {
    return undefined;
  }
  const lines = antiPatterns.map((ap, idx) => {
    const cls = ap.failureClass ? ` (${ap.failureClass})` : '';
    return `${idx + 1}. [${ap.id}${cls}] ${ap.title}: ${ap.content}`;
  });
  return `## Known Anti-Patterns to Avoid\n${lines.join('\n')}`;
}
