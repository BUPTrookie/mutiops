import fs from 'node:fs/promises';
import path from 'node:path';
import type { CleanBuildVerifyResult } from '@multiops/ascend-toolchain';
import {
  AccuracyResultSchema,
  DeliveryModeSchema,
  EnvironmentFingerprintSchema,
  ProfilingBottleneckSummarySchema,
  RooflineMetricsSchema,
  SanitizerResultSchema,
  TimingEvidenceSchema,
  VerificationEvidenceSchema,
  type EnvironmentFingerprint,
  type FrozenSpecContract,
} from '@multiops/contracts';
import {
  MANIFEST_FILENAME,
  SPEC_CONTRACT_FILENAME,
  writeFileAtomic,
  writeJsonAtomic,
} from '@multiops/workspace-manager';
import { z } from 'zod';
import { SemanticAuditVerdictSchema, type SemanticAuditVerdict } from './audit-schema.js';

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

export interface PackageDeliveryBundleInput {
  deliveryDir: string;
  cleanSourceDir: string;
  frozenDir: string;
  contract: FrozenSpecContract;
  manifestSha256: string;
  attempt: number;
  candidateRef: string;
  deterministicResult: CleanBuildVerifyResult;
  semanticAudit: SemanticAuditVerdict;
  environment: EnvironmentFingerprint;
  verifiedAt?: string;
}

export interface PackageDeliveryBundleResult {
  deliveryDir: string;
  reportPath: string;
  report: VerificationReport;
}

const EXCLUDED_SOURCE_DIRS = new Set(['.git', 'build', 'dist', 'node_modules', '.ccache']);

function normalizePosixRel(baseDir: string, targetPath: string): string {
  return path.relative(baseDir, targetPath).replaceAll('\\', '/');
}

function toOsPath(baseDir: string, posixRelPath: string): string {
  const normalized = path.posix.normalize(posixRelPath.replaceAll('\\', '/'));
  if (
    normalized.length === 0 ||
    normalized === '.' ||
    normalized.startsWith('/') ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new Error(`Unsafe relative path in delivery bundle: "${posixRelPath}"`);
  }
  return path.join(baseDir, ...normalized.split('/'));
}

async function copyCleanSourceTree(
  srcDir: string,
  destDir: string,
  rootDestDir: string,
  deliveredFiles: string[],
): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink "${entry.name}" into delivery bundle`);
    }
    if (entry.isDirectory()) {
      if (EXCLUDED_SOURCE_DIRS.has(entry.name)) {
        continue;
      }
      await copyCleanSourceTree(
        path.join(srcDir, entry.name),
        path.join(destDir, entry.name),
        rootDestDir,
        deliveredFiles,
      );
      continue;
    }
    if (entry.isFile()) {
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);
      const content = await fs.readFile(srcPath);
      await writeFileAtomic(destPath, content);
      deliveredFiles.push(normalizePosixRel(rootDestDir, destPath));
    }
  }
}

async function copyFrozenArtifacts(
  frozenDir: string,
  destFrozenDir: string,
  rootDestDir: string,
  contract: FrozenSpecContract,
  deliveredFiles: string[],
): Promise<void> {
  const relFiles = Array.from(
    new Set([
      SPEC_CONTRACT_FILENAME,
      MANIFEST_FILENAME,
      contract.frozenFiles.goldenScriptRelPath,
      contract.frozenFiles.testCasesRelPath,
    ]),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const relPath of relFiles) {
    const srcPath = toOsPath(frozenDir, relPath);
    const destPath = toOsPath(destFrozenDir, relPath);
    const content = await fs.readFile(srcPath);
    await writeFileAtomic(destPath, content);
    deliveredFiles.push(normalizePosixRel(rootDestDir, destPath));
  }
}

/**
 * Package a verified, reproducible operator delivery bundle into `deliveryDir`
 * containing clean source files (`source/`), frozen spec & test cases (`frozen/`),
 * and `verification_report.json`.
 */
export async function packageDeliveryBundle(
  input: PackageDeliveryBundleInput,
): Promise<PackageDeliveryBundleResult> {
  const { deterministicResult } = input;
  if (!deterministicResult.verify || !deterministicResult.profile) {
    throw new Error(
      'Cannot package delivery bundle without verify and profile results from CleanBuildVerifyResult',
    );
  }

  const deliveryDir = path.resolve(input.deliveryDir);
  await fs.rm(deliveryDir, { recursive: true, force: true });
  await fs.mkdir(deliveryDir, { recursive: true });

  const deliveredFiles: string[] = [];
  const sourceDestDir = path.join(deliveryDir, 'source');
  const frozenDestDir = path.join(deliveryDir, 'frozen');

  await copyCleanSourceTree(input.cleanSourceDir, sourceDestDir, deliveryDir, deliveredFiles);
  await copyFrozenArtifacts(
    input.frozenDir,
    frozenDestDir,
    deliveryDir,
    input.contract,
    deliveredFiles,
  );

  deliveredFiles.push(VERIFICATION_REPORT_FILENAME);
  deliveredFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const artifactRelPath = deterministicResult.build.artifactPath
    ? normalizePosixRel(deterministicResult.cleanDir, deterministicResult.build.artifactPath)
    : undefined;

  const report = VerificationReportSchema.parse({
    schemaVersion: '1.0',
    taskId: input.contract.taskId,
    operatorName: input.contract.operatorName,
    attempt: input.attempt,
    candidateRef: input.candidateRef,
    verifiedAt: input.verifiedAt ?? new Date().toISOString(),
    manifestSha256: input.manifestSha256,
    deliveryMode: input.contract.deliveryMode,
    perfTargetMet: deterministicResult.perfTargetMet ?? true,
    environment: EnvironmentFingerprintSchema.parse(input.environment),
    cleanBuild: {
      passed: deterministicResult.build.ok,
      durationMs: deterministicResult.build.durationMs,
      ...(artifactRelPath !== undefined ? { artifactRelPath } : {}),
      diagnosticsCount: deterministicResult.build.diagnostics.length,
    },
    accuracy: deterministicResult.verify.accuracy,
    sanitizer: deterministicResult.verify.sanitizer,
    streamTiming: {
      warmupRuns: deterministicResult.profile.warmupRuns,
      repeatRuns: deterministicResult.profile.repeatRuns,
      samplesUs: deterministicResult.profile.samplesUs,
      medianLatencyUs: deterministicResult.profile.profiling.medianLatencyUs,
    },
    profiling: deterministicResult.profile.profiling,
    roofline: deterministicResult.profile.roofline,
    ...(deterministicResult.profile.timing !== undefined
      ? { timing: deterministicResult.profile.timing }
      : {}),
    semanticAudit: input.semanticAudit,
    ...(deterministicResult.verificationEvidence !== undefined
      ? { verificationEvidence: deterministicResult.verificationEvidence }
      : {}),
    deliveredFiles,
  });

  const reportPath = path.join(deliveryDir, VERIFICATION_REPORT_FILENAME);
  await writeJsonAtomic(reportPath, report);

  return {
    deliveryDir,
    reportPath,
    report,
  };
}
