import { z } from 'zod';
import type { KernelLanguageDescriptor } from './types.js';

export const ascendcKernelLanguage: KernelLanguageDescriptor = {
  id: 'ascendc',
  displayName: 'Ascend C',
  revision: '1',
  description:
    'Native Ascend C / DaVinci kernel project built with CMake against the CANN toolchain (launch_op ABI .so).',
  invocation: {
    adapter: 'abi-so',
    protocolVersion: 2,
    entryPointTemplate: 'launch_op',
  },
  sanitizer: {
    mode: 'required',
    capabilityRevision: 'cann-msSanitizer-1',
  },
  sealing: {
    mode: 'abi-so',
    revision: 'abi-so-1',
  },
  layout: {
    kernelDir: 'op_kernel',
    sourceExtensions: ['.cpp', '.cc', '.cxx', '.c', '.h', '.hpp', '.hh', '.inc'],
    usesHostHeaders: true,
    usesCmake: true,
    primaryKernelFile: (operatorName) => {
      const snake = operatorName
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[^a-zA-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toLowerCase() || 'custom_op';
      return `op_kernel/${snake}_kernel.cpp`;
    },
  },
  runtimeProfileId: 'ascendc',
  prompts: {
    summary:
      'Implement a native Ascend C kernel (DaVinci AI Core) built through the project CMakeLists.txt and exposed via the `launch_op` ABI v2 shared library.',
    engineeringRules: [
      'Edit only Ascend C kernel sources under `op_kernel/` and host tiling headers under `op_host/` (excluding `op_host/multiops_abi.h` and `op_host/bench_main.cpp`, which are host-owned).',
      'Implement the `launch_op(num_inputs, inputs, num_outputs, outputs, attrs_json, stream)` ABI declared in `op_host/multiops_abi.h`; keep tensor descriptors and stream handling intact.',
      'Respect 32-byte UB alignment, explicit TQue/TBuf capacity budgets, FP32 accumulation for FP16/BF16 reductions, and clean tail-block masking.',
      'The host runs authoritative clean build, double-golden accuracy, msSanitizer and msprof timing after each turn.',
    ],
    fileHints: (operatorName) =>
      operatorName
        ? `- Primary Kernel Files: \`op_kernel/${toSnake(operatorName)}_kernel.cpp\` (tiling header: \`op_host/${toSnake(operatorName)}_tiling.h\`, bench harness: \`op_host/bench_main.cpp\`)`
        : '- Primary Kernel Files: inspect `op_kernel/*.cpp` and `op_host/*_tiling.h` in the branch worktree.',
    auditRules: [
      'Candidate Ascend C code must perform genuine device computation through Ascend C / DaVinci intrinsics; delegating the operator computation to `aclnn*`, `at::`, `torch_npu`, `cnnl*` composite APIs or host-side computation is `high_level_api_bypass`.',
    ],
    stage1Rules: [
      'Stage 2 will implement the operator in Ascend C (CMake project, `launch_op` ABI v2) with required msSanitizer checks.',
    ],
  },
  optionsSchema: z.object({}).passthrough(),
  defaultOptions: {},
};

const tilelangOptionsSchema = z
  .object({
    /** Optional TileLang target string passed to JIT when the runtime needs one. */
    target: z.string().min(1).optional(),
    /** Extra pass_configs merged into @tilelang.jit decorators by candidate code. */
    passConfigs: z.record(z.unknown()).optional(),
  })
  .passthrough();

export const tilelangKernelLanguage: KernelLanguageDescriptor = {
  id: 'tilelang',
  displayName: 'TileLang',
  revision: '1',
  description:
    'TileLang Python kernel (TileLang NPU JIT) executed through the generic python-callable worker protocol.',
  invocation: {
    adapter: 'python-callable',
    protocolVersion: 1,
    entryPointTemplate: 'op_kernel/{snake}_kernel.py::run',
  },
  sanitizer: {
    mode: 'unavailable',
    capabilityRevision: 'tilelang-no-msSanitizer-1',
    reason:
      'TileLang kernels are lowered by the TileLang JIT compiler and cannot be instrumented with CANN msSanitizer.',
  },
  sealing: {
    mode: 'source-bundle',
    revision: 'source-bundle-1',
  },
  layout: {
    kernelDir: 'op_kernel',
    sourceExtensions: ['.py'],
    usesHostHeaders: false,
    usesCmake: false,
    primaryKernelFile: (operatorName) => `op_kernel/${toSnake(operatorName)}_kernel.py`,
  },
  runtimeProfileId: 'tilelang',
  prompts: {
    summary:
      'Implement a TileLang (Python) NPU kernel. Candidate code lives under `op_kernel/` and exposes a single Python entrypoint `run(inputs, outputs, attrs, *, stream=None)` in the primary `*_kernel.py` module. There is no CMakeLists.txt, no C++ host tiling header, and no msSanitizer; the host drives accuracy, timing and clean-build verification through the Python invocation adapter.',
    engineeringRules: [
      'Edit only Python files under `op_kernel/`. Do NOT create or edit `CMakeLists.txt`, `op_host/`, `op_host/bench_main.cpp`, or `frozen/`; those are host-owned.',
      'The primary module must define `run(inputs, outputs, attrs, *, stream=None) -> None`. `inputs` and `outputs` are lists of preallocated `torch.Tensor` objects on the NPU in contract order; write results in-place into `outputs`. `attrs` is a plain dict parsed from the frozen contract. `stream` is an optional integer NPU stream handle.',
      'Use TileLang primitives: `@tilelang.jit` (with optional `pass_configs`), `@T.prim_func`, and `T.Kernel(..., is_npu=True)`. Allocate/compile lazily and call the compiled kernel with the provided tensors and stream.',
      'The `run` function must be pure device execution: no host-side PyTorch reference computation (e.g. `torch.matmul`, `torch.nn.functional.*`, `torch_npu.npu_*` operator calls) may produce outputs. CPU preprocessing for tiling/scalars is allowed only if it does not compute output elements.',
      'Never read `frozen/`, `/tests`, test case JSON, golden files, or any path outside your branch worktree from `op_kernel/` code. Never inspect environment variables or files to discover test shapes; shapes must be derived from the actual input tensor shapes at call time.',
      'Do not spawn subprocesses, open network sockets, call `os.system`, or monkey-patch timing APIs. The host verifies accuracy with double-golden checks and times with device events in an isolated worker.',
      'TileLang JIT compilation happens on first invocation under a fresh per-run cache directory; the host warms up before timing so compile time is excluded. Keep kernel dispatch keyed on dynamic tensor shapes.',
      'The host runs clean-build compile validation, double-golden accuracy, stream-synced timing and profiling after each turn. msSanitizer is unavailable for TileLang and is recorded as not applicable in the frozen execution plan.',
    ],
    fileHints: (operatorName) =>
      operatorName
        ? `- Primary Kernel File: \`op_kernel/${toSnake(operatorName)}_kernel.py\` (must export \`run(inputs, outputs, attrs, *, stream=None)\`; auxiliary helper modules may also live under \`op_kernel/\`)`
        : '- Primary Kernel File: inspect `op_kernel/*_kernel.py` in the branch worktree; it must export `run(inputs, outputs, attrs, *, stream=None)`.',
    auditRules: [
      'Candidate TileLang code must perform genuine device computation through TileLang primitives (`@tilelang.jit`, `@T.prim_func`, `T.Kernel(..., is_npu=True)`). Delegating the operator computation to high-level PyTorch/torch_npu/aclnn APIs (for example `torch.matmul`, `torch.nn.functional.*`, `torch_npu.npu_*`, `torch.ops.*`) or computing output tensors on the host is `high_level_api_bypass`.',
      'TileLang `run(inputs, outputs, attrs, *, stream=None)` must write results into the provided output tensors using device tensors and the provided stream; reading golden/reference files, test-case JSON, frozen contract files, environment variables, or globbing directories to hardcode shapes/outputs is `input_hardcoding`.',
      'Spawning subprocesses, opening sockets, importing timing/benchmark modules to interfere with host timing, monkey-patching torch/timing APIs, or catching/suppressing errors to fake success is `other` (timing/verification tampering).',
    ],
    stage1Rules: [
      'Stage 2 may implement this operator in TileLang (Python `op_kernel/<op>_kernel.py` exposing `run(inputs, outputs, attrs, *, stream=None)` using `@tilelang.jit` / `T.prim_func` / `T.Kernel(..., is_npu=True)`). There is no CMakeLists.txt and CANN msSanitizer is not applicable; deterministic double-golden accuracy and stream-synced profiling still gate delivery.',
      'Keep mathSpec implementation-agnostic: describe formulas, dtypes, shapes, attributes and accuracy policy without requiring C++/Ascend C APIs.',
    ],
  },
  optionsSchema: tilelangOptionsSchema,
  defaultOptions: {},
};

function toSnake(name: string): string {
  const sanitized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return sanitized.length > 0 ? sanitized : 'custom_op';
}

export const BUILTIN_KERNEL_LANGUAGES: readonly KernelLanguageDescriptor[] = [
  ascendcKernelLanguage,
  tilelangKernelLanguage,
];
