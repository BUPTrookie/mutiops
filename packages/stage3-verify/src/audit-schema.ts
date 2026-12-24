import {
  SemanticAuditFindingsSchema,
  SemanticAuditVerdictSchema,
  SemanticViolationRuleSchema,
  SemanticViolationSchema,
  type SemanticAuditFindings,
  type SemanticAuditVerdict,
  type SemanticViolation,
  type SemanticViolationRule,
} from '@multiops/contracts';

export {
  SemanticAuditVerdictSchema,
  SemanticViolationRuleSchema,
  SemanticViolationSchema,
  type SemanticAuditVerdict,
  type SemanticViolation,
  type SemanticViolationRule,
};

function extractJsonCandidate(rawText: string): string {
  const trimmed = rawText.trim();
  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*\r?\n?([\s\S]*?)```/gi;
  const fencedMatches: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]) {
      fencedMatches.push(match[1].trim());
    }
  }
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    candidates.push(fencedMatches[i]!);
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  candidates.push(trimmed);

  for (const candidate of candidates) {
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return trimmed;
}

function normalizeVerdict(parsed: SemanticAuditVerdict): SemanticAuditVerdict {
  if (parsed.verdict === 'pass' && parsed.violations.length > 0) {
    return {
      ...parsed,
      verdict: 'reject',
    };
  }
  if (parsed.verdict === 'reject' && parsed.violations.length === 0) {
    return {
      ...parsed,
      violations: [
        {
          rule: 'other',
          file: parsed.checkedFiles?.[0] ?? 'op_kernel',
          explanation: parsed.summary,
        },
      ],
    };
  }
  return parsed;
}

/**
 * Parse and validate Agent3's structured semantic audit verdict from either
 * harness-level `structuredOutput` or raw `outputText`.
 */
export function parseSemanticAuditVerdict(
  structuredOutput: unknown,
  outputText: string,
): SemanticAuditVerdict {
  if (structuredOutput !== undefined) {
    const parsed = SemanticAuditVerdictSchema.parse(structuredOutput);
    return normalizeVerdict(parsed);
  }

  const candidateJson = extractJsonCandidate(outputText);
  if (candidateJson.length === 0) {
    throw new Error('Agent3 semantic audit returned empty output');
  }

  const rawParsed: unknown = JSON.parse(candidateJson);
  const parsed = SemanticAuditVerdictSchema.parse(rawParsed);
  return normalizeVerdict(parsed);
}

/**
 * Project `SemanticAuditVerdict` onto Payload 4's `SemanticAuditFindings` contract.
 */
export function toSemanticAuditFindings(verdict: SemanticAuditVerdict): SemanticAuditFindings {
  return SemanticAuditFindingsSchema.parse({
    verdict: verdict.verdict,
    violations: verdict.violations,
  });
}
