import type { z } from 'zod';
import type { ExecutionPlan, KernelInvocationAdapter } from '@multiops/contracts';

export type KernelSanitizerMode = 'required' | 'unavailable';
export type KernelSealingMode = 'abi-so' | 'source-bundle' | 'unavailable';

export interface KernelLanguageSourceLayout {
  /** Root directory that contains candidate-authored kernel source files. */
  kernelDir: string;
  /** File extensions considered candidate kernel source when hashing/sealing. */
  sourceExtensions: readonly string[];
  /** Whether files under `op_host/` (headers only) are copied with the kernel. */
  usesHostHeaders: boolean;
  /** Whether the candidate owns a CMakeLists.txt build definition. */
  usesCmake: boolean;
  /** Relative path of the primary source file for an operator. */
  primaryKernelFile(operatorName: string): string;
}

export interface KernelLanguagePromptProfile {
  /** One-line/paragraph language description injected into static briefs. */
  summary: string;
  /** Engineering rules injected into Stage 2 subagent prompts. */
  engineeringRules: readonly string[];
  /** Language-specific file hints for subagent prompts. */
  fileHints(operatorName?: string): string;
  /** Additional forbidden-pattern guidance for Stage 3 semantic audit. */
  auditRules: readonly string[];
  /** Extra static context shown to Stage 1 when describing the target language. */
  stage1Rules: readonly string[];
}

export interface KernelLanguageDescriptor {
  id: string;
  displayName: string;
  revision: string;
  description: string;
  invocation: {
    adapter: KernelInvocationAdapter;
    protocolVersion: number;
    /** Entry point template; `{snake}` and `{operator}` are substituted per operator. */
    entryPointTemplate: string;
  };
  sanitizer: {
    mode: KernelSanitizerMode;
    capabilityRevision: string;
    reason?: string;
  };
  sealing: {
    mode: KernelSealingMode;
    revision: string;
  };
  layout: KernelLanguageSourceLayout;
  /**
   * Runtime configuration key looked up in daemon options (`languageRuntimes`),
   * e.g. selecting a Python environment/env script.
   */
  runtimeProfileId: string;
  prompts: KernelLanguagePromptProfile;
  /** Optional schema validating `TaskConfig.kernelLanguageOptions`. */
  optionsSchema?: z.ZodTypeAny;
  /** Default values for `kernelLanguageOptions`. */
  defaultOptions?: Readonly<Record<string, unknown>>;
}

export interface ResolvedKernelEntryPoint {
  /** Full entry point string as persisted in the execution plan. */
  entryPoint: string;
  /** Primary source relative path (e.g. `op_kernel/foo_kernel.py`). */
  sourceRelPath: string;
  /** Callable / symbol name (e.g. `run` or `launch_op`). */
  symbol: string;
}

export function toSnakeCaseKernelName(name: string): string {
  const sanitized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return sanitized.length > 0 ? sanitized : 'custom_op';
}

export function resolveKernelEntryPoint(
  descriptor: KernelLanguageDescriptor,
  operatorName: string,
): ResolvedKernelEntryPoint {
  const snake = toSnakeCaseKernelName(operatorName);
  const sourceRelPath = descriptor.layout.primaryKernelFile(operatorName);
  const substituted = descriptor.invocation.entryPointTemplate
    .replaceAll('{snake}', snake)
    .replaceAll('{operator}', operatorName)
    .replaceAll('{file}', sourceRelPath);
  const sep = substituted.lastIndexOf('::');
  const symbol = sep >= 0 ? substituted.slice(sep + 2) : substituted;
  const entryPoint =
    descriptor.invocation.adapter === 'python-callable' && sep < 0
      ? `${sourceRelPath}::${substituted}`
      : substituted;
  return { entryPoint, sourceRelPath, symbol };
}

export function buildExecutionPlanFromDescriptor(
  descriptor: KernelLanguageDescriptor,
  operatorName?: string,
): ExecutionPlan {
  const entryPoint = operatorName
    ? resolveKernelEntryPoint(descriptor, operatorName).entryPoint
    : descriptor.invocation.entryPointTemplate.replace('{snake}', '{operator}');
  return {
    planVersion: 1,
    language: { id: descriptor.id, revision: descriptor.revision },
    invocation: {
      adapter: descriptor.invocation.adapter,
      protocolVersion: descriptor.invocation.protocolVersion,
      entryPoint,
    },
    sanitizer: {
      mode: descriptor.sanitizer.mode,
      capabilityRevision: descriptor.sanitizer.capabilityRevision,
      ...(descriptor.sanitizer.reason ? { reason: descriptor.sanitizer.reason } : {}),
    },
    sealing: { mode: descriptor.sealing.mode },
  };
}
