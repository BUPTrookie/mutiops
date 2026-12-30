export type RagQualityGateCode =
  | 'infra_or_tool_noise'
  | 'low_information'
  | 'insufficient_impact';

export interface RagQualityGateVerdict {
  accepted: boolean;
  code?: RagQualityGateCode;
  reason?: string;
}

export interface AntiPatternQualityInput {
  symptom: string;
  attemptedChange: string;
  rootCause: string;
  remediation?: string;
  failureSource?: 'candidate' | 'tool';
}

export interface RefactorExperienceQualityInput {
  refactorAction: string;
  architectureSummary: string;
  etaHwAfter?: number;
  speedupVsVendor?: number;
  deviceSpeedupVsBase?: number;
  gainOpt?: number;
  speedupVsBase?: number;
}

const INFRA_OR_TOOL_NOISE_PATTERNS: readonly RegExp[] = [
  /no space left on device/i,
  /disk quota exceeded/i,
  /enospc/i,
  /connection timed out/i,
  /connection refused/i,
  /software caused connection abort/i,
  /ssh tarball sync failed/i,
  /ssh-executor error/i,
  /econnreset/i,
  /etimedout/i,
  /double-golden driver exited/i,
  /missing __multiops_json_begin__/i,
  /operation deadline exceeded/i,
  /quarantined/i,
  /exited by signal/i,
  /no sources given to target/i,
  /cannot open file.*plog/i,
  /command not found/i,
  /ssh[-\s]*(?:timeout|timed out)/i,
  /execution timed out during subagent or toolchain/i,
];

const ATTEMPTED_CHANGE_PLACEHOLDER = /未提供假设|提交候选\s+\S+\s+至\s+ascend_verify/i;
const REFACTOR_ACTION_TEMPLATE = /^针对\s+\S+\s+优化（[^）]+）$/;
const MECHANICAL_ARCHITECTURE_SUMMARY = /^Agent Mesh 自动沉淀候选/;
const TECHNICAL_DETAIL_HINT =
  /(?:tque|tbuf|datacopy|datacopypad|pipe|barrier|setflag|waitflag|mte\d?|l1|l2|ub|gm|simd|simt|cube|vector|fp16|fp32|int32|double.?buffer|pipeline|prefetch|swizzle|unroll|mask|tile|stride|bank|reduce|fragment|alloc|gemm|copy|kernel|缓冲|流水|分块|掩码|对齐|搬运|融合|重排|展开|切分|减少|消除|复用|隐藏|预取|缓存|寄存器|精度|容差|越界|同步|竞态|死锁|尾块|归约|累加|带宽|延迟|空泡)/i;

function stripWhitespace(text: string): string {
  return text.replace(/\s+/g, '');
}

function normalizeForEquality(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function hasQuantifiedOrTechnicalDetail(text: string): boolean {
  return /\d/.test(text) || TECHNICAL_DETAIL_HINT.test(text);
}

function finitePositive(value: number | undefined): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: number | undefined): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function isInfraOrToolNoise(text: string): boolean {
  if (!text) return false;
  return INFRA_OR_TOOL_NOISE_PATTERNS.some((pattern) => pattern.test(text));
}

export function evaluateAntiPatternQuality(
  input: AntiPatternQualityInput,
): RagQualityGateVerdict {
  if (input.failureSource === 'tool') {
    return {
      accepted: false,
      code: 'infra_or_tool_noise',
      reason: '失败源为工具/基础设施（failureSource=tool），不属于可复用算子反模式',
    };
  }
  const combined = [input.symptom, input.rootCause, input.attemptedChange].join('\n');
  if (isInfraOrToolNoise(combined)) {
    return {
      accepted: false,
      code: 'infra_or_tool_noise',
      reason: '命中基础设施/工具噪音特征（磁盘、网络、驱动退出码、构建环境等），禁止入库',
    };
  }
  const attempted = input.attemptedChange ?? '';
  if (
    ATTEMPTED_CHANGE_PLACEHOLDER.test(attempted) ||
    stripWhitespace(attempted).length < 12
  ) {
    return {
      accepted: false,
      code: 'low_information',
      reason: 'attemptedChange 为空泛占位或少于 12 个有效字符，缺少具体改动信息',
    };
  }
  const rootCause = input.rootCause ?? '';
  const symptom = input.symptom ?? '';
  if (stripWhitespace(rootCause).length < 16) {
    return {
      accepted: false,
      code: 'low_information',
      reason: 'rootCause 少于 16 个有效字符，缺少具体技术根因',
    };
  }
  if (
    normalizeForEquality(rootCause) === normalizeForEquality(symptom) &&
    !hasQuantifiedOrTechnicalDetail(rootCause)
  ) {
    return {
      accepted: false,
      code: 'low_information',
      reason: 'rootCause 与 symptom 归一化后完全一致，缺少独立根因或量化数据',
    };
  }
  return { accepted: true };
}

export function evaluateRefactorExperienceQuality(
  input: RefactorExperienceQualityInput,
): RagQualityGateVerdict {
  const refactorAction = input.refactorAction ?? '';
  const architectureSummary = input.architectureSummary ?? '';
  const combined = `${refactorAction}\n${architectureSummary}`;
  if (isInfraOrToolNoise(combined)) {
    return {
      accepted: false,
      code: 'infra_or_tool_noise',
      reason: '命中基础设施/工具噪音特征（磁盘、网络、驱动退出码、构建环境等），禁止入库',
    };
  }
  const trimmedAction = refactorAction.trim();
  if (
    stripWhitespace(refactorAction).length < 16 ||
    REFACTOR_ACTION_TEMPLATE.test(trimmedAction)
  ) {
    return {
      accepted: false,
      code: 'low_information',
      reason: 'refactorAction 少于 16 个有效字符或命中机械模板占位',
    };
  }
  if (
    stripWhitespace(architectureSummary).length < 24 ||
    (MECHANICAL_ARCHITECTURE_SUMMARY.test(architectureSummary.trim()) &&
      !TECHNICAL_DETAIL_HINT.test(architectureSummary))
  ) {
    return {
      accepted: false,
      code: 'low_information',
      reason: 'architectureSummary 少于 24 个有效字符或仅为机械模板空壳',
    };
  }
  const impactHits: string[] = [];
  if (finiteNonNegative(input.etaHwAfter) && input.etaHwAfter! >= 0.7) {
    impactHits.push(`etaHwAfter=${input.etaHwAfter}`);
  }
  if (finitePositive(input.speedupVsVendor) && input.speedupVsVendor! >= 1.05) {
    impactHits.push(`speedupVsVendor=${input.speedupVsVendor}`);
  }
  if (finitePositive(input.deviceSpeedupVsBase) && input.deviceSpeedupVsBase! >= 1.1) {
    impactHits.push(`deviceSpeedupVsBase=${input.deviceSpeedupVsBase}`);
  }
  if (finitePositive(input.gainOpt) && input.gainOpt! >= 1.1) {
    impactHits.push(`gainOpt=${input.gainOpt}`);
  }
  if (finitePositive(input.speedupVsBase) && input.speedupVsBase! >= 1.1) {
    impactHits.push(`speedupVsBase=${input.speedupVsBase}`);
  }
  if (impactHits.length === 0) {
    return {
      accepted: false,
      code: 'insufficient_impact',
      reason:
        '未达到硬性含金量门槛：需满足设备口径 MBU/MFU ≥ 70%（etaHwAfter >= 0.7）、speedupVsVendor ≥ 1.05x、真实设备提速 ≥ 10%（deviceSpeedupVsBase >= 1.1）、gainOpt >= 1.1 或 speedupVsBase >= 1.1',
    };
  }
  return { accepted: true };
}

function extractTextTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  if (!text) return tokens;
  const lower = text.toLowerCase();
  const wordPattern = /[a-z_][a-z0-9_]*|\d+(?:\.\d+)?/g;
  let match: RegExpExecArray | null;
  while ((match = wordPattern.exec(lower)) !== null) {
    if (match[0].length > 0) tokens.add(match[0]);
  }
  const hanRuns = lower.match(/[\p{Script=Han}]+/gu) ?? [];
  for (const run of hanRuns) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      tokens.add(run.slice(index, index + 2));
    }
  }
  return tokens;
}

export function computeTextTokenJaccard(a: string, b: string): number {
  const left = extractTextTokens(a);
  const right = extractTextTokens(b);
  if (left.size === 0 || right.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}
