import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ExecutionPlan,
  VerificationEvidence,
} from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computePythonSourceSha256,
  computeSourceSetSha256,
  evaluateVerificationEvidence,
  type EvidenceGateOutcome,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const EXPECTED_CASES = ['c0', 'c1'];
const MANIFEST_SHA = 'a'.repeat(64);

const PYTHON_PLAN: ExecutionPlan = {
  planVersion: 1,
  language: { id: 'tilelang', revision: '0.1.4' },
  invocation: { adapter: 'python-callable', protocolVersion: 1, entryPoint: 'vector_add' },
  sanitizer: { mode: 'unavailable', capabilityRevision: 'none', reason: 'no sanitizer adapter' },
  sealing: { mode: 'source-bundle' },
};

interface Fixture {
  cleanDir: string;
  cleanSourceDir: string;
  artifactPath: string;
  artifactSha: string;
  sourceSha: string;
}

async function createFixture(options: { python?: boolean; zeroByteSanitizer?: boolean } = {}): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-evidence-gate-'));
  tempDirs.push(root);
  const cleanDir = path.join(root, 'clean');
  const cleanSourceDir = path.join(root, 'source');
  await fs.mkdir(path.join(cleanSourceDir, 'op_kernel'), { recursive: true });
  const sourceFile = options.python ? 'vector_add.py' : 'vector_add.cpp';
  await fs.writeFile(path.join(cleanSourceDir, 'op_kernel', sourceFile), '// candidate\n', 'utf8');

  const artifactBytes = 'FAKE_ELF';
  const artifactDir = path.join(cleanDir, '.multiops-runner', 'driver', 'build');
  const sanitizerDir = path.join(cleanDir, '.multiops-runner', 'driver', 'build_san');
  await fs.mkdir(artifactDir, { recursive: true });
  await fs.mkdir(sanitizerDir, { recursive: true });
  await fs.writeFile(path.join(artifactDir, 'libmultiops_op.so'), artifactBytes, 'utf8');
  await fs.writeFile(
    path.join(sanitizerDir, 'libmultiops_op.so'),
    options.zeroByteSanitizer ? Buffer.alloc(0) : artifactBytes,
    'utf8',
  );
  const artifactPath = path.join(root, 'libfake.so');
  await fs.writeFile(artifactPath, artifactBytes, 'utf8');

  const artifactSha = createHash('sha256').update(artifactBytes).digest('hex');
  const sourceSha =
    (options.python
      ? await computePythonSourceSha256(cleanSourceDir)
      : await computeSourceSetSha256(cleanSourceDir)) ?? 'missing-source-sha';
  return { cleanDir, cleanSourceDir, artifactPath, artifactSha, sourceSha };
}

function legacyEvidence(fx: Fixture): VerificationEvidence {
  const common = {
    status: 'passed' as const,
    expectedCaseIds: EXPECTED_CASES,
    executedCaseIds: EXPECTED_CASES,
    exitCode: 0,
    device: 'npu:0',
    abiVersion: 2,
    artifactSha256: fx.artifactSha,
    sourceSha256: fx.sourceSha,
    manifestSha256: MANIFEST_SHA,
  };
  return {
    schemaVersion: '1.0',
    accuracy: { ...common, passed: true, failedCaseIds: [] },
    sanitizer: {
      ...common,
      completedSummary: 'Sanitizer finished. No error detected.',
    },
    profiling: { ...common, validMeasurements: true, measuredCaseIds: EXPECTED_CASES },
  };
}

function pythonEvidence(fx: Fixture): VerificationEvidence {
  const common = {
    expectedCaseIds: EXPECTED_CASES,
    exitCode: 0,
    device: 'npu:0',
    sourceSha256: fx.sourceSha,
    manifestSha256: MANIFEST_SHA,
    backendId: 'tilelang',
    invocationAdapter: 'python-callable',
    artifactKind: 'python-source',
    runtimeFingerprint: 'tilelang:deadbeef',
  };
  return {
    schemaVersion: '1.0',
    accuracy: {
      ...common,
      status: 'passed',
      executedCaseIds: EXPECTED_CASES,
      passed: true,
      failedCaseIds: [],
    },
    sanitizer: {
      ...common,
      status: 'not_applicable',
      executedCaseIds: [],
      applicability: 'unavailable',
      completedSummary: 'not applicable: no sanitizer adapter',
    },
    profiling: {
      ...common,
      status: 'passed',
      executedCaseIds: EXPECTED_CASES,
      validMeasurements: true,
      measuredCaseIds: EXPECTED_CASES,
    },
  };
}

async function evaluate(
  fx: Fixture,
  options: {
    evidence?: VerificationEvidence | undefined;
    accuracyRows?: Array<{ caseId: string; passed: boolean }>;
    requireRealEvidence?: boolean;
    verifyRan?: boolean;
    buildOk?: boolean;
    plan?: ExecutionPlan;
  } = {},
): Promise<EvidenceGateOutcome> {
  return evaluateVerificationEvidence({
    evidence: options.evidence,
    expectedCaseIds: EXPECTED_CASES,
    accuracyRows:
      options.accuracyRows ?? EXPECTED_CASES.map((caseId) => ({ caseId, passed: true })),
    nestedAccuracyPassed: true,
    nestedFailedCaseIds: [],
    artifactPath: fx.artifactPath,
    cleanDir: fx.cleanDir,
    cleanSourceDir: fx.cleanSourceDir,
    manifestSha256: MANIFEST_SHA,
    requireRealEvidence: options.requireRealEvidence ?? false,
    buildOk: options.buildOk ?? true,
    verifyRan: options.verifyRan ?? true,
    verifyFailed: false,
    sanitizerFailed: false,
    plan: options.plan,
  });
}

describe('evaluateVerificationEvidence', () => {
  it('fails closed when build succeeded but no independent verify result was recorded', async () => {
    const fx = await createFixture();
    const outcome = await evaluate(fx, { verifyRan: false });
    expect(outcome.additionalGates).toEqual(['verification_evidence']);
    expect(outcome.toolFailureReason).toContain('no independent verify result');
  });

  it('passes complete legacy evidence', async () => {
    const fx = await createFixture();
    const outcome = await evaluate(fx, { evidence: legacyEvidence(fx) });
    expect(outcome.additionalGates).toEqual([]);
    expect(outcome.toolFailureReason).toBeUndefined();
  });

  it('rejects an executed case set that differs from the frozen manifest', async () => {
    const fx = await createFixture();
    const base = legacyEvidence(fx);
    const outcome = await evaluate(fx, {
      evidence: { ...base, accuracy: { ...base.accuracy!, executedCaseIds: ['c0'] } },
    });
    expect(outcome.additionalGates).toContain('verification_evidence');
    expect(outcome.toolFailureReason).toContain('executed case set');
  });

  it('rejects an artifact fingerprint that does not match the built artifact', async () => {
    const fx = await createFixture();
    const base = legacyEvidence(fx);
    const outcome = await evaluate(fx, {
      evidence: { ...base, accuracy: { ...base.accuracy!, artifactSha256: 'deadbeef' } },
    });
    expect(outcome.additionalGates).toContain('verification_evidence');
    expect(outcome.toolFailureReason).toContain('artifact SHA-256');
  });

  it('rejects sanitizer evidence without a completion summary', async () => {
    const fx = await createFixture();
    const base = legacyEvidence(fx);
    const outcome = await evaluate(fx, {
      evidence: {
        ...base,
        sanitizer: { ...base.sanitizer!, completedSummary: undefined },
      },
    });
    expect(outcome.additionalGates).toContain('verification_evidence');
    expect(outcome.toolFailureReason).toContain('completion summary');
  });

  it('rejects accuracy rows that contradict the overall verdict', async () => {
    const fx = await createFixture();
    const outcome = await evaluate(fx, {
      evidence: legacyEvidence(fx),
      accuracyRows: [
        { caseId: 'c0', passed: false },
        { caseId: 'c1', passed: true },
      ],
    });
    expect(outcome.additionalGates).toContain('verification_evidence');
    expect(outcome.toolFailureReason).toContain('contradict');
  });

  it('rejects real evidence with CPU device, unknown ABI, source mismatch or zero-byte artifact', async () => {
    const fx = await createFixture();
    const base = legacyEvidence(fx);

    const cpu = await evaluate(fx, {
      evidence: { ...base, accuracy: { ...base.accuracy!, device: 'CPU' } },
      requireRealEvidence: true,
    });
    expect(cpu.additionalGates).toContain('verification_evidence');
    expect(cpu.toolFailureReason).toContain('instead of a real NPU');

    const abi = await evaluate(fx, {
      evidence: { ...base, accuracy: { ...base.accuracy!, abiVersion: 3 } },
      requireRealEvidence: true,
    });
    expect(abi.additionalGates).toContain('verification_evidence');
    expect(abi.toolFailureReason).toContain('unknown ABI version');

    const source = await evaluate(fx, {
      evidence: {
        ...base,
        accuracy: { ...base.accuracy!, sourceSha256: '0'.repeat(64) },
      },
      requireRealEvidence: true,
    });
    expect(source.additionalGates).toContain('verification_evidence');
    expect(source.toolFailureReason).toContain('source set SHA-256 does not match');

    const zeroFx = await createFixture({ zeroByteSanitizer: true });
    const zeroBase = legacyEvidence(zeroFx);
    const zero = await evaluate(zeroFx, {
      evidence: {
        ...zeroBase,
        sanitizer: {
          ...zeroBase.sanitizer!,
          artifactSha256: createHash('sha256').update('').digest('hex'),
        },
      },
      requireRealEvidence: true,
    });
    expect(zero.additionalGates).toContain('verification_evidence');
    expect(zero.toolFailureReason).toContain('zero bytes');
  });

  it('accepts python-callable evidence when source identity and runtime fingerprints agree with the plan', async () => {
    const fx = await createFixture({ python: true });
    const outcome = await evaluate(fx, {
      evidence: pythonEvidence(fx),
      requireRealEvidence: true,
      plan: PYTHON_PLAN,
    });
    expect(outcome.additionalGates).toEqual([]);
    expect(outcome.toolFailureReason).toBeUndefined();
  });

  it('rejects python-callable evidence bound to another backend or inconsistent fingerprints', async () => {
    const fx = await createFixture({ python: true });
    const base = pythonEvidence(fx);

    const backend = await evaluate(fx, {
      evidence: { ...base, accuracy: { ...base.accuracy!, backendId: 'ascendc' } },
      requireRealEvidence: true,
      plan: PYTHON_PLAN,
    });
    expect(backend.additionalGates).toContain('verification_evidence');
    expect(backend.toolFailureReason).toContain('backend');

    const fp = await evaluate(fx, {
      evidence: {
        ...base,
        sanitizer: { ...base.sanitizer!, runtimeFingerprint: 'tilelang:other' },
      },
      requireRealEvidence: true,
      plan: PYTHON_PLAN,
    });
    expect(fp.additionalGates).toContain('verification_evidence');
    expect(fp.toolFailureReason).toContain('inconsistent runtime fingerprints');

    const abi = await evaluate(fx, {
      evidence: { ...base, accuracy: { ...base.accuracy!, abiVersion: 2 } },
      requireRealEvidence: true,
      plan: PYTHON_PLAN,
    });
    expect(abi.additionalGates).toContain('verification_evidence');
    expect(abi.toolFailureReason).toContain('ABI version');
  });

  it('rejects not_applicable sanitizer evidence when the plan requires a sanitizer run', async () => {
    const fx = await createFixture({ python: true });
    const outcome = await evaluate(fx, {
      evidence: pythonEvidence(fx),
      requireRealEvidence: true,
      plan: {
        ...PYTHON_PLAN,
        sanitizer: { mode: 'required', capabilityRevision: 'v1' },
      },
    });
    expect(outcome.additionalGates).toContain('verification_evidence');
    expect(outcome.toolFailureReason).toContain('not_applicable');
  });
});
