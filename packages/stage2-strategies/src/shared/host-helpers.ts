import type {
  CandidateMetrics,
  FrozenSpecContract,
  RagKnowledgeSnippet,
  RejectionDiagnostic,
  StandardAgentEvent,
} from '@multiops/contracts';
import type {
  AgentExecutionResult,
  AgentHarnessInstance,
  AgentSessionHandle,
  AgentTaskEnvelope,
  BuildResult,
  HumanSteeringMessage,
  ProfileResult,
  Stage2HostContext,
  VerifyResult,
} from '@multiops/stage2-spi';

/**
 * Lightweight persisted candidate pointer stored inside strategy checkpoints.
 */
export interface StoredCandidateRecord {
  candidateId: string;
  branchId: string;
  candidateRef: string;
  metrics: CandidateMetrics;
  summary: string;
}

/**
 * Format human steering directives and optional code annotations into concise markdown.
 */
export function formatSteeringMessages(messages: readonly HumanSteeringMessage[]): string {
  if (messages.length === 0) {
    return '';
  }
  return messages
    .map((msg) => {
      const lines = [`- [${msg.messageId}] ${msg.instruction}`];
      if (msg.branchId) {
        lines.push(`  Target Branch: ${msg.branchId}`);
      }
      if (msg.annotations && msg.annotations.length > 0) {
        for (const ann of msg.annotations) {
          const range =
            ann.lineStart !== undefined
              ? ann.lineEnd !== undefined
                ? `:${ann.lineStart}-${ann.lineEnd}`
                : `:${ann.lineStart}`
              : '';
          lines.push(`  Annotation (${ann.file}${range}): ${ann.comment}`);
        }
      }
      return lines.join('\n');
    })
    .join('\n');
}

/**
 * Format the immutable Stage 1 FrozenSpecContract into prompt-friendly markdown.
 */
export function formatFrozenContractMarkdown(
  contract: Readonly<FrozenSpecContract>,
  frozenDirReadOnlyPath: string,
): string {
  const inputsText = contract.inputs
    .map(
      (t) =>
        `  - ${t.name}: dtype=${t.dtype}, format=${t.format}, shapes=${JSON.stringify(t.targetShapes)}`,
    )
    .join('\n');
  const outputsText = contract.outputs
    .map(
      (t) =>
        `  - ${t.name}: dtype=${t.dtype}, format=${t.format}, shapes=${JSON.stringify(t.targetShapes)}`,
    )
    .join('\n');

  const deliveryText =
    contract.deliveryMode.kind === 'budget_optimal'
      ? 'budget_optimal (maximize speedup / hardware utilization within budget)'
      : `explicit_target (targetSpeedup=${contract.deliveryMode.targetSpeedup ?? 'n/a'}, targetLatencyUs=${contract.deliveryMode.targetLatencyUs ?? 'n/a'})`;

  return [
    `## Frozen Operator Specification`,
    `- Task ID: ${contract.taskId}`,
    `- Operator: ${contract.operatorName} (category: ${contract.operatorCategory ?? 'general'})`,
    `- Math Spec: ${contract.mathSpec}`,
    `- Inputs:\n${inputsText}`,
    `- Outputs:\n${outputsText}`,
    `- Attributes: ${JSON.stringify(contract.attributes)}`,
    `- Theoretical Cost: ops=${contract.theoreticalCost.ops}, minBytes=${contract.theoreticalCost.minBytes}, dominantUnit=${contract.theoreticalCost.dominantUnit}`,
    `- Accuracy Policy: tau=${contract.accuracyPolicy.tau}, delta=${contract.accuracyPolicy.delta}, eta=${contract.accuracyPolicy.eta}, k=${contract.accuracyPolicy.k}, kRmse=${contract.accuracyPolicy.kRmse}, epsRmse=${contract.accuracyPolicy.epsRmse}, epsEb=${contract.accuracyPolicy.epsEb}`,
    `- Delivery Mode: ${deliveryText}`,
    `- Read-Only Frozen Dir: ${frozenDirReadOnlyPath} (golden=${contract.frozenFiles.goldenScriptRelPath}, cases=${contract.frozenFiles.testCasesRelPath})`,
  ].join('\n');
}

/**
 * Format Stage 3 rejection diagnostics into actionable rework instructions.
 */
export function formatRejectionDiagnostic(diag: Readonly<RejectionDiagnostic>): string {
  const lines = [
    `## Stage 3 Rejection Diagnostic (Attempt #${diag.attempt})`,
    `- Rejected Candidate Ref: ${diag.candidateRef}`,
    `- Failed Gates: ${diag.failedGates.join(', ')}`,
    `- Raw Report Ref: ${diag.rawReportRef}`,
  ];

  const df = diag.deterministicFindings;
  if (df.buildErrorSummary) {
    lines.push(`- Build Errors: ${df.buildErrorSummary}`);
  }
  if (df.failedTestCaseIds && df.failedTestCaseIds.length > 0) {
    lines.push(`- Failed Test Cases: ${df.failedTestCaseIds.join(', ')}`);
  }
  if (df.maxRelError !== undefined || df.maxAbsError !== undefined || df.rmse !== undefined) {
    lines.push(
      `- Accuracy Metrics: maxRelError=${df.maxRelError ?? 'n/a'}, maxAbsError=${df.maxAbsError ?? 'n/a'}, rmse=${df.rmse ?? 'n/a'}, errorBalance=${df.errorBalance ?? 'n/a'}`,
    );
  }
  if (df.sanitizerIssues && df.sanitizerIssues.length > 0) {
    lines.push(`- Sanitizer Issues: ${df.sanitizerIssues.join('; ')}`);
  }
  if (df.measuredLatencyUs !== undefined) {
    lines.push(`- Measured Latency: ${df.measuredLatencyUs} us`);
  }

  if (diag.semanticAuditFindings && diag.semanticAuditFindings.violations.length > 0) {
    lines.push(`- Semantic Audit Violations (${diag.semanticAuditFindings.verdict}):`);
    for (const v of diag.semanticAuditFindings.violations) {
      const loc = v.lineRange ? `${v.file}:${v.lineRange[0]}-${v.lineRange[1]}` : v.file;
      lines.push(`  - [${v.rule}] ${loc}: ${v.explanation}`);
    }
  }

  return lines.join('\n');
}

/**
 * Format RAG knowledge snippets into compact prompt lines.
 */
export function formatRagSnippets(snippets: readonly RagKnowledgeSnippet[]): string {
  if (snippets.length === 0) {
    return 'No RAG knowledge snippets provided.';
  }
  return snippets
    .map((s, idx) => `${idx + 1}. [${s.collection}:${s.id}] ${s.title}: ${s.content}`)
    .join('\n');
}

/**
 * Summarize compiler build errors cleanly without flooding agent context.
 */
export function summarizeBuildFailure(buildRes: BuildResult): string {
  const errors = buildRes.diagnostics.filter((d) => d.severity === 'error');
  const chosen = errors.length > 0 ? errors : buildRes.diagnostics;
  if (chosen.length === 0) {
    return `Build failed with exitCode=${buildRes.exitCode} (log: ${buildRes.rawLogRef})`;
  }
  return chosen
    .slice(0, 5)
    .map((d) => `${d.file}${d.line !== undefined ? `:${d.line}` : ''}: ${d.message}`)
    .join(' | ');
}

/**
 * Summarize deterministic accuracy or sanitizer failure for diagnostics and anti-patterns.
 */
export function summarizeVerifyFailure(verifyRes: VerifyResult): {
  symptom: string;
  rootCause: string;
} {
  const parts: string[] = [];
  const causes: string[] = [];

  if (!verifyRes.accuracy.passed) {
    parts.push(
      `Accuracy failed (cases=${verifyRes.accuracy.failedCaseIds.join(',') || 'unknown'}, maxRelErr=${verifyRes.accuracy.worstMaxRelError})`,
    );
    causes.push(
      `Double-golden threshold violated: worstRmse=${verifyRes.accuracy.worstRmse}, worstAbsEB=${verifyRes.accuracy.worstAbsErrorBalance}`,
    );
  }
  if (!verifyRes.sanitizer.zeroError || !verifyRes.sanitizer.passed) {
    const issueMsgs = verifyRes.sanitizer.issues
      .slice(0, 3)
      .map((i) => `${i.kind}:${i.message}`)
      .join('; ');
    parts.push(
      `msSanitizer detected ${verifyRes.sanitizer.issueCount} issue(s)${issueMsgs ? `: ${issueMsgs}` : ''}`,
    );
    causes.push(
      issueMsgs || verifyRes.sanitizer.rawSummary || 'Memory access or sync violation in kernel',
    );
  }

  return {
    symptom: parts.join(' & ') || 'Verification failed',
    rootCause: causes.join(' | ') || 'Unknown verification failure',
  };
}

/**
 * Build CandidateMetrics from verified host accuracy and profiling results.
 */
export function buildCandidateMetrics(
  verifyRes: VerifyResult,
  profileRes: ProfileResult,
  firstLatencyUs?: number,
): CandidateMetrics {
  const gainVsFirst =
    profileRes.gainVsFirst ??
    (firstLatencyUs !== undefined && firstLatencyUs > 0
      ? firstLatencyUs / profileRes.medianLatencyUs
      : 1);

  return {
    accuracyPassed: verifyRes.accuracy.passed,
    sanitizerZeroError: verifyRes.sanitizer.zeroError,
    medianLatencyUs: profileRes.medianLatencyUs,
    speedupVsBase: profileRes.speedupVsBase,
    gainVsFirst,
    etaHw: profileRes.roofline?.etaHw,
    roofline: profileRes.roofline,
    profiling: profileRes.bottleneck,
  };
}

/**
 * Check whether an explicit delivery target has been satisfied by a verified candidate.
 */
export function isExplicitTargetMet(
  contract: Readonly<FrozenSpecContract>,
  metrics: CandidateMetrics | undefined,
): boolean {
  if (contract.deliveryMode.kind !== 'explicit_target' || !metrics) {
    return false;
  }
  if (!metrics.accuracyPassed || !metrics.sanitizerZeroError) {
    return false;
  }
  const { targetSpeedup, targetLatencyUs } = contract.deliveryMode;
  if (targetSpeedup !== undefined && (metrics.speedupVsBase ?? 0) < targetSpeedup) {
    return false;
  }
  if (
    targetLatencyUs !== undefined &&
    (metrics.medianLatencyUs === undefined || metrics.medianLatencyUs > targetLatencyUs)
  ) {
    return false;
  }
  return targetSpeedup !== undefined || targetLatencyUs !== undefined;
}

export interface RunHarnessTurnResult<TOutput = unknown> {
  execResult: AgentExecutionResult<TOutput>;
  events: StandardAgentEvent[];
  mcpToolCallsCount: number;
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

/**
 * Execute a single AgentHarnessInstance turn while draining its event stream and
 * forwarding AbortSignal cancellation cleanly to the active session handle.
 */
export async function runHarnessTurn<TOutput = unknown>(
  harness: AgentHarnessInstance,
  envelope: AgentTaskEnvelope,
  hooks?: {
    onSessionStarted?: (session: AgentSessionHandle<TOutput>) => void;
    onSessionEnded?: () => void;
    isAborted?: () => boolean;
  },
): Promise<RunHarnessTurnResult<TOutput>> {
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const session = await harness.execute<TOutput>(envelope);
    hooks?.onSessionStarted?.(session);

    let abortedLocally = hooks?.isAborted?.() ?? false;
    const onAbort = () => {
      abortedLocally = true;
      void session.abort('Stage 2 execution aborted by host');
    };

    if (envelope.abortSignal.aborted || abortedLocally) {
      onAbort();
    } else {
      envelope.abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    const events: StandardAgentEvent[] = [];
    let mcpToolCallsCount = 0;

    try {
      const drainEvents = (async () => {
        for await (const ev of session.events) {
          events.push(ev);
          if (ev.type === 'tool.started') {
            mcpToolCallsCount += 1;
          }
        }
      })();

      const [execResult] = await Promise.all([session.result, drainEvents]);
      if (
        execResult.status === 'failed' &&
        execResult.errorCode === 'RATE_LIMITED' &&
        attempt + 1 < maxAttempts &&
        !envelope.abortSignal.aborted &&
        !(hooks?.isAborted?.() ?? false)
      ) {
        const delayMs = attempt === 0 ? 30_000 : 90_000;
        await sleepWithAbort(delayMs, envelope.abortSignal);
        continue;
      }
      return { execResult, events, mcpToolCallsCount };
    } finally {
      envelope.abortSignal.removeEventListener('abort', onAbort);
      hooks?.onSessionEnded?.();
    }
  }
  throw new Error('Unreachable runHarnessTurn state');
}

/**
 * Helper to verify that a branch exists in the workspace or create it cleanly.
 */
export async function ensureBranchExists(
  ctx: Stage2HostContext,
  branchId: string,
  fromCandidateRef?: string,
) {
  const existing = await ctx.workspace.listBranches();
  const found = existing.find((b) => b.branchId === branchId);
  if (found) {
    return { branch: found, created: false };
  }
  const branch = await ctx.workspace.createBranch(branchId, fromCandidateRef);
  await ctx.state.emitEvent({
    kind: 'branch.created',
    branchId: branch.branchId,
    fromCandidateRef,
    reason: `Initialized branch ${branchId}`,
  });
  return { branch, created: true };
}
