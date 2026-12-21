import { randomUUID, createHash } from 'node:crypto';
import fs, { constants as fsConstants } from 'node:fs/promises';
import path from 'node:path';
import {
  buildCaseManifest,
  computePythonSourceSha256,
  computeSourceSetSha256,
  DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC,
  DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC,
  diffExecutedCaseIds,
  type CleanBuildVerifyResult,
  type MeteredToolchainService,
} from '@multiops/ascend-toolchain';
import {
  AntiPatternDraftSchema,
  CandidateMetricsSchema,
  EnvironmentFingerprintSchema,
  RejectionDiagnosticSchema,
  type AntiPatternDraft,
  type CandidateMetrics,
  type CaseExecutionEvidence,
  type Dtype,
  type EnvironmentFingerprint,
  type ExecutionPlan,
  type FailureClass,
  type FrozenSpecContract,
  type PrimaryBottleneck,
  type RagSnippet,
  type RejectionDiagnostic,
  type RejectionGate,
  type SemanticAuditFindings,
  type VerificationEvidence,
} from '@multiops/contracts';
import type {
  AgentHarnessInstance,
  AgentHarnessRegistry,
  AgentTaskEnvelope,
} from '@multiops/stage2-spi';
import {
  FrozenIntegrityError,
  loadFrozenSpec,
  verifyFrozenIntegrity,
  writeFileAtomic,
  writeJsonAtomic,
  type Stage2GitWorkspace,
} from '@multiops/workspace-manager';
import {
  parseSemanticAuditVerdict,
  SemanticAuditVerdictSchema,
  toSemanticAuditFindings,
  type SemanticAuditVerdict,
} from './audit-schema.js';
import {
  packageDeliveryBundle,
  type VerificationReport,
} from './delivery-packager.js';
import {
  buildStage3AuditPrompt,
  buildStage3StaticAuditBrief,
  type CandidateSourceFile,
} from './prompts.js';

/**
 * Minimal duck-typed RAG port for Stage 3 audit enrichment and automatic rejection writeback.
 * Directly compatible with `LocalHybridRagEngine` without adding a hard package dependency.
 */
export interface Stage3RagPort {
  readonly enabled?: boolean;
  isEnabled?: () => boolean;
  queryStaticSpecs?(query: {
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
    operatorCategory?: string;
    targetSoc?: string;
    cannVersion?: string;
    topK?: number;
    includeAntiPatterns?: boolean;
    excludeStage3RejectionForTaskId?: string;
  }): Promise<readonly RagSnippet[]>;
  recordAntiPattern?(draft: AntiPatternDraft): Promise<unknown>;
}

export interface Stage3VerificationRunnerDeps {
  gitWorkspace: Stage2GitWorkspace;
  meteredToolchain: MeteredToolchainService;
  harnesses?: Pick<AgentHarnessRegistry, 'resolveForRole'>;
  verifierHarness?: AgentHarnessInstance;
  /**
   * When true, invoke Agent3 semantic audit whenever clean build succeeds even if
   * deterministic numerical/sanitizer/perf gates failed. Defaults to false.
   */
  auditOnDeterministicFailure?: boolean;
  ragPort?: Stage3RagPort;
  enableRag?: boolean;
}

export interface VerifyCandidateInput {
  candidateRef: string;
  attempt: number;
  frozenDir: string;
  stage3Dir: string;
  deliveryDir: string;
  expectedManifestSha256?: string;
  environment?: EnvironmentFingerprint;
  baselineLatencyUs?: number;
  firstCandidateLatencyUs?: number;
  pPeakOpsPerSec?: number;
  bPeakBytesPerSec?: number;
  warmupRuns?: number;
  repeatRuns?: number;
  buildTimeoutMs?: number;
  auditTimeoutMs?: number;
  auditModelOverride?: string;
  ragPort?: Stage3RagPort;
  enableRag?: boolean;
  /** Optional stage-scoped skill overlay applied right before the audit harness runs. */
  prepareAuditEnvelope?: (
    envelope: AgentTaskEnvelope,
    harness: AgentHarnessInstance,
  ) => Promise<AgentTaskEnvelope>;
  signal?: AbortSignal;
}

export interface Stage3VerificationPassedResult {
  passed: true;
  attempt: number;
  candidateRef: string;
  cleanSourceDir: string;
  cleanBuildDir: string;
  deliveryDir: string;
  /** Attempt-local staging directory awaiting final publication. */
  stagedDeliveryDir?: string;
  reportPath: string;
  report: VerificationReport;
  metrics: CandidateMetrics;
  manifestSha256: string;
  /** Pending candidate-caused anti-pattern; workflow persists it after the main state. */
  antiPatternDraft?: AntiPatternDraft;
}

export interface Stage3VerificationRejectedResult {
  passed: false;
  attempt: number;
  candidateRef: string;
  cleanSourceDir: string;
  cleanBuildDir: string;
  rejectionPath: string;
  rawReportRef: string;
  rejectionDiagnostic: RejectionDiagnostic;
  manifestSha256: string;
  /** Pending candidate-caused anti-pattern; workflow persists it after the main state. */
  antiPatternDraft?: AntiPatternDraft;
}

export type Stage3VerificationResult =
  | Stage3VerificationPassedResult
  | Stage3VerificationRejectedResult;

const SKIP_AUDIT_DIRS = new Set(['.git', 'build', 'dist', 'node_modules', '.ccache']);

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason;
  if (reason instanceof Error) {
    throw reason;
  }
  const err = new Error(
    typeof reason === 'string' && reason.length > 0 ? reason : 'Stage 3 verification aborted',
  );
  err.name = 'AbortError';
  throw err;
}

async function isReadableFile(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath, fsConstants.R_OK);
    const stat = await fs.stat(targetPath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function sha256OfFile(targetPath: string | undefined): Promise<string | undefined> {
  if (targetPath === undefined) {
    return undefined;
  }
  try {
    return createHash('sha256').update(await fs.readFile(targetPath)).digest('hex');
  } catch {
    return undefined;
  }
}

async function fileSize(targetPath: string): Promise<number | undefined> {
  try {
    const stat = await fs.stat(targetPath);
    return stat.isFile() ? stat.size : undefined;
  } catch {
    return undefined;
  }
}

export interface EvidenceGateOutcome {
  additionalGates: RejectionGate[];
  toolFailureReason?: string;
}

/**
 * Independently re-check the toolchain's structured verification evidence:
 * - executed case set must exactly equal the frozen manifest set (non-empty, no dupes);
 * - driver exit codes must be zero;
 * - msSanitizer must report a recognized completion summary and an executed case list;
 * - the `.so` fingerprint bound into the evidence must match the artifact Stage 3 built.
 * Missing, skipped or `unavailable` evidence fails closed and never satisfies Stage 3.
 *
 * A frozen `python-callable` execution plan replaces the `.so`/ABI identity checks with
 * source-set identity: backend id, adapter, artifact kind and runtime fingerprint must all
 * agree with the plan across stages.
 */
export async function evaluateVerificationEvidence(params: {
  evidence: VerificationEvidence | undefined;
  expectedCaseIds: readonly string[];
  accuracyRows: ReadonlyArray<{ caseId: string; passed: boolean }>;
  nestedAccuracyPassed: boolean | undefined;
  nestedFailedCaseIds: readonly string[];
  artifactPath: string | undefined;
  cleanDir: string;
  cleanSourceDir: string;
  manifestSha256: string;
  requireRealEvidence: boolean;
  buildOk: boolean;
  verifyRan: boolean;
  verifyFailed: boolean;
  sanitizerFailed: boolean;
  plan: ExecutionPlan | undefined;
}): Promise<EvidenceGateOutcome> {
  const {
    evidence,
    expectedCaseIds,
    accuracyRows,
    nestedAccuracyPassed,
    nestedFailedCaseIds,
    artifactPath,
    cleanDir,
    cleanSourceDir,
    manifestSha256,
    requireRealEvidence,
    buildOk,
    verifyRan,
    verifyFailed,
    sanitizerFailed,
    plan,
  } = params;
  const gates: RejectionGate[] = [];
  let toolFailureReason: string | undefined;
  const rejectEvidence = (reason: string): void => {
    gates.push('verification_evidence');
    toolFailureReason = toolFailureReason ?? reason;
  };
  const pythonPlan =
    plan !== undefined && plan.invocation.adapter === 'python-callable' ? plan : undefined;

  if (!verifyRan) {
    if (buildOk) {
      // The build succeeded but no independent verifier result was registered: missing
      // evidence must fail closed instead of silently passing every gate.
      gates.push('verification_evidence');
      toolFailureReason = 'build succeeded but no independent verify result was recorded';
    }
    return {
      additionalGates: gates,
      ...(toolFailureReason !== undefined ? { toolFailureReason } : {}),
    };
  }

  if (pythonPlan !== undefined) {
    const stages: Array<[string, CaseExecutionEvidence | undefined]> = [
      ['accuracy', evidence?.accuracy],
      ['sanitizer', evidence?.sanitizer],
      ['profiling', evidence?.profiling],
    ];
    const fingerprints = new Set<string>();
    for (const [role, stage] of stages) {
      if (stage === undefined) {
        continue;
      }
      if (
        stage.invocationAdapter !== undefined &&
        stage.invocationAdapter !== 'python-callable'
      ) {
        rejectEvidence(`${role} evidence reports adapter "${stage.invocationAdapter}" but the frozen plan is python-callable`);
      }
      if (stage.artifactKind !== undefined && stage.artifactKind !== 'python-source') {
        rejectEvidence(`${role} evidence binds artifact kind "${stage.artifactKind}" but the frozen plan seals python-source`);
      }
      if (stage.backendId !== undefined && stage.backendId !== pythonPlan.language.id) {
        rejectEvidence(`${role} evidence reports backend "${stage.backendId}" but the frozen plan selects "${pythonPlan.language.id}"`);
      }
      if (
        stage.runtimeFingerprint !== undefined &&
        stage.runtimeFingerprint.trim().length === 0
      ) {
        rejectEvidence(`${role} evidence reports an empty runtime fingerprint`);
      }
      if (requireRealEvidence) {
        if (stage.invocationAdapter === undefined) {
          rejectEvidence(`${role} evidence is missing the invocation adapter`);
        }
        if (stage.artifactKind === undefined) {
          rejectEvidence(`${role} evidence is missing the artifact kind`);
        }
        if (stage.backendId === undefined) {
          rejectEvidence(`${role} evidence is missing the backend id`);
        }
        if (stage.runtimeFingerprint === undefined || stage.runtimeFingerprint.trim().length === 0) {
          rejectEvidence(`${role} evidence is missing the runtime fingerprint`);
        }
      }
      if (stage.runtimeFingerprint !== undefined) {
        fingerprints.add(stage.runtimeFingerprint);
      }
    }
    if (fingerprints.size > 1) {
      rejectEvidence(
        `verification stages report inconsistent runtime fingerprints [${[...fingerprints].join(', ')}]`,
      );
    }
  } else {
    const normalCandidates = [
      await sha256OfFile(path.join(cleanDir, '.multiops-runner', 'driver', 'build', 'libmultiops_op.so')),
      await sha256OfFile(artifactPath),
    ].filter((sha): sha is string => sha !== undefined);
    const sanitizerCandidates = [
      await sha256OfFile(
        path.join(cleanDir, '.multiops-runner', 'driver', 'build_san', 'libmultiops_op.so'),
      ),
    ].filter((sha): sha is string => sha !== undefined);
    const compareSha = (
      bound: string | undefined,
      candidates: readonly string[],
      role: string,
    ): void => {
      if (bound === undefined) {
        if (requireRealEvidence) {
          rejectEvidence(`${role} evidence is missing the artifact SHA-256`);
        }
        return;
      }
      if (candidates.length > 0 && !candidates.includes(bound)) {
        rejectEvidence(`${role} artifact SHA-256 does not match the runner-built artifact`);
      }
    };
    compareSha(evidence?.accuracy?.artifactSha256, normalCandidates, 'accuracy');
    compareSha(evidence?.sanitizer?.artifactSha256, sanitizerCandidates, 'sanitizer');
    compareSha(evidence?.profiling?.artifactSha256, normalCandidates, 'profiling');
    if (requireRealEvidence && normalCandidates.length === 0) {
      rejectEvidence('no runner-built binary is available to re-check');
    }
    if (requireRealEvidence && sanitizerCandidates.length === 0) {
      rejectEvidence('no runner-built sanitizer binary is available to re-check');
    }
    if (requireRealEvidence) {
      const artifactFiles: Array<[string, string]> = [
        ['normal', path.join(cleanDir, '.multiops-runner', 'driver', 'build', 'libmultiops_op.so')],
        [
          'sanitizer',
          path.join(cleanDir, '.multiops-runner', 'driver', 'build_san', 'libmultiops_op.so'),
        ],
      ];
      for (const [role, target] of artifactFiles) {
        if ((await fileSize(target)) === 0) {
          rejectEvidence(`${role} built artifact is zero bytes`);
        }
      }
    }
  }
  if (
    requireRealEvidence &&
    [
      evidence?.accuracy?.manifestSha256,
      evidence?.sanitizer?.manifestSha256,
      evidence?.profiling?.manifestSha256,
    ].some((sha) => sha === undefined)
  ) {
    gates.push('verification_evidence');
    toolFailureReason =
      toolFailureReason ?? 'verification evidence is missing a frozen manifest SHA-256 for a stage';
  }
  if (
    pythonPlan === undefined &&
    requireRealEvidence &&
    [
      evidence?.accuracy?.artifactSha256,
      evidence?.sanitizer?.artifactSha256,
      evidence?.profiling?.artifactSha256,
    ].some((sha) => sha === undefined)
  ) {
    gates.push('verification_evidence');
    toolFailureReason =
      toolFailureReason ?? 'verification evidence is missing an artifact SHA-256 for a stage';
  }
  const stageDevices: Array<[string, string | undefined]> = [
    ['accuracy', evidence?.accuracy?.device],
    ['sanitizer', evidence?.sanitizer?.device],
    ['profiling', evidence?.profiling?.device],
  ];
  if (requireRealEvidence) {
    for (const [role, reportedDevice] of stageDevices) {
      if (
        reportedDevice === undefined ||
        reportedDevice.trim().length === 0 ||
        /^cpu$/i.test(reportedDevice.trim())
      ) {
        gates.push('verification_evidence');
        toolFailureReason =
          toolFailureReason ??
          `${role} evidence reports device "${reportedDevice ?? 'missing'}" instead of a real NPU`;
      }
    }
  }

  const abiVersions = [
    evidence?.accuracy?.abiVersion,
    evidence?.sanitizer?.abiVersion,
    evidence?.profiling?.abiVersion,
  ];
  if (pythonPlan !== undefined && abiVersions.some((v) => v !== undefined)) {
    rejectEvidence('python-callable evidence must not bind an Ascend C ABI version');
  } else if (
    pythonPlan === undefined &&
    requireRealEvidence &&
    abiVersions.some((v) => v === undefined)
  ) {
    gates.push('verification_evidence');
    toolFailureReason = toolFailureReason ?? 'verification evidence is missing the actual ABI version';
  } else {
    const present = abiVersions.filter((v): v is number => v !== undefined);
    if (present.some((v) => v !== 1 && v !== 2)) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ??
        `verification evidence reports unknown ABI version(s) [${present.join(',')}]`;
    } else if (present.length > 0 && new Set(present).size > 1) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ?? `verification evidence mixes ABI versions [${present.join(',')}]`;
    }
  }

  if (requireRealEvidence) {
    const stageSourceShas: Array<[string, string | undefined]> = [
      ['accuracy', evidence?.accuracy?.sourceSha256],
      ['sanitizer', evidence?.sanitizer?.sourceSha256],
      ['profiling', evidence?.profiling?.sourceSha256],
    ];
    const boundSourceSha =
      evidence?.accuracy?.sourceSha256 ??
      evidence?.sanitizer?.sourceSha256 ??
      evidence?.profiling?.sourceSha256;
    const actualSourceSha =
      pythonPlan !== undefined
        ? await computePythonSourceSha256(cleanSourceDir)
        : await computeSourceSetSha256(cleanSourceDir);
    const presentSourceShas = stageSourceShas.filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    );
    if (boundSourceSha === undefined) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ?? 'verification evidence is missing the source set SHA-256';
    } else if (actualSourceSha === undefined) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ?? 'candidate sources are missing or unreadable; source identity cannot be verified';
    } else {
      if (boundSourceSha !== actualSourceSha) {
        gates.push('verification_evidence');
        toolFailureReason = toolFailureReason ?? 'source set SHA-256 does not match the checked-out candidate';
      }
      if (new Set(presentSourceShas.map(([, sha]) => sha)).size > 1) {
        gates.push('verification_evidence');
        toolFailureReason =
          toolFailureReason ??
          `verification stages report inconsistent source SHA-256 values [${presentSourceShas
            .map(([role, sha]) => `${role}=${sha}`)
            .join(', ')}]`;
      }
    }
  }
  if (
    requireRealEvidence &&
    [
      evidence?.accuracy?.manifestSha256,
      evidence?.sanitizer?.manifestSha256,
      evidence?.profiling?.manifestSha256,
    ].some((sha) => sha !== undefined && sha !== manifestSha256)
  ) {
    gates.push('verification_evidence');
    toolFailureReason = toolFailureReason ?? 'verification evidence does not match the frozen manifest SHA-256';
  }

  const accuracy = evidence?.accuracy;
  if (accuracy === undefined) {
    gates.push('verification_evidence');
    toolFailureReason = toolFailureReason ?? 'full verify produced no accuracy evidence';
  } else {
    if (accuracy.status !== 'passed' && !(accuracy.status === 'failed' && verifyFailed)) {
      gates.push('verification_evidence');
      // `failed` means the driver completed and the candidate is wrong; `unavailable` and
      // `skipped` mean the evidence itself is untrustworthy (tooling fault).
      if (accuracy.status === 'unavailable' || accuracy.status === 'skipped') {
        toolFailureReason =
          toolFailureReason ??
          `accuracy evidence status is ${accuracy.status}${
            accuracy.failureReason !== undefined ? ` (${accuracy.failureReason})` : ''
          }`;
      }
    }
    if (accuracy.exitCode !== 0) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ?? `accuracy driver exited with code ${accuracy.exitCode}`;
    }
    const diff = diffExecutedCaseIds(expectedCaseIds, accuracy.executedCaseIds);
    if (!diff.ok) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ??
        `executed case set does not equal the frozen case set (missing=[${diff.missing.join(
          ',',
        )}], unexpected=[${diff.unexpected.join(',')}], duplicate=[${diff.duplicates.join(',')}], executed=${
          accuracy.executedCaseIds.length
        })`;
    }
    // Declared execution and the real result rows must agree one-for-one, and the row
    // pass/fail pattern must match the overall verdict and failedCaseIds.
    const rowIds = accuracyRows.map((row) => row.caseId);
    const rowDiff = diffExecutedCaseIds(expectedCaseIds, rowIds);
    if (!rowDiff.ok || rowIds.length !== expectedCaseIds.length) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ??
        `accuracy result rows do not cover the frozen case set (rows=${rowIds.length}, expected=${expectedCaseIds.length})`;
    }
    const failedRows = accuracyRows.filter((row) => !row.passed).map((row) => row.caseId);
    const failedDeclared = [...(accuracy.failedCaseIds ?? [])].sort();
    const failedActual = [...failedRows].sort();
    // Derive the verdict from the result rows independently of any upstream status flag:
    // a "passed" status alongside failing rows is contradictory evidence and must not pass.
    if (
      accuracyRows.length === expectedCaseIds.length &&
      accuracyRows.length > 0 &&
      (accuracy.status === 'passed') !== (failedRows.length === 0)
    ) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ??
        `accuracy status "${accuracy.status}" contradicts its result rows (failedRows=[${failedActual.join(',')}])`;
    }
    const verdictContradiction =
      accuracy.passed !== undefined &&
      ((accuracy.passed && failedRows.length > 0) ||
        (!accuracy.passed && failedRows.length === 0) ||
        failedDeclared.join(',') !== failedActual.join(','));
    if (verdictContradiction) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ??
        `accuracy per-case results contradict the overall verdict (passed=${accuracy.passed}, failedRows=[${failedActual.join(',')}], declaredFailed=[${failedDeclared.join(',')}])`;
    }
    const nestedConsistent =
      accuracy.passed === nestedAccuracyPassed &&
      [...(accuracy.failedCaseIds ?? [])].sort().join(',') === [...nestedFailedCaseIds].sort().join(',');
    if (requireRealEvidence) {
      if (accuracy.passed === undefined) {
        gates.push('verification_evidence');
        toolFailureReason = toolFailureReason ?? 'accuracy evidence is missing its overall verdict';
      } else if (!nestedConsistent) {
        gates.push('verification_evidence');
        toolFailureReason =
          toolFailureReason ?? 'accuracy evidence verdict/failedCaseIds contradict the real verification result';
      }
    }
    if (accuracy.toolFailure === true) {
      gates.push('verification_evidence');
      toolFailureReason = toolFailureReason ?? accuracy.failureReason ?? 'accuracy tooling failure';
    }
  }

  const sanitizer = evidence?.sanitizer;
  if (sanitizer === undefined) {
    gates.push('verification_evidence');
    toolFailureReason = toolFailureReason ?? 'full verify produced no sanitizer evidence';
  } else {
    // A plan that declares the sanitizer unavailable waives the run, but only when the
    // evidence itself reports `not_applicable` with matching applicability and no tooling fault.
    const sanitizerWaived =
      sanitizer.status === 'not_applicable' &&
      sanitizer.applicability === 'unavailable' &&
      plan?.sanitizer.mode === 'unavailable' &&
      sanitizer.toolFailure !== true;
    if (sanitizerWaived) {
      if (
        sanitizer.completedSummary === undefined ||
        sanitizer.completedSummary.trim().length === 0
      ) {
        rejectEvidence('waived sanitizer evidence lacks the reason it was not applicable');
      }
    } else {
      if (sanitizer.status !== 'passed' && !(sanitizer.status === 'failed' && sanitizerFailed)) {
        gates.push('verification_evidence');
        if (
          sanitizer.status === 'unavailable' ||
          sanitizer.status === 'skipped' ||
          sanitizer.status === 'not_applicable'
        ) {
          toolFailureReason =
            toolFailureReason ??
            `sanitizer evidence status is ${sanitizer.status}${
              sanitizer.failureReason !== undefined ? ` (${sanitizer.failureReason})` : ''
            }`;
        }
      }
      if (sanitizer.exitCode !== 0 && sanitizer.status !== 'failed') {
        gates.push('verification_evidence');
        toolFailureReason =
          toolFailureReason ?? `sanitizer exited with code ${sanitizer.exitCode}`;
      }
      if (sanitizer.completedSummary === undefined || sanitizer.completedSummary.trim().length === 0) {
        gates.push('verification_evidence');
        toolFailureReason =
          toolFailureReason ?? 'sanitizer evidence lacks a recognized completion summary';
      }
      const sanDiff = diffExecutedCaseIds(expectedCaseIds, sanitizer.executedCaseIds);
      if (!sanDiff.ok) {
        gates.push('verification_evidence');
        toolFailureReason =
          toolFailureReason ??
          `sanitizer did not execute the full frozen case set (missing=[${sanDiff.missing.join(',')}], unexpected=[${sanDiff.unexpected.join(',')}])`;
      }
    }
    if (sanitizer.toolFailure === true) {
      gates.push('verification_evidence');
      toolFailureReason = toolFailureReason ?? sanitizer.failureReason ?? 'sanitizer tooling failure';
    }
    if (sanitizer.status === 'passed' && sanitizerFailed) {
      gates.push('verification_evidence');
      toolFailureReason =
        toolFailureReason ??
        'sanitizer evidence claims success but the independent verify result reported a sanitizer failure';
    }
  }

  return { additionalGates: gates, ...(toolFailureReason !== undefined ? { toolFailureReason } : {}) };
}

function evaluateProfilingEvidence(
  deterministicResult: CleanBuildVerifyResult,
  expectedCaseIds: readonly string[],
  requireRealEvidence: boolean,
): { gates: RejectionGate[]; reason?: string } {
  const profiling = deterministicResult.verificationEvidence?.profiling;
  const profile = deterministicResult.profile;
  if (profile === undefined) {
    return { gates: ['profiling'], reason: 'no profile result' };
  }
  if (profile.ok !== true || profile.toolFailure !== undefined) {
    return {
      gates: ['profiling'],
      reason: profile.toolFailure?.reason ?? 'profile result is not ok',
    };
  }
  if (profiling === undefined) {
    return { gates: ['profiling'], reason: 'missing profiling evidence' };
  }
  if (profiling.status !== 'passed' || !profiling.validMeasurements) {
    return {
      gates: ['profiling'],
      reason: profiling.failureReason ?? 'profiling evidence is not a valid measurement',
    };
  }
  if (profiling.exitCode !== 0) {
    return { gates: ['profiling'], reason: `msprof exited with code ${profiling.exitCode}` };
  }
  const coverage = diffExecutedCaseIds(expectedCaseIds, profiling.measuredCaseIds);
  if (!coverage.ok) {
    return {
      gates: ['profiling'],
      reason: `profiling did not measure the full frozen case set (missing=[${coverage.missing.join(
        ',',
      )}])`,
    };
  }
  if (requireRealEvidence && profiling.device === undefined) {
    return { gates: ['profiling'], reason: 'profiling evidence is missing the device identity' };
  }
  return { gates: [] };
}

async function collectAuditSourceFiles(rootDir: string): Promise<CandidateSourceFile[]> {
  const collected: CandidateSourceFile[] = [];

  const walk = async (currentDir: string): Promise<void> => {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const absPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if (!SKIP_AUDIT_DIRS.has(entry.name)) {
          await walk(absPath);
        }
        continue;
      }
      if (entry.isFile()) {
        const relPath = path.relative(rootDir, absPath).replaceAll('\\', '/');
        const content = await fs.readFile(absPath, 'utf8');
        collected.push({ relPath, content });
      }
    }
  };

  await walk(rootDir);
  return collected;
}

function resolveDefaultEnvironment(
  meteredToolchain: MeteredToolchainService,
  input: VerifyCandidateInput,
): EnvironmentFingerprint {
  if (input.environment !== undefined) {
    return EnvironmentFingerprintSchema.parse(input.environment);
  }
  const isMock = meteredToolchain.port.kind === 'mock';
  return EnvironmentFingerprintSchema.parse({
    osPlatform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cannVersion: isMock ? 'mock-cann-8.5.0' : '8.5.0',
    npuDeviceName: isMock ? 'Mock-Ascend-910B' : 'Ascend-NPU',
    pPeakOpsPerSec: input.pPeakOpsPerSec ?? DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC,
    bPeakBytesPerSec: input.bPeakBytesPerSec ?? DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC,
    isMockToolchain: isMock,
  });
}

function buildDeterministicFindings(
  result: CleanBuildVerifyResult,
  extraBuildNote?: string,
): RejectionDiagnostic['deterministicFindings'] {
  const findings: RejectionDiagnostic['deterministicFindings'] = {};

  if (!result.build.ok) {
    const diagLines = result.build.diagnostics.map(
      (d) =>
        `${d.file}${d.line !== undefined ? `:${d.line}` : ''}: [${d.code ?? d.severity}] ${d.message}`,
    );
    findings.buildErrorSummary =
      diagLines.length > 0 ? diagLines.join('\n') : result.build.rawLog;
  } else if (extraBuildNote !== undefined) {
    findings.buildErrorSummary = extraBuildNote;
  }

  const accuracy = result.verify?.accuracy;
  if (accuracy) {
    if (accuracy.failedCaseIds.length > 0) {
      findings.failedTestCaseIds = [...accuracy.failedCaseIds];
    }
    if (Number.isFinite(accuracy.worstMaxRelError)) {
      findings.maxRelError = accuracy.worstMaxRelError;
    }
    if (Number.isFinite(accuracy.worstMaxAbsError)) {
      findings.maxAbsError = accuracy.worstMaxAbsError;
    }
    if (Number.isFinite(accuracy.worstRmse)) {
      findings.rmse = accuracy.worstRmse;
    }
    const worstSignedEb = accuracy.cases.reduce<number | undefined>((worst, c) => {
      if (!Number.isFinite(c.errorBalance)) {
        return worst;
      }
      if (worst === undefined || Math.abs(c.errorBalance) > Math.abs(worst)) {
        return c.errorBalance;
      }
      return worst;
    }, undefined);
    if (worstSignedEb !== undefined && Number.isFinite(worstSignedEb)) {
      findings.errorBalance = worstSignedEb;
    }
    const hasNonFinite = accuracy.cases.some((c) => c.hasNanOrInf);
    if (hasNonFinite && findings.buildErrorSummary === undefined) {
      findings.buildErrorSummary = 'Double-golden verification detected NaN or Inf output values';
    }
  }

  const sanitizer = result.verify?.sanitizer;
  if (sanitizer && (!sanitizer.zeroError || !sanitizer.passed)) {
    const formattedIssues = sanitizer.issues.map(
      (issue) =>
        `[${issue.kind}] ${issue.sourceLocation ? `${issue.sourceLocation}: ` : ''}${issue.message}`,
    );
    if (formattedIssues.length > 0) {
      findings.sanitizerIssues = formattedIssues;
    } else if (sanitizer.rawSummary) {
      findings.sanitizerIssues = [sanitizer.rawSummary];
    }
  }

  const medianLatency = result.profile?.profiling.medianLatencyUs;
  if (medianLatency !== undefined && Number.isFinite(medianLatency) && medianLatency > 0) {
    findings.measuredLatencyUs = medianLatency;
  }

  return findings;
}

function evaluateDeliveryTarget(
  contract: FrozenSpecContract,
  result: CleanBuildVerifyResult,
): boolean {
  if (contract.deliveryMode.kind !== 'explicit_target') {
    return true;
  }
  if (!result.profile) {
    // No valid measurement: skip target evaluation entirely. The `profiling` gate rejects
    // the delivery; a missing measurement must never be reported as a missed target.
    return true;
  }
  // Never compare an explicit target against a profile that did not produce a valid
  // measurement; the `profiling` gate rejects it separately.
  if (result.profile.ok !== true || result.profile.toolFailure !== undefined) {
    return true;
  }
  const { targetSpeedup, targetLatencyUs } = contract.deliveryMode;
  const speedupOk =
    targetSpeedup === undefined || result.profile.roofline.speedup >= targetSpeedup;
  // Compare against the manifest's explicit primary case where the runner recorded it.
  const primaryLatencyUs =
    result.profile.primaryShapeLatencyUs ?? result.profile.profiling.medianLatencyUs;
  const latencyOk = targetLatencyUs === undefined || primaryLatencyUs <= targetLatencyUs;
  return speedupOk && latencyOk;
}

function isStage3RagActive(enableRag: boolean, ragPort?: Stage3RagPort): ragPort is Stage3RagPort {
  if (!enableRag || !ragPort) {
    return false;
  }
  if (typeof ragPort.isEnabled === 'function' && !ragPort.isEnabled()) {
    return false;
  }
  if (ragPort.enabled === false) {
    return false;
  }
  return true;
}

function classifyStage3Failure(
  failedGates: readonly RejectionGate[],
  deterministicResult: CleanBuildVerifyResult,
): { failureClass: FailureClass; bottleneckType: PrimaryBottleneck } {
  if (failedGates.includes('clean_build')) {
    return { failureClass: 'compile_error', bottleneckType: 'balanced' };
  }
  if (failedGates.includes('ms_sanitizer')) {
    return { failureClass: 'memory_violation', bottleneckType: 'memory_gm_ub' };
  }
  if (failedGates.includes('double_golden')) {
    const accuracy = deterministicResult.verify?.accuracy;
    const hasNonFinite = accuracy?.cases.some((c) => c.hasNanOrInf) ?? false;
    const largeDrift =
      hasNonFinite ||
      (accuracy !== undefined &&
        (accuracy.worstRmse > 0.05 || accuracy.worstAbsErrorBalance > 0.01));
    return {
      failureClass: largeDrift ? 'systematic_accuracy' : 'near_miss_accuracy',
      bottleneckType: 'compute_vector',
    };
  }
  if (failedGates.includes('semantic_audit')) {
    return { failureClass: 'audit_rejected', bottleneckType: 'balanced' };
  }
  if (failedGates.includes('verification_evidence')) {
    return { failureClass: 'timeout', bottleneckType: 'balanced' };
  }
  if (failedGates.includes('profiling')) {
    return {
      failureClass: 'perf_regression',
      bottleneckType: deterministicResult.profile?.profiling.primaryBottleneck ?? 'memory_gm_ub',
    };
  }
  return {
    failureClass: 'perf_regression',
    bottleneckType:
      deterministicResult.profile?.profiling.primaryBottleneck ?? 'memory_gm_ub',
  };
}

function buildStage3RejectionAntiPattern(params: {
  contract: FrozenSpecContract;
  attempt: number;
  candidateRef: string;
  environment: EnvironmentFingerprint;
  rejectionDiagnostic: RejectionDiagnostic;
  deterministicResult: CleanBuildVerifyResult;
}): AntiPatternDraft {
  const { contract, attempt, candidateRef, environment, rejectionDiagnostic, deterministicResult } =
    params;
  const { failedGates, deterministicFindings, semanticAuditFindings } = rejectionDiagnostic;
  const { failureClass, bottleneckType } = classifyStage3Failure(
    failedGates,
    deterministicResult,
  );

  const symptomParts: string[] = [];
  const rootCauseParts: string[] = [];
  const remediationParts: string[] = [];

  if (failedGates.includes('clean_build')) {
    const summary = deterministicFindings.buildErrorSummary ?? 'Clean build or artifact check failed';
    symptomParts.push(`[clean_build] ${summary}`);
    rootCauseParts.push(`Clean build failed in isolated Stage 3 environment: ${summary}`);
    remediationParts.push(
      'Fix Ascend C compilation/linking errors, verify TilingData 8B/32B alignment and bisheng target flags without relying on ccache or dirty artifacts.',
    );
  }

  if (failedGates.includes('ms_sanitizer')) {
    const issues =
      deterministicFindings.sanitizerIssues?.join('; ') ?? 'msSanitizer reported memory/race errors';
    symptomParts.push(`[ms_sanitizer] ${issues}`);
    rootCauseParts.push(`msSanitizer detected NPU memory/sync hazard: ${issues}`);
    remediationParts.push(
      'Enforce 32B UB alignment, use DataCopyPad for non-aligned tail blocks, verify uint64_t GM offsets, pair AllocTensor/FreeTensor, and isolate multi-core output writes.',
    );
  }

  if (failedGates.includes('double_golden')) {
    const failedIds = deterministicFindings.failedTestCaseIds?.join(', ') || 'unknown';
    symptomParts.push(
      `[double_golden] Failed cases=[${failedIds}], maxRelError=${deterministicFindings.maxRelError ?? 'N/A'}, rmse=${deterministicFindings.rmse ?? 'N/A'}, errorBalance=${deterministicFindings.errorBalance ?? 'N/A'}`,
    );
    rootCauseParts.push(
      'Double-golden precision check failed (likely FP16/BF16 accumulation truncation, unzeroed tail padding, or NaN/Inf overflow).',
    );
    remediationParts.push(
      'Cast FP16/BF16 inputs to FP32 in UB before reduction/exp/div, pre-fill tail padding with reduction neutral elements, and validate boundary/tail shapes.',
    );
  }

  if (failedGates.includes('semantic_audit')) {
    const violations =
      semanticAuditFindings?.violations
        .map((v) => `[${v.rule}] ${v.file}: ${v.explanation}`)
        .join('; ') ?? 'Agent3 semantic audit rejected candidate';
    symptomParts.push(`[semantic_audit] ${violations}`);
    rootCauseParts.push(`Read-only cross-model semantic audit violation(s): ${violations}`);
    remediationParts.push(
      'Implement full custom Ascend C kernel + HostTiling logic without high-level API bypasses (aclnn*/torch_npu) or shape hardcoding.',
    );
  }

  if (failedGates.includes('perf_target')) {
    const latency = deterministicFindings.measuredLatencyUs ?? 'N/A';
    symptomParts.push(`[perf_target] Measured latency ${latency}us missed explicit delivery target`);
    rootCauseParts.push(
      `Performance target unmet on ${environment.npuDeviceName} (primaryBottleneck=${deterministicResult.profile?.profiling.primaryBottleneck ?? 'unknown'}).`,
    );
    remediationParts.push(
      'Enable BUFFER_NUM=2 double buffering, enlarge UB tile utilization safely, eliminate redundant GM round-trips, and optimize CV-Overlap.',
    );
  }

  if (failedGates.includes('profiling')) {
    symptomParts.push(
      '[profiling] Profiling produced no valid measurement (missing profile, non-zero msprof or empty op_summary CSV)',
    );
    rootCauseParts.push(
      'Candidate profiling could not produce a trustworthy stream/msprof measurement for the frozen cases.',
    );
    remediationParts.push(
      'Ensure the kernel builds without sanitizer-only artifacts, stabilise stream synchronisation, and re-profile with a valid op_summary CSV.',
    );
  }

  if (failedGates.includes('verification_evidence')) {
    symptomParts.push(
      '[verification_evidence] Independent verify evidence is incomplete or contradicts the frozen case set',
    );
    rootCauseParts.push(
      'Accuracy/sanitizer evidence was missing, skipped, failed to execute, or reported a case set that differs from the frozen manifest.',
    );
    remediationParts.push(
      'Re-run the independent verifier, ensure every frozen case executes exactly once with exit code 0 and attach the sanitizer completion summary.',
    );
  }

  const effectiveBottleneck =
    bottleneckType === 'compute_vector' && contract.theoreticalCost.dominantUnit === 'cube'
      ? 'compute_cube'
      : bottleneckType;

  return AntiPatternDraftSchema.parse({
    taskId: contract.taskId,
    branchId: `stage3-attempt-${attempt}`,
    ...(contract.operatorCategory !== undefined
      ? { operatorCategory: contract.operatorCategory }
      : {}),
    bottleneckType: effectiveBottleneck,
    failureClass,
    targetSoc: environment.npuDeviceName,
    cannVersion: environment.cannVersion,
    remediation: remediationParts.join(' '),
    symptom: symptomParts.join(' | '),
    attemptedChange: `Stage 3 verification attempt #${attempt} on candidate ${candidateRef} (${contract.operatorName})`,
    rootCause: rootCauseParts.join(' | '),
    tags: Array.from(
      new Set([
        'stage3_rejection',
        contract.operatorName,
        failureClass,
        environment.npuDeviceName,
        ...failedGates,
      ]),
    ),
  });
}

/**
 * Independent Stage 3 verification orchestrator enforcing:
 * 1. Frozen spec physical integrity & SHA-256 manifest verification;
 * 2. Isolated clean-checkout + clean-build + double-golden + msSanitizer + stream timing;
 * 3. Read-only cross-model semantic audit (Agent3);
 * 4. Reproducible delivery packaging or structured Payload 4 `RejectionDiagnostic`.
 */
export class Stage3VerificationRunner {
  private readonly gitWorkspace: Stage2GitWorkspace;
  private readonly meteredToolchain: MeteredToolchainService;
  private readonly harnesses?: Pick<AgentHarnessRegistry, 'resolveForRole'>;
  private readonly verifierHarness?: AgentHarnessInstance;
  private readonly auditOnDeterministicFailure: boolean;
  private readonly ragPort?: Stage3RagPort;
  private readonly enableRag: boolean;

  constructor(deps: Stage3VerificationRunnerDeps) {
    if (!deps.verifierHarness && !deps.harnesses) {
      throw new Error(
        'Stage3VerificationRunner requires either `harnesses` or `verifierHarness`',
      );
    }
    this.gitWorkspace = deps.gitWorkspace;
    this.meteredToolchain = deps.meteredToolchain;
    this.harnesses = deps.harnesses;
    this.verifierHarness = deps.verifierHarness;
    this.auditOnDeterministicFailure = deps.auditOnDeterministicFailure ?? false;
    this.ragPort = deps.ragPort;
    this.enableRag = deps.enableRag ?? true;
  }

  private resolveAuditHarness(): AgentHarnessInstance {
    if (this.verifierHarness) {
      return this.verifierHarness;
    }
    if (!this.harnesses) {
      throw new Error('No AgentHarnessRegistry configured for stage3_verify');
    }
    return this.harnesses.resolveForRole('stage3_verify');
  }

  async verifyCandidate(input: VerifyCandidateInput): Promise<Stage3VerificationResult> {
    if (!Number.isInteger(input.attempt) || input.attempt < 1) {
      throw new RangeError(`Verification attempt must be a positive integer, got ${input.attempt}`);
    }
    throwIfAborted(input.signal);

    const frozenDir = path.resolve(input.frozenDir);
    const stage3Dir = path.resolve(input.stage3Dir);
    const deliveryDir = path.resolve(input.deliveryDir);
    const verifyOpts =
      input.expectedManifestSha256 !== undefined
        ? { expectedManifestSha256: input.expectedManifestSha256 }
        : undefined;

    // Step 1: Physical Integrity Gate (fail immediately if frozen/ was tampered with)
    const integrity = await verifyFrozenIntegrity(frozenDir, verifyOpts);
    if (!integrity.ok) {
      throw new FrozenIntegrityError(frozenDir, integrity.violations);
    }
    const frozenContract = await loadFrozenSpec(frozenDir, verifyOpts);
    const manifestSha256 = integrity.manifestSha256 ?? frozenContract.frozenFiles.manifestSha256;

    throwIfAborted(input.signal);

    // Step 2: Deterministic Independent Clean-Build Gate
    // Keep cleanSourceDir and cleanBuildDir strictly separate so runCleanBuildVerification
    // wiping cleanBuildDir never deletes the checked-out cleanSourceDir.
    await fs.mkdir(stage3Dir, { recursive: true });
    const cleanSourceDir = path.join(stage3Dir, `clean-source-${input.attempt}`);
    const cleanBuildDir = path.join(stage3Dir, `clean-build-${input.attempt}`);

    await this.gitWorkspace.checkoutCandidateToCleanDir(input.candidateRef, cleanSourceDir);

    const deterministicResult = await this.meteredToolchain.runCleanBuildVerification(
      {
        cleanDir: cleanBuildDir,
        sourceDir: cleanSourceDir,
        contract: frozenContract,
        frozenDirPath: frozenDir,
        expectedManifestSha256: manifestSha256,
        baselineLatencyUs: input.baselineLatencyUs,
        firstCandidateLatencyUs: input.firstCandidateLatencyUs,
        pPeakOpsPerSec: input.pPeakOpsPerSec,
        bPeakBytesPerSec: input.bPeakBytesPerSec,
        warmupRuns: input.warmupRuns,
        repeatRuns: input.repeatRuns,
        // Clean build + double-golden + sanitizer + bench share one operation deadline;
        // on a contended remote NPU the default 300s is routinely not enough.
        timeoutMs: input.buildTimeoutMs ?? 900_000,
        signal: input.signal,
      },
      `stage3-clean-build:${frozenContract.taskId}:attempt-${input.attempt}`,
    );

    if (!deterministicResult.manifestVerified) {
      throw new FrozenIntegrityError(frozenDir, [
        {
          kind: 'manifest_hash_mismatch',
          relPath: 'manifest.sha256',
          message: 'Toolchain clean-build manifest verification failed',
        },
      ]);
    }

    const failedGates = new Set<RejectionGate>(deterministicResult.failedGates);
    // Upstream `perf_target` is discarded; Stage 3 recomputes it only from profile evidence
    // it has independently accepted, so a broken profile cannot masquerade as a missed target.
    failedGates.delete('perf_target');
    // `perf_target` is only evaluated after the profile evidence itself has been verified
    // (see below); a missing or invalid measurement must not masquerade as a missed target.
    let perfTargetMet = true;

    // Bind Stage 3 to the frozen case set independently of the toolchain.
    let expectedCaseIds: string[];
    try {
      const rawCases = JSON.parse(
        await fs.readFile(
          path.join(frozenDir, frozenContract.frozenFiles.testCasesRelPath),
          'utf8',
        ),
      ) as unknown;
      expectedCaseIds = buildCaseManifest(rawCases, frozenContract).cases.map((c) => c.caseId);
    } catch (err) {
      throw new FrozenIntegrityError(frozenDir, [
        {
          kind: 'missing_file',
          relPath: frozenContract.frozenFiles.testCasesRelPath,
          message: `Stage 3 could not parse the frozen verification case manifest: ${
            err instanceof Error ? err.message : String(err)
          }`,
        },
      ]);
    }

    let extraBuildNote: string | undefined;
    let buildArtifactReadable = deterministicResult.build.ok;
    if (deterministicResult.build.ok && deterministicResult.build.artifactPath !== undefined) {
      buildArtifactReadable = await isReadableFile(deterministicResult.build.artifactPath);
      if (!buildArtifactReadable) {
        failedGates.add('clean_build');
        extraBuildNote = `Build reported success, but artifact "${deterministicResult.build.artifactPath}" is missing or unreadable`;
      }
    }

    const requireRealEvidence = this.meteredToolchain.port.kind === 'real-cann';
    const deterministicFailedBeforeEvidence = failedGates.size > 0;
    const evidenceOutcome = await evaluateVerificationEvidence({
      evidence: deterministicResult.verificationEvidence,
      expectedCaseIds,
      accuracyRows: deterministicResult.verify?.accuracy.cases.map((c) => ({ caseId: c.caseId, passed: c.passed })) ?? [],
      nestedAccuracyPassed: deterministicResult.verify?.accuracy.passed,
      nestedFailedCaseIds: deterministicResult.verify?.accuracy.failedCaseIds ?? [],
      artifactPath: deterministicResult.build.artifactPath,
      cleanDir: deterministicResult.cleanDir,
      cleanSourceDir,
      manifestSha256,
      requireRealEvidence,
      buildOk: deterministicResult.build.ok,
      verifyRan: deterministicResult.verify !== undefined,
      verifyFailed: failedGates.has('double_golden'),
      sanitizerFailed: failedGates.has('ms_sanitizer'),
      plan: frozenContract.executionPlan,
    });
    for (const gate of evidenceOutcome.additionalGates) {
      failedGates.add(gate);
    }
    // Profiling is a hard gate for every delivery mode. It is only evaluated when the
    // build/accuracy/sanitizer gates did not already short-circuit the profile step.
    if (!deterministicFailedBeforeEvidence) {
      const profilingOutcome = evaluateProfilingEvidence(
        deterministicResult,
        expectedCaseIds,
        requireRealEvidence,
      );
      for (const gate of profilingOutcome.gates) {
        failedGates.add(gate);
      }
    }
    // Only after build/accuracy/sanitizer/profile evidence all pass do we evaluate an
    // explicit delivery target.
    if (failedGates.size === 0) {
      perfTargetMet = evaluateDeliveryTarget(frozenContract, deterministicResult);
      if (!perfTargetMet) {
        failedGates.add('perf_target');
      }
    } else {
      perfTargetMet = false;
    }

    const normalizedDeterministicResult: CleanBuildVerifyResult = {
      ...deterministicResult,
      perfTargetMet,
      passed: failedGates.size === 0 && deterministicResult.manifestVerified,
      failedGates: Array.from(failedGates).filter(
        (gate): gate is Exclude<RejectionGate, 'semantic_audit' | 'verification_evidence'> =>
          gate !== 'semantic_audit' && gate !== 'verification_evidence',
      ),
    };

    // Step 3: Independent Cross-Model Semantic Audit (Agent3, strictly read-only)
    const environment = resolveDefaultEnvironment(this.meteredToolchain, input);
    const effectiveEnableRag = input.enableRag ?? this.enableRag;
    const effectiveRagPort = input.ragPort ?? this.ragPort;
    const ragActive = isStage3RagActive(effectiveEnableRag, effectiveRagPort);

    let semanticAudit: SemanticAuditVerdict | undefined;
    let semanticAuditFindings: SemanticAuditFindings | undefined;
    let semanticAuditRawText = '';

    const shouldRunSemanticAudit =
      buildArtifactReadable && (failedGates.size === 0 || this.auditOnDeterministicFailure);

    if (shouldRunSemanticAudit) {
      throwIfAborted(input.signal);
      const sourceFiles = await collectAuditSourceFiles(cleanSourceDir);
      const auditHarness = this.resolveAuditHarness();
      const abortController = new AbortController();
      const forwardAbort = () => abortController.abort(input.signal?.reason);
      if (input.signal) {
        input.signal.addEventListener('abort', forwardAbort, { once: true });
      }

      const dtypes = Array.from(
        new Set([
          ...frozenContract.inputs.map((i) => i.dtype),
          ...frozenContract.outputs.map((o) => o.dtype),
        ]),
      );
      const [ragStaticSpecs, ragAntiPatterns] = ragActive
        ? await Promise.all([
            effectiveRagPort.queryStaticSpecs
              ? effectiveRagPort
                  .queryStaticSpecs({
                    queryText: `${frozenContract.operatorName} ${frozenContract.operatorCategory ?? ''} ${environment.npuDeviceName} 高层API绕过 aclnn 同步 SetFlag WaitFlag FP32累加 尾块`,
                    ...(frozenContract.operatorCategory !== undefined
                      ? { operatorCategory: frozenContract.operatorCategory }
                      : {}),
                    ...(dtypes.length > 0 ? { dtypes } : {}),
                    topK: 4,
                  })
                  .catch(() => [] as readonly RagSnippet[])
              : Promise.resolve([] as readonly RagSnippet[]),
            effectiveRagPort.queryAntiPatterns
              ? effectiveRagPort
                  .queryAntiPatterns({
                    queryText: `${frozenContract.operatorName} ${frozenContract.operatorCategory ?? ''} ${environment.npuDeviceName} aclnn torch_npu 高层API绕过 同步缺失 精度降级 越界`,
                    operatorName: frozenContract.operatorName,
                    ...(frozenContract.operatorCategory !== undefined
                      ? { operatorCategory: frozenContract.operatorCategory }
                      : {}),
                    targetSoc: environment.npuDeviceName,
                    cannVersion: environment.cannVersion,
                    topK: 4,
                    includeAntiPatterns: true,
                  })
                  .catch(() => [] as readonly RagSnippet[])
              : Promise.resolve([] as readonly RagSnippet[]),
          ])
        : [[] as readonly RagSnippet[], [] as readonly RagSnippet[]];

      try {
        const envelope: AgentTaskEnvelope = {
          dispatchId: `stage3-${frozenContract.taskId}-attempt-${input.attempt}-${randomUUID().slice(0, 8)}`,
          role: 'stage3_verify',
          workingDirectory: cleanSourceDir,
          readOnlyPaths: [cleanSourceDir, frozenDir, cleanBuildDir],
          permissionMode: 'read_only',
          ...(input.auditModelOverride !== undefined
            ? { modelOverride: input.auditModelOverride }
            : {}),
          staticBriefMarkdown: buildStage3StaticAuditBrief(),
          perTurnPrompt: buildStage3AuditPrompt({
            attempt: input.attempt,
            candidateRef: input.candidateRef,
            cleanSourceDir,
            frozenDir,
            contract: frozenContract,
            sourceFiles,
            deterministicResult: normalizedDeterministicResult,
            ragStaticSpecs,
            ragAntiPatterns,
          }),
          mcpEndpoints: [],
          outputSchema: SemanticAuditVerdictSchema,
          ...(input.auditTimeoutMs !== undefined ? { timeoutMs: input.auditTimeoutMs } : {}),
          abortSignal: abortController.signal,
        };

        const preparedEnvelope =
          input.prepareAuditEnvelope !== undefined
            ? await input.prepareAuditEnvelope(envelope, auditHarness)
            : envelope;
        const session = await auditHarness.execute<SemanticAuditVerdict>(preparedEnvelope);
        const execResult = await session.result;
        // A completed audit that finishes after the merged deadline must not be accepted.
        throwIfAborted(input.signal);
        semanticAuditRawText = execResult.outputText;

        if (execResult.status !== 'completed') {
          throwIfAborted(input.signal);
          // Timeout / harness or service failure is a tooling fault: reject delivery, but do
          // not fabricate a semantic rejection or learn it as a candidate anti-pattern.
          failedGates.add('verification_evidence');
        } else {
          semanticAudit = parseSemanticAuditVerdict(
            execResult.structuredOutput,
            execResult.outputText,
          );
          semanticAuditFindings = toSemanticAuditFindings(semanticAudit);
          if (semanticAudit.verdict === 'reject') {
            failedGates.add('semantic_audit');
          }
        }
      } catch (err) {
        if (input.signal?.aborted) {
          throw err;
        }
        // Service/parse errors are tool failures, not evidence of a candidate defect.
        failedGates.add('verification_evidence');
      } finally {
        if (input.signal) {
          input.signal.removeEventListener('abort', forwardAbort);
        }
      }
    }

    // Step 4: Final Decision & Payload / Delivery Output
    if (failedGates.size === 0 && semanticAudit !== undefined && semanticAudit.verdict === 'pass') {
      // Package into an attempt-local staging directory. The workflow publishes it to
      // `delivery/` only after the final deadline/interrupt checks pass.
      const stagedDeliveryDir = path.join(stage3Dir, `delivery-staging-${input.attempt}`);
      await fs.rm(stagedDeliveryDir, { recursive: true, force: true });
      const packaged = await packageDeliveryBundle({
        deliveryDir: stagedDeliveryDir,
        cleanSourceDir,
        frozenDir,
        contract: frozenContract,
        manifestSha256,
        attempt: input.attempt,
        candidateRef: input.candidateRef,
        deterministicResult: normalizedDeterministicResult,
        semanticAudit,
        environment,
      });

      const metrics = CandidateMetricsSchema.parse({
        accuracyPassed: normalizedDeterministicResult.verify?.accuracy.passed ?? false,
        sanitizerZeroError: normalizedDeterministicResult.verify?.sanitizer.zeroError ?? false,
        medianLatencyUs: normalizedDeterministicResult.profile?.profiling.medianLatencyUs,
        speedupVsBase: normalizedDeterministicResult.profile?.roofline.speedup,
        gainVsFirst: normalizedDeterministicResult.profile?.roofline.gainOpt,
        etaHw: normalizedDeterministicResult.profile?.roofline.etaHw,
        roofline: normalizedDeterministicResult.profile?.roofline,
        profiling: normalizedDeterministicResult.profile?.profiling,
      });

      return {
        passed: true,
        attempt: input.attempt,
        candidateRef: input.candidateRef,
        cleanSourceDir,
        cleanBuildDir,
        deliveryDir: packaged.deliveryDir,
        stagedDeliveryDir,
        reportPath: packaged.reportPath,
        report: packaged.report,
        metrics,
        manifestSha256,
      };
    }

    const rawReportRef = path.join(stage3Dir, `report-${input.attempt}.log`);
    const rawReportSections = [
      normalizedDeterministicResult.rawReport,
      semanticAudit !== undefined
        ? `\n[Agent3 Semantic Audit]\n${JSON.stringify(semanticAudit, null, 2)}`
        : semanticAuditRawText.length > 0
          ? `\n[Agent3 Raw Output]\n${semanticAuditRawText}`
          : '',
    ];
    await writeFileAtomic(rawReportRef, rawReportSections.join('\n').trimEnd() + '\n');

    const rejectionDiagnostic = RejectionDiagnosticSchema.parse({
      attempt: input.attempt,
      candidateRef: input.candidateRef,
      failedGates: Array.from(failedGates),
      deterministicFindings: buildDeterministicFindings(normalizedDeterministicResult, extraBuildNote),
      ...(semanticAuditFindings !== undefined ? { semanticAuditFindings } : {}),
      ...(deterministicResult.verificationEvidence !== undefined
        ? { verificationEvidence: deterministicResult.verificationEvidence }
        : {}),
      rawReportRef,
    });

    const rejectionPath = path.join(stage3Dir, `rejection-${input.attempt}.json`);
    await writeJsonAtomic(rejectionPath, rejectionDiagnostic);

    // Only candidate-caused problems are learned as anti-patterns. Tooling failures
    // (startup errors, missing sanitizer summary, missing msprof CSV, non-zero tool exit,
    // missing evidence) still reject delivery but must never pollute the knowledge base.
    const observedEvidence = deterministicResult.verificationEvidence;
    const buildSource = deterministicResult.build.failureSource ?? deterministicResult.failureSource;
    const verifySource = deterministicResult.verify?.failureSource;
    const candidateCaused =
      (failedGates.has('clean_build') &&
        deterministicResult.build.ok === false &&
        buildSource === 'candidate') ||
      (failedGates.has('double_golden') &&
        verifySource === 'candidate' &&
        observedEvidence?.accuracy?.toolFailure !== true) ||
      (failedGates.has('ms_sanitizer') &&
        verifySource === 'candidate' &&
        observedEvidence?.sanitizer?.toolFailure !== true) ||
      failedGates.has('semantic_audit') ||
      failedGates.has('perf_target');
    const antiPatternDraft =
      ragActive && effectiveRagPort.recordAntiPattern && candidateCaused
        ? buildStage3RejectionAntiPattern({
            contract: frozenContract,
            attempt: input.attempt,
            candidateRef: input.candidateRef,
            environment,
            rejectionDiagnostic,
            deterministicResult: normalizedDeterministicResult,
          })
        : undefined;

    return {
      passed: false,
      attempt: input.attempt,
      candidateRef: input.candidateRef,
      cleanSourceDir,
      cleanBuildDir,
      rejectionPath,
      rawReportRef,
      rejectionDiagnostic,
      manifestSha256,
      ...(antiPatternDraft !== undefined ? { antiPatternDraft } : {}),
    };
  }
}
