import {
  HardwareMechanismReviewSchema,
  type HardwareMechanismDraft,
  type HardwareMechanismEntry,
  type HardwareMechanismReview,
} from '@multiops/contracts';

export interface MechanismLintResult {
  passed: boolean;
  violations: string[];
}

export interface HardwareMechanismQuery {
  arch?: string;
  soc?: string;
  cannVersion?: string;
  symptom?: string;
  topK?: number;
}

export type LlmMechanismReviewer = (
  entry: HardwareMechanismEntry,
) => Promise<HardwareMechanismReview>;

export type MechanismProbeRunner = (
  entry: HardwareMechanismEntry,
) => Promise<HardwareMechanismEntry['probeResult'] | undefined>;

const OPERATOR_SPECIFIC_MARKERS = [
  'softmax_fp16_kernel',
  'flash_attention',
  'rmsnorm_kernel',
  'layernorm_kernel',
  'matmul_kernel',
] as const;
const SENSITIVE_REFERENCE_MARKERS = [
  'golden_reference',
  'sealed/',
  'ref_bin/',
] as const;
const INTERNAL_PATH_PATTERNS = [
  /(?:^|\s)\/mnt\/[^\s]+/,
  /(?:^|\s)\/home\/[^\s]+/,
  /(?:^|\s)[A-Za-z]:\\[^\s]+/,
  /op_kernel\//,
] as const;

/** Deterministic contamination lint for operator-agnostic hardware mechanisms. */
export function lintHardwareMechanism(
  draft: Partial<HardwareMechanismDraft> | Partial<HardwareMechanismEntry>,
): MechanismLintResult {
  const violations: string[] = [];
  const requireText = (field: string, value: unknown): void => {
    if (typeof value !== 'string' || value.trim().length === 0) {
      violations.push(`missing required field: ${field}`);
    }
  };
  const requireArray = (field: string, value: unknown): void => {
    if (!Array.isArray(value) || value.length === 0) {
      violations.push(`missing required field: ${field}`);
    }
  };
  requireText('title', draft.title);
  requireText('mechanism', draft.mechanism);
  requireText('minimalExample', draft.minimalExample);
  requireArray('applicability', draft.applicability);
  requireArray('triggerSymptoms', draft.triggerSymptoms);
  requireArray('limitations', draft.limitations);

  const scanned = [draft.title, draft.mechanism, draft.minimalExample]
    .filter((entry): entry is string => typeof entry === 'string')
    .join('\n');
  const lower = scanned.toLowerCase();
  for (const marker of OPERATOR_SPECIFIC_MARKERS) {
    if (lower.includes(marker)) {
      violations.push(`operator-specific implementation marker: ${marker}`);
    }
  }
  for (const marker of SENSITIVE_REFERENCE_MARKERS) {
    if (lower.includes(marker)) {
      violations.push(`sensitive reference marker: ${marker}`);
    }
  }
  for (const pattern of INTERNAL_PATH_PATTERNS) {
    if (pattern.test(scanned)) {
      violations.push(`internal/business path leaked: ${pattern.source}`);
    }
  }
  if (
    typeof draft.minimalExample === 'string' &&
    draft.minimalExample.split(/\r?\n/).length > 120
  ) {
    violations.push('minimalExample exceeds 120 lines; mechanism may contain a full operator body');
  }
  return { passed: violations.length === 0, violations };
}

export function buildHardwareMechanismReviewPrompt(entry: HardwareMechanismEntry): string {
  const { id, arch, soc, cannVersion, title, mechanism, applicability, triggerSymptoms, minimalExample, limitations } =
    entry;
  return [
    '# Independent Hardware Mechanism Review',
    'You are a strict independent reviewer. Do not trust the author.',
    'Certify only when the mechanism is operator-agnostic, contains zero source/reference leakage, and has sufficient evidence.',
    'Return ONLY strict JSON:',
    '{"verdict":"certified"|"quarantined","operatorAgnostic":boolean,"zeroSourceLeak":boolean,"evidenceSufficient":boolean,"reason":"..."}',
    '',
    `## Entry ${id}`,
    `- arch=${arch}, soc=${soc}, cann=${cannVersion}`,
    `- title: ${title}`,
    `- mechanism: ${mechanism}`,
    `- applicability: ${applicability.join('; ')}`,
    `- triggerSymptoms: ${triggerSymptoms.join('; ')}`,
    `- limitations: ${limitations.join('; ')}`,
    `- minimalExample:\n${minimalExample}`,
  ].join('\n');
}

export function parseHardwareMechanismReviewOutput(
  text: string,
  reviewedAt = new Date().toISOString(),
): HardwareMechanismReview {
  try {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('no JSON object found');
    const raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    return HardwareMechanismReviewSchema.parse({
      reviewer: 'llm',
      verdict: raw.verdict,
      operatorAgnostic: raw.operatorAgnostic,
      zeroSourceLeak: raw.zeroSourceLeak,
      evidenceSufficient: raw.evidenceSufficient,
      reason: raw.reason,
      reviewedAt,
    });
  } catch (err) {
    return HardwareMechanismReviewSchema.parse({
      reviewer: 'llm',
      verdict: 'quarantined',
      operatorAgnostic: false,
      zeroSourceLeak: false,
      evidenceSufficient: false,
      reason: `review output parse failure: ${err instanceof Error ? err.message : String(err)}`,
      reviewedAt,
    });
  }
}

export function isCertifyingReview(review: HardwareMechanismReview): boolean {
  return (
    review.verdict === 'certified' &&
    review.operatorAgnostic &&
    review.zeroSourceLeak &&
    review.evidenceSufficient
  );
}

export function mechanismMatchesQuery(
  entry: HardwareMechanismEntry,
  query: HardwareMechanismQuery,
): boolean {
  if (query.arch && entry.arch.toLowerCase() !== query.arch.toLowerCase()) return false;
  if (query.soc && entry.soc.toLowerCase() !== query.soc.toLowerCase()) return false;
  if (
    query.cannVersion &&
    entry.cannVersion.toLowerCase() !== query.cannVersion.toLowerCase()
  ) {
    return false;
  }
  if (query.symptom) {
    const symptom = query.symptom.toLowerCase();
    const haystack = [
      entry.title,
      entry.mechanism,
      ...entry.triggerSymptoms,
      ...entry.applicability,
      ...entry.tags,
    ]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(symptom)) return false;
  }
  return true;
}
