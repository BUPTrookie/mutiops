import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  type FrozenSpecContract,
} from '@multiops/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildA5BenchMain,
  buildA5DoubleGoldenScript,
  buildA5KernelSource,
  buildA5MultiOpsAbiHeader,
  buildA5StreamSyncBenchScript,
  buildCaseManifest,
  computeRunnerDriverBuildKey,
  assembleRunnerDriver,
  diffExecutedCaseIds,
  mapDtypeToAbiCode,
  resolveRequestedCaseIds,
  selectSanitizerCaseIds,
  selectSmokeCases,
} from '../src/index.js';

function makeContract(overrides: Partial<FrozenSpecContract> = {}): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-manifest-001',
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    mathSpec: 'y = x * rsqrt(mean(x^2) + eps) * weight',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
      { name: 'weight', dtype: 'FP32', format: 'ND', targetShapes: [[1024]] },
    ],
    outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
    attributes: { eps: 1e-6 },
    theoreticalCost: { ops: 100_000, minBytes: 65_536, dominantUnit: 'vector' },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'abc123',
    },
    ...overrides,
  };
}

function extractEmbeddedManifest(script: string): unknown {
  const match = /MANIFEST = json\.loads\((("(?:[^"\\]|\\.)*"))\)/.exec(script);
  if (!match) {
    throw new Error('MANIFEST literal not found');
  }
  const literal = JSON.parse(match[1]!) as string;
  return JSON.parse(literal) as unknown;
}

function extractCppManifest(source: string): unknown {
  const match = /kEmbeddedManifestJson =\s*"((?:[^"\\]|\\.)*)"/.exec(source);
  if (!match) {
    throw new Error('kEmbeddedManifestJson literal not found');
  }
  const unescaped = JSON.parse(`"${match[1]!}"`) as string;
  return JSON.parse(unescaped) as unknown;
}

describe('frozen case manifest (G2)', () => {
  it('normalizes legacy inputShapes and new named records into one explicit manifest', () => {
    const contract = makeContract();
    const manifest = buildCaseManifest(
      {
        randomSeed: 42,
        cases: [
          {
            caseId: 'legacy_normal',
            category: 'normal',
            inputShapes: { x: [16, 1024], weight: [1024] },
            outputShapes: { y: [16, 1024] },
          },
          {
            caseId: 'explicit_tail',
            category: 'tail',
            inputs: [
              { name: 'x', shape: [7, 4099], dtype: 'FP16' },
              { name: 'weight', shape: [4099], dtype: 'FP32' },
            ],
            outputs: [{ name: 'y', shape: [7, 4099], dtype: 'FP16' }],
            inputDtypes: { x: 'FP16', weight: 'FP32' },
            outputDtypes: { y: 'FP16' },
            seed: 7,
          },
        ],
      },
      contract,
    );

    expect(manifest.schemaVersion).toBe('1.0');
    expect(manifest.randomSeed).toBe(42);
    expect(manifest.cases.map((c) => c.caseId)).toEqual(['legacy_normal', 'explicit_tail']);
    expect(manifest.primaryCaseId).toBe('legacy_normal');
    expect(manifest.tailCaseId).toBe('explicit_tail');

    const legacy = manifest.cases[0]!;
    expect(legacy.inputs[1]).toMatchObject({ name: 'weight', dtype: 'FP32', shape: [1024] });
    expect(legacy.outputs[0]).toMatchObject({ name: 'y', dtype: 'FP16', shape: [16, 1024] });

    // Mixed precision from the desktop RmsNorm template is preserved verbatim.
    expect(manifest.cases[1]!.inputs[0]!.dtype).toBe('FP16');
    expect(manifest.cases[1]!.inputs[1]!.dtype).toBe('FP32');
    expect(manifest.cases[1]!.outputs[0]!.dtype).toBe('FP16');
  });

  it('derives MatMul dynamic output shapes and rejects malformed manifests', () => {
    const matmulContract = makeContract({
      operatorName: 'MatMul',
      inputs: [
        { name: 'a', dtype: 'FP16', format: 'ND', targetShapes: [[2, 3, 64, 128]] },
        { name: 'b', dtype: 'FP16', format: 'ND', targetShapes: [[2, 3, 128, 256]] },
      ],
      outputs: [{ name: 'c', dtype: 'FP16', format: 'ND', targetShapes: [[64, 256]] }],
      attributes: {},
    });
    const manifest = buildCaseManifest(
      {
        cases: [
          {
            caseId: 'mm',
            category: 'normal',
            inputShapes: { a: [2, 3, 64, 128], b: [2, 3, 128, 256] },
            outputShapes: { c: [2, 3, 64, 256] },
          },
        ],
      },
      matmulContract,
    );
    expect(manifest.cases[0]!.outputs[0]!.shape).toEqual([2, 3, 64, 256]);

    expect(() =>
      buildCaseManifest({ cases: [{ caseId: 'dup', inputShapes: { x: [1] } }, { caseId: 'dup', inputShapes: { x: [1] } }] }, makeContract()),
    ).toThrow(/Duplicate frozen test caseId/);

    expect(() =>
      buildCaseManifest(
        { cases: [{ caseId: 'rank9', inputShapes: { x: [1, 1, 1, 1, 1, 1, 1, 1, 1] } }] },
        makeContract(),
      ),
    ).toThrow(/rank 9 exceeds/);

    expect(() =>
      buildCaseManifest(
        { cases: [{ caseId: 'zero', inputShapes: { x: [0, 4] } }] },
        makeContract(),
      ),
    ).toThrow(/positive integers/);

    expect(() =>
      buildCaseManifest(
        { cases: [{ caseId: 'overflow', inputShapes: { x: [99999999, 99999999] } }] },
        makeContract(),
      ),
    ).toThrow(/overflows safe integer range/);

    expect(() => buildCaseManifest({ cases: [] }, makeContract())).toThrow(/empty/);

    // FP64 is rejected for the device ABI; CPU golden may still use it internally.
    expect(() =>
      buildCaseManifest(
        { cases: [{ caseId: 'fp64', inputDtypes: { x: 'FP64' }, inputShapes: { x: [1, 4] } }] },
        makeContract(),
      ),
    ).toThrow(/FP64/);

    // Unimplemented non-ND layouts are rejected at admission instead of being reinterpreted.
    expect(() =>
      buildCaseManifest(
        {
          cases: [
            {
              caseId: 'nz',
              inputs: [
                { name: 'x', shape: [16, 16], dtype: 'FP16', layout: 'FRACTAL_NZ' },
                { name: 'weight', shape: [16], dtype: 'FP32' },
              ],
            },
          ],
        },
        makeContract(),
      ),
    ).toThrow(/not implemented by the ABI v2 device kernels/);

    expect(() =>
      buildCaseManifest(
        { cases: [{ caseId: 'bad', inputDtypes: { x: 'FLOAT128' }, inputShapes: { x: [1] } }] },
        makeContract(),
      ),
    ).toThrow(/Unsupported tensor dtype/);
  });

  it('selects primary/boundary/tail deterministically and fails on unknown requested case IDs', () => {
    const raw = {
      cases: [
        { caseId: 'main', category: 'normal', inputShapes: { x: [8, 8], weight: [8] } },
        { caseId: 'mid', category: 'normal', inputShapes: { x: [4, 8], weight: [8] } },
        {
          caseId: 'tail_dual',
          category: 'tail',
          description: 'boundary and tail in one case',
          inputShapes: { x: [3, 37], weight: [37] },
        },
        { caseId: 'edge_min', category: 'boundary', inputShapes: { x: [1, 1], weight: [1] } },
      ],
    };
    // Boundary and tail are evaluated independently: `tail_dual` satisfies both and is
    // not collapsed into a single class by an `else if`.
    expect(selectSanitizerCaseIds(raw)).toEqual(['main', 'tail_dual', 'mid']);

    const contract = makeContract();
    const manifest = buildCaseManifest(raw, contract);
    expect(resolveRequestedCaseIds(manifest, ['main', 'edge_min'])).toEqual(['main', 'edge_min']);
    expect(() => resolveRequestedCaseIds(manifest, ['does_not_exist'])).toThrow(
      /not present in the frozen case manifest/,
    );

    const smoke = selectSmokeCases(manifest, 2);
    expect(smoke.map((c) => c.caseId)).toEqual(['main', 'tail_dual']);
  });

  it('fails closed on missing, duplicate or extra executed case IDs', () => {
    expect(diffExecutedCaseIds(['a', 'b'], ['a', 'b'])).toMatchObject({ ok: true });
    expect(diffExecutedCaseIds(['a', 'b'], ['a'])).toMatchObject({ ok: false, missing: ['b'] });
    expect(diffExecutedCaseIds(['a', 'b'], ['a', 'b', 'c'])).toMatchObject({
      ok: false,
      unexpected: ['c'],
    });
    expect(diffExecutedCaseIds(['a', 'b'], ['a', 'a', 'b'])).toMatchObject({
      ok: false,
      duplicates: ['a'],
    });
    expect(diffExecutedCaseIds(['a'], [])).toMatchObject({ ok: false, missing: ['a'] });
  });

  it('preserves BF16 / BOOL / INT64 dtypes and supports a shorter secondary output', () => {
    const contract = makeContract({
      operatorName: 'WhereSelect',
      inputs: [
        { name: 'cond', dtype: 'BOOL', format: 'ND', targetShapes: [[16, 64]] },
        { name: 'x', dtype: 'BF16', format: 'ND', targetShapes: [[16, 64]] },
        { name: 'y', dtype: 'INT64', format: 'ND', targetShapes: [[16, 64]] },
      ],
      outputs: [
        { name: 'out', dtype: 'INT64', format: 'ND', targetShapes: [[16, 64]] },
        { name: 'aux', dtype: 'INT64', format: 'ND', targetShapes: [[16, 32]] },
      ],
      attributes: {},
    });
    const manifest = buildCaseManifest(
      {
        cases: [
          {
            caseId: 'mixed',
            category: 'boundary',
            inputShapes: { cond: [16, 64], x: [16, 64], y: [16, 64] },
            outputShapes: { out: [16, 64], aux: [16, 32] },
            inputDtypes: { cond: 'BOOL', x: 'BF16', y: 'INT64' },
            outputDtypes: { out: 'INT64', aux: 'INT64' },
          },
        ],
      },
      contract,
    );
    expect(manifest.cases[0]!.inputs.map((t) => t.dtype)).toEqual(['BOOL', 'BF16', 'INT64']);
    expect(manifest.cases[0]!.outputs.map((t) => t.shape)).toEqual([
      [16, 64],
      [16, 32],
    ]);

    const verifyScript = buildA5DoubleGoldenScript(contract, manifest);
    expect(verifyScript).toContain('Device ABI v2 does not support tensor dtype');
    expect(verifyScript).toContain('_is_integral_dtype(want_dtype)');
    // Both sides are moved to CPU and compared in the native dtype (no int64 cast).
    expect(verifyScript).toContain('.detach().cpu().reshape(-1)');
    expect(verifyScript).toContain('Integral comparison dtype mismatch');
    expect(verifyScript).not.toContain('.to(torch.int64).reshape(-1)');
    // A shorter secondary output is written with its own numel; only a longer one is rejected.
    const kernel = buildA5KernelSource(contract);
    expect(kernel).toContain('this->outCores[1]');
    expect(kernel).toContain('this->outStarts[1]');
    expect(kernel).toContain('outLen1');
  });

  it('embeds the exact same manifest in the Python verifier, Python benchmark and C++ bench_main', () => {
    const contract = makeContract();
    const manifest = buildCaseManifest(
      {
        cases: [
          { caseId: 'normal_0', category: 'normal', inputShapes: { x: [16, 1024], weight: [1024] } },
          { caseId: 'tail_1', category: 'tail', inputShapes: { x: [33, 4099], weight: [4099] } },
        ],
      },
      contract,
    );

    const verifyScript = buildA5DoubleGoldenScript(contract, manifest);
    const benchScript = buildA5StreamSyncBenchScript(contract, { warmupRuns: 1, repeatRuns: 2 }, manifest);
    const benchMain = buildA5BenchMain(contract, manifest);

    expect(extractEmbeddedManifest(verifyScript)).toEqual(manifest);
    expect(extractEmbeddedManifest(benchScript)).toEqual(manifest);
    expect(extractCppManifest(benchMain)).toEqual(manifest);

    // Python compares integer/bool exactly and validates the reference tensor contract.
    expect(verifyScript).toContain('_is_integral_dtype');
    expect(verifyScript).toContain('_check_tensor_contract');
    expect(verifyScript).toContain('MULTIOPS_EXECUTED_CASES=');
    expect(verifyScript).toContain('Reference output arity mismatch');

    // The isolated benchmark consumes only the explicit manifest and never opens the
    // golden reference; warmup/repeat are runtime CLI arguments.
    expect(verifyScript).toContain('_verify_frozen_manifest_entries');
    expect(benchScript).not.toContain('golden_reference');
    expect(benchScript).not.toContain('_verify_frozen_manifest_entries');
    expect(benchScript).not.toContain('_try_load_golden_fn');
    expect(benchScript).toContain('--warmup');
    expect(benchScript).toContain('--repeat');
    expect(benchScript).toContain('primaryCaseId');
  });

  it('generates a strict bench_main parser without silent default-case fallback', () => {
    const benchMain = buildA5BenchMain(makeContract());
    expect(benchMain).toContain('MULTIOPS_MAX_RANK');
    expect(benchMain).toContain('exceeds the ABI v2 maximum of 8');
    expect(benchMain).toContain('element count overflows int64');
    expect(benchMain).toContain('byte size overflows the address space');
    expect(benchMain).toContain('requested case id(s) not present in manifest');
    expect(benchMain).toContain('FP64 and unknown dtypes have no ABI v2 element width');
    expect(benchMain).toContain('--cases-file');
    expect(benchMain).toContain('--case-ids');
    expect(benchMain).toContain('kIsMatMul = false');
    expect(benchMain).not.toContain('make_default_case');
    // Each output is allocated with its own declared dtype and numel.
    expect(benchMain).toContain('tc.outputs[j]');
    expect(benchMain).toContain('multiops_dtype_size(spec.dtype)');
  });

  it('generates dav-c220-safe kernels with accurate reciprocal-sqrt reductions', () => {
    const rms = buildA5KernelSource(makeContract());
    const layerNorm = buildA5KernelSource(
      makeContract({
        operatorName: 'LayerNorm',
        inputs: [
          { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
          { name: 'gamma', dtype: 'FP32', format: 'ND', targetShapes: [[1024]] },
          { name: 'beta', dtype: 'FP32', format: 'ND', targetShapes: [[1024]] },
        ],
        outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
      }),
    );
    for (const kernel of [rms, layerNorm]) {
      // bisheng rejects floating<->unsigned casts inside aicore functions.
      expect(kernel).not.toContain('static_cast<float>(this->cols)');
      expect(kernel).toContain('static_cast<float>(static_cast<int64_t>(this->cols))');
      // Ascend C Rsqrt on dav-c220 showed ~1.5e-3 relative bias; Sqrt + scalar
      // reciprocal matched the FP64 golden to FP16 rounding on real hardware.
      expect(kernel).not.toContain('Rsqrt(sum32, sum32, 8)');
      expect(kernel).toContain('Sqrt(sum32, sum32, 8)');
    }
    expect(rms).toContain('1.0f / rmsVal');
    expect(layerNorm).toContain('1.0f / stdVal');
  });

  it('accepts float64 baseline outputs and surfaces contract mismatch reasons', () => {
    const verifyScript = buildA5DoubleGoldenScript(makeContract());
    expect(verifyScript).toContain('role in ("golden", "baseline")');
    expect(verifyScript).toContain('contract_mismatch_reason');
    expect(verifyScript).toContain('**({"error": contract_mismatch_reason} if contract_mismatch_reason else {})');
  });

  it('guards BF16 generic Add instantiation on dav-c220 (CANN 9.2 has no BF16 vadd)', () => {
    const vectorAdd = makeContract({
      operatorName: 'VectorAdd',
      operatorCategory: 'elementwise',
      mathSpec: 'z[i] = x[i] + y[i] for i in [0, n)',
      inputs: [
        { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
        { name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
      ],
      outputs: [{ name: 'z', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
      attributes: {},
    });
    const kernel = buildA5KernelSource(vectorAdd);
    expect(kernel).toContain('kGenericSemanticsImplemented = true');
    expect(kernel).toContain('__NPU_ARCH__ != 2201');
    expect(kernel).toContain('return -67; // BF16 Add is unavailable on dav-c220 (CANN 9.2)');
  });

  it('emits ABI admission guards and mixed-precision kernels', () => {
    const abiHeader = buildA5MultiOpsAbiHeader();
    expect(abiHeader).toContain('multiops_dtype_supported');
    expect(abiHeader).toContain('MULTIOPS_UB_BYTE_CAPACITY');
    expect(abiHeader).toContain('unsupported dtype: callers must reject before allocating');
    expect(mapDtypeToAbiCode('FP64')).toBe(-1);
    expect(mapDtypeToAbiCode('FP16')).toBe(0);

    const rms = buildA5KernelSource(makeContract());
    expect(rms).toContain('template <typename T, typename TW>');
    expect(rms).toContain('KernelRmsNorm<half, float>');
    expect(rms).toContain('weightDtype == 2');
    expect(rms).toContain('MULTIOPS_UB_BYTE_CAPACITY');

    const ln = buildA5KernelSource(
      makeContract({
        operatorName: 'LayerNorm',
        inputs: [
          { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[32, 768]] },
          { name: 'gamma', dtype: 'FP32', format: 'ND', targetShapes: [[768]] },
          { name: 'beta', dtype: 'FP32', format: 'ND', targetShapes: [[768]] },
        ],
        outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[32, 768]] }],
      }),
    );
    expect(ln).toContain('KernelLayerNorm<half, float>');
    expect(ln).toContain('affineDtype == 2');
    expect(ln).toContain('affineSeen');

    const matmul = buildA5KernelSource(
      makeContract({
        operatorName: 'MatMul',
        inputs: [
          { name: 'a', dtype: 'FP16', format: 'ND', targetShapes: [[64, 128]] },
          { name: 'b', dtype: 'FP16', format: 'ND', targetShapes: [[128, 256]] },
        ],
        outputs: [{ name: 'c', dtype: 'FP16', format: 'ND', targetShapes: [[64, 256]] }],
      }),
    );
    expect(matmul).toContain('k != kRight');
    expect(matmul).toContain('batchA != batchB');
    expect(matmul).toContain('a.shape[d] != b.shape[d]');
    expect(matmul).toContain('c.shape[c.ndim - 2] != m');

    const softmax = buildA5KernelSource(
      makeContract({
        operatorName: 'Softmax',
        inputs: [{ name: 'x', dtype: 'FP32', format: 'ND', targetShapes: [[16, 512]] }],
        outputs: [{ name: 'y', dtype: 'FP32', format: 'ND', targetShapes: [[16, 512]] }],
      }),
    );
    expect(softmax).toContain('multiops_desc_numel(y) != rows * cols');
    expect(softmax).toContain('multiops_find_json_value(attrs_json, "axis")');

    const flash = buildA5KernelSource(
      makeContract({
        operatorName: 'FlashAttention',
        inputs: [
          { name: 'q', dtype: 'FP16', format: 'ND', targetShapes: [[2, 4, 64, 64]] },
          { name: 'k', dtype: 'FP16', format: 'ND', targetShapes: [[2, 4, 64, 64]] },
          { name: 'v', dtype: 'FP16', format: 'ND', targetShapes: [[2, 4, 64, 64]] },
        ],
        outputs: [{ name: 'o', dtype: 'FP16', format: 'ND', targetShapes: [[2, 4, 64, 64]] }],
        attributes: { causal: false },
      }),
    );
    expect(flash).toContain('dk != d || dv != d');
    expect(flash).toContain('bhQ != bhK || bhQ != bhV');
    expect(flash).toContain('q.shape[idx] != k.shape[idx]');
    expect(flash).toContain('multiops_find_json_value(attrs_json, "causal") != nullptr');
    expect(flash).not.toContain('if (!causal)');

    const generic = buildA5KernelSource(
      makeContract({
        operatorName: 'SplitFuseOp',
        inputs: [
          { name: 'x', dtype: 'INT64', format: 'ND', targetShapes: [[8, 64]] },
          { name: 'm', dtype: 'INT64', format: 'ND', targetShapes: [[8, 64]] },
          { name: 'n', dtype: 'INT64', format: 'ND', targetShapes: [[8, 64]] },
        ],
        outputs: [
          { name: 'out0', dtype: 'INT64', format: 'ND', targetShapes: [[8, 64]] },
          { name: 'out1', dtype: 'INT64', format: 'ND', targetShapes: [[8, 32]] },
        ],
      }),
    );
    expect(generic).toContain('outLens[1]');
    expect(generic).toContain('kGenericSemanticsImplemented = false');
    expect(generic).toContain('_int32_kernel');
    expect(generic).toContain('dtype == 3');
    expect(generic).toContain('multiops_desc_numel(outputs[j]) > sourceLen');
    expect(generic).toContain('this->outCores[1]');
  });
});

describe('manifest name binding & merged attrs (recheck #5)', () => {
  it('binds named tensor records by name, not array position', () => {
    const contract = makeContract();
    const manifest = buildCaseManifest(
      {
        cases: [
          {
            caseId: 'reordered',
            category: 'normal',
            // Deliberately reversed order: [weight, x].
            inputs: [
              { name: 'weight', shape: [2048], dtype: 'FP32' },
              { name: 'x', shape: [8, 2048], dtype: 'FP16' },
            ],
          },
        ],
      },
      contract,
    );
    const inputs = manifest.cases[0]!.inputs;
    expect(inputs[0]).toMatchObject({ name: 'x', shape: [8, 2048], dtype: 'FP16' });
    expect(inputs[1]).toMatchObject({ name: 'weight', shape: [2048], dtype: 'FP32' });
  });

  it('rejects duplicate and unknown named tensors, and merges contract attrs with overrides', () => {
    const contract = makeContract({ attributes: { eps: 1e-6, axis: -1 } });
    expect(() =>
      buildCaseManifest(
        {
          cases: [
            {
              caseId: 'dup',
              inputs: [
                { name: 'x', shape: [1, 4] },
                { name: 'x', shape: [1, 4] },
                { name: 'weight', shape: [4] },
              ],
            },
          ],
        },
        contract,
      ),
    ).toThrow(/duplicate input tensor/);

    expect(() =>
      buildCaseManifest(
        {
          cases: [
            {
              caseId: 'unknown',
              inputs: [
                { name: 'x', shape: [1, 4] },
                { name: 'bias', shape: [4] },
              ],
            },
          ],
        },
        contract,
      ),
    ).toThrow(/unknown input tensor/);

    const merged = buildCaseManifest(
      {
        cases: [
          {
            caseId: 'attrs',
            inputShapes: { x: [1, 4], weight: [4] },
            attributesOverride: { eps: 1e-5 },
          },
        ],
      },
      contract,
    );
    expect(merged.cases[0]!.attrs).toEqual({ eps: 1e-5, axis: -1 });

    const benchMain = buildA5BenchMain(contract, merged);
    expect(benchMain).toContain('\\"eps\\":0.00001');
    expect(benchMain).toContain('\\"axis\\":-1');
  });
});

describe('runner-owned build tree isolation (recheck #1)', () => {
  it('copies only explicit kernel/header sources and never candidate CMake or bench', async () => {
    const fsmod = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmp = await fsmod.mkdtemp(path.join(os.tmpdir(), 'multiops-driver-'));
    try {
      const src = path.join(tmp, 'src');
      await fsmod.mkdir(path.join(src, 'op_kernel'), { recursive: true });
      await fsmod.mkdir(path.join(src, 'op_host'), { recursive: true });
      await fsmod.writeFile(path.join(src, 'op_kernel', 'vector_add.cpp'), '// kernel\n');
      await fsmod.writeFile(path.join(src, 'op_host', 'vector_add_tiling.h'), '// tiling\n');
      await fsmod.writeFile(path.join(src, 'op_host', 'multiops_abi.h'), '// candidate abi\n');
      await fsmod.writeFile(path.join(src, 'op_host', 'bench_main.cpp'), '// candidate bench\n');
      await fsmod.writeFile(path.join(src, 'CMakeLists.txt'), '# candidate cmake\n');
      await fsmod.writeFile(path.join(src, 'bench_main.cpp'), '// root candidate bench\n');

      const contract = makeContract();
      const manifest = buildCaseManifest(
        { cases: [{ caseId: 'c0', inputShapes: { x: [16, 1024], weight: [1024] } }] },
        contract,
      );
      const layout = await assembleRunnerDriver({
        workDir: tmp,
        sourceDir: src,
        contract,
        manifest,
      });
      const read = (rel: string) => fsmod.readFile(path.join(layout.absRoot, rel), 'utf8');
      expect(await read('op_kernel/vector_add.cpp')).toContain('// kernel');
      expect(await read('op_host/vector_add_tiling.h')).toContain('// tiling');
      // Runner owns the ABI header and bench; candidate versions are excluded.
      expect(await read('op_host/multiops_abi.h')).toContain('struct MultiOpsTensorDesc');
      expect(await read('op_host/multiops_abi.h')).not.toContain('// candidate abi');
      const cmake = await read('CMakeLists.txt');
      expect(cmake).toContain('multiops_runner_driver');
      expect(cmake).not.toContain('# candidate cmake');
      // Phase 1 uses a runner-owned placeholder; the candidate bench is never copied and
      // the ABI-specific harness is generated later by writeRunnerDriverArtifacts.
      expect(await read('bench_main.cpp')).toContain('int main()');
      await expect(read('op_host/bench_main.cpp')).rejects.toThrow();
      // A runner-generated worker is always present.
      expect(await read('verify_worker.py')).toContain('Isolated candidate worker');
    } finally {
      await fsmod.rm(tmp, { recursive: true, force: true });
    }
  });

  it('precomputes an immutable build key that covers generator and toolchain policy', () => {
    const base = {
      sourceSha256: 'source-sha',
      manifestSha256: 'manifest-sha',
      generatorVersion: '4',
      toolchainSignature: 'soc|arch|cann|bisheng|python|auto-abi',
    };
    const key = computeRunnerDriverBuildKey(base);
    expect(computeRunnerDriverBuildKey({ ...base })).toBe(key);
    expect(computeRunnerDriverBuildKey({ ...base, generatorVersion: '5' })).not.toBe(key);
    expect(
      computeRunnerDriverBuildKey({ ...base, toolchainSignature: `${base.toolchainSignature}|cann-9.4` }),
    ).not.toBe(key);
    expect(computeRunnerDriverBuildKey({ ...base, sourceSha256: 'other-source' })).not.toBe(key);
  });
});
