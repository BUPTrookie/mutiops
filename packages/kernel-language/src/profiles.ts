import {
  LEGACY_EXECUTION_PLAN,
  type ExecutionPlan,
  type FrozenSpecContract,
} from '@multiops/contracts';
import { getKernelLanguage } from './registry.js';
import {
  buildExecutionPlanFromDescriptor,
  resolveKernelEntryPoint,
  type KernelLanguageDescriptor,
} from './types.js';

export function getContractExecutionPlan(
  contract: Pick<FrozenSpecContract, 'executionPlan' | 'operatorName'>,
): ExecutionPlan {
  if (contract.executionPlan) {
    return contract.executionPlan;
  }
  return buildExecutionPlanFromDescriptor(getKernelLanguage('ascendc'), contract.operatorName);
}

/** Distinct from legacy descriptors: contracts frozen before execution plans keep legacy semantics. */
export function isLegacyContract(
  contract: Pick<FrozenSpecContract, 'schemaVersion' | 'executionPlan'>,
): boolean {
  return contract.schemaVersion === '1.0' || !contract.executionPlan;
}

export function getLegacyExecutionPlan(): ExecutionPlan {
  return LEGACY_EXECUTION_PLAN;
}

export function getKernelLanguageForContract(
  contract: Pick<FrozenSpecContract, 'executionPlan' | 'schemaVersion'>,
): KernelLanguageDescriptor {
  const plan = contract.executionPlan;
  if (!plan) {
    return getKernelLanguage('ascendc');
  }
  return getKernelLanguage(plan.language.id);
}

/**
 * Whether the contract's execution plan declares CANN msSanitizer applicable.
 * Legacy 1.0 contracts without a plan always require sanitizer.
 */
export function isSanitizerRequiredByPlan(
  contract: Pick<FrozenSpecContract, 'executionPlan' | 'schemaVersion'>,
): boolean {
  if (!contract.executionPlan) {
    return true;
  }
  return contract.executionPlan.sanitizer.mode === 'required';
}

export function describeExecutionPlan(plan: ExecutionPlan, operatorName: string): string {
  const descriptor = getKernelLanguage(plan.language.id);
  const entry = resolveKernelEntryPoint(descriptor, operatorName);
  return [
    `## Execution Plan (host-resolved; candidate must not edit frozen plan)`,
    `- Kernel Language: ${descriptor.displayName} (\`${plan.language.id}\`, revision ${plan.language.revision})`,
    `- Invocation Adapter: \`${plan.invocation.adapter}\` v${plan.invocation.protocolVersion}, entry point \`${plan.invocation.entryPoint}\` (source: \`${entry.sourceRelPath}\`, symbol: \`${entry.symbol}\`)`,
    `- Sanitizer: mode=\`${plan.sanitizer.mode}\`${plan.sanitizer.reason ? ` (${plan.sanitizer.reason})` : ''}`,
    `- Sealing: mode=\`${plan.sealing.mode}\``,
  ].join('\n');
}

export interface LanguagePromptSections {
  summary: string;
  engineeringRules: readonly string[];
  fileHints: string;
  auditRules: readonly string[];
  stage1Rules: readonly string[];
}

export function getLanguagePromptSections(
  descriptor: KernelLanguageDescriptor,
  operatorName?: string,
): LanguagePromptSections {
  return {
    summary: descriptor.prompts.summary,
    engineeringRules: descriptor.prompts.engineeringRules,
    fileHints: descriptor.prompts.fileHints(operatorName),
    auditRules: descriptor.prompts.auditRules,
    stage1Rules: descriptor.prompts.stage1Rules,
  };
}
