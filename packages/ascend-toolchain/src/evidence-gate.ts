import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AccuracyResultSchema,
  DeliveryModeSchema,
  EnvironmentFingerprintSchema,
  ProfilingBottleneckSummarySchema,
  RooflineMetricsSchema,
  SanitizerResultSchema,
  SemanticAuditVerdictSchema,
  TimingEvidenceSchema,
  VerificationEvidenceSchema,
  type CaseExecutionEvidence,
  type ExecutionPlan,
  type RejectionGate,
  type VerificationEvidence,
} from '@multiops/contracts';
import { z } from 'zod';
import { diffExecutedCaseIds } from './case-manifest.js';
import { computePythonSourceSha256 } from './python-invocation.js';
import { computeSourceSetSha256 } from './runner-driver.js';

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

export const VERIFICATION_REPORT_FILENAME = 'verification_report.json';

export const VerificationReportSchema = z.object({
  schemaVersion: z.literal('1.0'),
  taskId: z.string().min(1),
  operatorName: z.string().min(1),
  attempt: z.number().int().positive(),
  candidateRef: z.string().min(1),
  verifiedAt: z.string().datetime(),
  manifestSha256: z.string().min(1),
  deliveryMode: DeliveryModeSchema,
  perfTargetMet: z.boolean(),
  environment: EnvironmentFingerprintSchema,
  cleanBuild: z.object({
    passed: z.boolean(),
    durationMs: z.number().nonnegative(),
    artifactRelPath: z.string().optional(),
    diagnosticsCount: z.number().int().nonnegative(),
  }),
  accuracy: AccuracyResultSchema,
  sanitizer: SanitizerResultSchema,
  streamTiming: z.object({
    warmupRuns: z.number().int().nonnegative(),
    repeatRuns: z.number().int().positive(),
    samplesUs: z.array(z.number().positive()),
    medianLatencyUs: z.number().positive(),
  }),
  profiling: ProfilingBottleneckSummarySchema,
  roofline: RooflineMetricsSchema,
  timing: TimingEvidenceSchema.optional(),
  semanticAudit: SemanticAuditVerdictSchema,
  verificationEvidence: VerificationEvidenceSchema.optional(),
  deliveredFiles: z.array(z.string().min(1)),
});

export type VerificationReport = z.infer<typeof VerificationReportSchema>;
