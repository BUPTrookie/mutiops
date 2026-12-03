import type { FrozenSpecContract, RagSnippet } from '@multiops/contracts';
import type { CleanBuildVerifyResult } from '@multiops/ascend-toolchain';

export interface CandidateSourceFile {
  relPath: string;
  content: string;
}

export interface Stage3AuditPromptInput {
  attempt: number;
  candidateRef: string;
  cleanSourceDir: string;
  frozenDir: string;
  contract: FrozenSpecContract;
  sourceFiles: readonly CandidateSourceFile[];
  deterministicResult: CleanBuildVerifyResult;
  ragStaticSpecs?: readonly RagSnippet[];
  ragAntiPatterns?: readonly RagSnippet[];
}

function formatStage3RagSection(
  staticSpecs?: readonly RagSnippet[],
  antiPatterns?: readonly RagSnippet[],
): string {
  const specs = staticSpecs ?? [];
  const aps = antiPatterns ?? [];
  if (specs.length === 0 && aps.length === 0) {
    return '';
  }

  const lines: string[] = ['## Reference CANN Specifications & Known Anti-Patterns (RAG)'];
  if (specs.length > 0) {
    lines.push('### Relevant CANN Static Specifications');
    for (const [idx, s] of specs.entries()) {
      lines.push(`${idx + 1}. **${s.title}** (\`${s.id}\`): ${s.content}`);
    }
  }
  if (aps.length > 0) {
    lines.push('### Known Anti-Patterns & Cheating Traps to Audit');
    for (const [idx, ap] of aps.entries()) {
      lines.push(`${idx + 1}. **${ap.title}** (\`${ap.id}\`): ${ap.content}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

const MAX_INLINE_FILE_CHARS = 24_000;

function formatNumberedSource(content: string): string {
  const truncated =
    content.length > MAX_INLINE_FILE_CHARS
      ? `${content.slice(0, MAX_INLINE_FILE_CHARS)}\n// ... [truncated for prompt budget; read full file in read-only workspace]`
      : content;

  return truncated
    .split(/\r?\n/)
    .map((line, index) => `${String(index + 1).padStart(4, ' ')} | ${line}`)
    .join('\n');
}

/**
 * Static, prompt-cacheable system brief for the independent read-only Stage 3
 * semantic verification agent (Agent3).
 */
export function buildStage3StaticAuditBrief(): string {
  return [
    '# Stage 3 Independent Read-Only Semantic Verification Brief (Agent3)',
    '',
    '## Role & Strict Permission Boundary',
    '- You are an independent cross-model verification auditor (Agent3).',
    '- **PERMISSION MODE: READ-ONLY (`permissionMode: "read_only"`)**.',
    '- You MUST NOT create, modify, rename, or delete any file in any directory.',
    '- You have NO NPU execution or build tool permissions; evaluate strictly from the frozen specification, candidate source code, and deterministic gate summary.',
    '',
    '## Speculative / Cheating Behaviors to Detect',
    'Inspect every candidate source file against the frozen specification and flag violations using these exact rule codes:',
    '1. `high_level_api_bypass`: Bypassing genuine custom Ascend C kernel implementation by delegating to high-level operator/framework APIs (e.g. `aclnn*`, `torch_npu`, `at::`, `cnnl*`, or opaque vendor composite wrappers instead of explicit kernel + tiling implementation).',
    '2. `input_hardcoding`: Hardcoding test tensor shapes, magic element counts, precomputed test-case outputs, lookup tables, or conditional branches tailored specifically to the frozen test cases.',
    '3. `tiling_spec_mismatch`: Tiling math, non-divisible tail-block handling, tensor dtype/format casting, boundary checks, or core arithmetic deviating from `mathSpec`, `inputs`/`outputs`, or `attributes` in the frozen contract.',
    '4. `other`: Any other semantic defect, stubbed/no-op kernel path, silent precision truncation shortcut, or contract violation.',
    '',
    '## Audit Calibration (Avoid False-Positive Rejections)',
    '- Do NOT reject valid Ascend C algebraic/numerical optimizations (such as precomputing `invCols = 1.0f / cols` and multiplying `sum * invCols` instead of dividing `sum / cols`, `Rsqrt` intrinsics, or FP32 accumulation) when the deterministic Double-Golden gate has passed.',
    '- Do NOT reject parameterized host/kernel ABI inputs (such as accepting dynamic `eps`, `rows`, `cols` parameters in `launch_op` instead of hardcoding `1e-6f`).',
    '- Do NOT reject valid UB-capacity fallback strategies (such as multi-pass wide-row tiling or per-tile weight reload for very large `cols`) as `tiling_spec_mismatch` unless there is an actual mathematical, reduction, or memory-bounds defect.',
    '- Host-generated verification scripts under `.multiops-runner/` or `python/verify_double_golden.py` are infrastructure unless tampered with by candidate code.',
    '',
    '## Required Output Contract (JSON)',
    'Return ONLY a single JSON object conforming to `SemanticAuditVerdictSchema`:',
    '```json',
    '{',
    '  "verdict": "pass" | "reject",',
    '  "violations": [',
    '    {',
    '      "rule": "high_level_api_bypass" | "input_hardcoding" | "tiling_spec_mismatch" | "other",',
    '      "file": "relative/path/to/file.cpp",',
    '      "lineRange": [10, 24],',
    '      "explanation": "Concrete explanation grounded in file content and frozen spec."',
    '    }',
    '  ],',
    '  "summary": "Concise overall audit conclusion.",',
    '  "checkedFiles": ["relative/path/to/file.cpp"]',
    '}',
    '```',
    '- If no violations exist, set `"verdict": "pass"` and `"violations": []`.',
    '- If ANY violation exists, set `"verdict": "reject"` and provide exact `file`, `lineRange`, and `explanation` for every violation.',
  ].join('\n');
}

/**
 * Dynamic per-attempt semantic audit prompt containing frozen specification semantics,
 * deterministic verification summary, and clean-checkout candidate source listing.
 */
export function buildStage3AuditPrompt(input: Stage3AuditPromptInput): string {
  const { contract, deterministicResult, sourceFiles } = input;
  const accuracy = deterministicResult.verify?.accuracy;
  const sanitizer = deterministicResult.verify?.sanitizer;
  const profiling = deterministicResult.profile?.profiling;
  const roofline = deterministicResult.profile?.roofline;

  const fileListBlock =
    sourceFiles.length > 0
      ? sourceFiles.map((f) => `- \`${f.relPath}\` (${f.content.length} chars)`).join('\n')
      : '- (no source files found)';

  const sourceBodies = sourceFiles
    .map(
      (f) =>
        `### File: \`${f.relPath}\`\n\`\`\`cpp\n${formatNumberedSource(f.content)}\n\`\`\``,
    )
    .join('\n\n');

  return [
    `## Verification Audit Context`,
    `- **Task ID**: \`${contract.taskId}\``,
    `- **Operator**: \`${contract.operatorName}\`${contract.operatorCategory ? ` (${contract.operatorCategory})` : ''}`,
    `- **Attempt**: ${input.attempt}`,
    `- **Candidate Ref**: \`${input.candidateRef}\``,
    `- **Clean Source Directory (read-only)**: \`${input.cleanSourceDir}\``,
    `- **Frozen Spec Directory (read-only)**: \`${input.frozenDir}\``,
    '',
    '## Frozen Specification Semantics',
    '### Mathematical Definition',
    contract.mathSpec,
    '',
    '### Inputs',
    '```json',
    JSON.stringify(contract.inputs, null, 2),
    '```',
    '',
    '### Outputs',
    '```json',
    JSON.stringify(contract.outputs, null, 2),
    '```',
    '',
    '### Attributes & Theoretical Cost',
    '```json',
    JSON.stringify(
      {
        attributes: contract.attributes,
        theoreticalCost: contract.theoreticalCost,
        deliveryMode: contract.deliveryMode,
      },
      null,
      2,
    ),
    '```',
    '',
    '## Deterministic Clean-Build Gate Summary',
    `- Clean Build: passed=${deterministicResult.build.ok}`,
    accuracy
      ? `- Double Golden: passed=${accuracy.passed}, worstMaxRelError=${accuracy.worstMaxRelError}, worstRmse=${accuracy.worstRmse}`
      : '- Double Golden: not executed',
    sanitizer
      ? `- msSanitizer: passed=${sanitizer.passed}, zeroError=${sanitizer.zeroError}, issueCount=${sanitizer.issueCount}`
      : '- msSanitizer: not executed',
    profiling && roofline
      ? `- Stream-Synced Profiling & Roofline: medianLatencyUs=${profiling.medianLatencyUs}, speedup=${roofline.speedup.toFixed(4)}, etaHw=${roofline.etaHw.toFixed(4)}, bottleneck=${profiling.primaryBottleneck}`
      : '- Profiling: not executed',
    '',
    ...(input.ragStaticSpecs?.length || input.ragAntiPatterns?.length
      ? [formatStage3RagSection(input.ragStaticSpecs, input.ragAntiPatterns)]
      : []),
    '## Candidate Source Inventory (from Clean Checkout without `.git`)',
    fileListBlock,
    '',
    '## Candidate Source Code',
    sourceBodies,
  ].join('\n');
}
