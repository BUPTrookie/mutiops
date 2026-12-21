import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  type Dtype,
  type RagSnippet,
  type TaskMeta,
} from '@multiops/contracts';
import type { Stage1DesignDraft, Stage1HumanFeedback } from './schemas.js';
import { DOUBLE_GOLDEN_SIGNATURES, type DesignValidationResult } from './validator.js';

export interface Stage1RagContext {
  staticSpecs?: readonly RagSnippet[];
  antiPatterns?: readonly RagSnippet[];
}

function formatStage1RagSection(ragContext?: Stage1RagContext): string {
  if (!ragContext) {
    return '';
  }
  const staticSpecs = ragContext.staticSpecs ?? [];
  const antiPatterns = ragContext.antiPatterns ?? [];
  if (staticSpecs.length === 0 && antiPatterns.length === 0) {
    return '';
  }

  const lines: string[] = ['### Ascend Hardware & CANN Engineering Knowledge (RAG)'];

  if (staticSpecs.length > 0) {
    lines.push('#### Relevant CANN Static Specifications');
    for (const [idx, spec] of staticSpecs.entries()) {
      lines.push(`${idx + 1}. **${spec.title}** (\`${spec.id}\`): ${spec.content}`);
    }
  }

  if (antiPatterns.length > 0) {
    lines.push('#### Known Engineering Anti-Patterns to Guard Against');
    for (const [idx, ap] of antiPatterns.entries()) {
      lines.push(`${idx + 1}. **${ap.title}** (\`${ap.id}\`): ${ap.content}`);
    }
  }

  lines.push(
    '> Reflect these hardware constraints (such as 32B UB alignment, non-divisible tail-block masking, and FP32 accumulation) in `specContract.mathSpec` / `accuracyPolicy`, and include targeted `boundary` and `tail` test cases in `testCases`.',
  );

  return `${lines.join('\n\n')}\n\n`;
}

function formatDtypePolicyTable(): string {
  const dtypes: Dtype[] = ['FP16', 'BF16', 'FP32', 'FP64', 'INT8', 'INT32', 'INT64', 'BOOL'];
  const header = '| dtype | tau | delta | eta | k | kRmse | epsRmse | epsEb |';
  const sep = '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |';
  const rows = dtypes.map((dtype) => {
    const p = DEFAULT_ACCURACY_POLICY_BY_DTYPE[dtype];
    return `| ${dtype} | ${p.tau} | ${p.delta} | ${p.eta} | ${p.k} | ${p.kRmse} | ${p.epsRmse} | ${p.epsEb} |`;
  });
  return [header, sep, ...rows].join('\n');
}

function formatHumanFeedbackSection(feedback: Stage1HumanFeedback | string): string {
  if (typeof feedback === 'string') {
    return `### Human Instruction\n${feedback}`;
  }

  const lines: string[] = [`### Human Instruction\n${feedback.instruction}`];
  if (feedback.annotations && feedback.annotations.length > 0) {
    lines.push('### Batch Review Annotations');
    for (const [idx, ann] of feedback.annotations.entries()) {
      const lineSpan =
        ann.lineStart !== undefined
          ? ann.lineEnd !== undefined
            ? ` (lines ${ann.lineStart}-${ann.lineEnd})`
            : ` (line ${ann.lineStart})`
          : '';
      lines.push(`${idx + 1}. Target \`${ann.target}\`${lineSpan}: ${ann.comment}`);
    }
  }
  return lines.join('\n\n');
}

/**
 * Construct the immutable Stage 1 static brief for Agent1 (prompt-cache friendly).
 * Covers Ascend operator specification rules, Double-Golden Eq. 4-1/4-2 thresholds,
 * Roofline static Ops/minBytes derivation (Eq. 4-3), and output schema requirements.
 */
export function buildStage1StaticBrief(taskMeta: TaskMeta): string {
  const [goldenFn, baselineFn] = DOUBLE_GOLDEN_SIGNATURES;

  return `# Stage 1 Design Agent (Agent1) Static Brief

## 1. Role & Isolation Boundary
- You are **Agent1 (Stage 1 Specification & Reference Designer)** for task \`${taskMeta.taskId}\` (\`${taskMeta.operatorName}\`).
- You run strictly in **\`read_only\`** mode inside the isolated \`stage1/\` workspace. Never inspect, reference, or attempt to modify Stage 2 implementation or Stage 3 verification directories.
- Your output will be deterministically validated and, upon human confirmation, frozen read-only with SHA-256 integrity sealing (\`frozen/\`).

## 2. Ascend Operator Specification Rules (\`specContract\`)
- **Language**: Write all human-readable prose in \`mathSpec\` and \`rationale\` in **Simplified Chinese** (keep mathematical formulas, symbols, dtypes, and code identifiers unchanged, e.g. \`z[i] = x[i] + y[i]\`). \`caseId\` / \`distribution\` remain English identifiers.
- \`mathSpec\`: Specify exact mathematical formulas, reduction axes, scalar attributes, numerical precision casting rules (e.g., FP32 accumulation for FP16/BF16 reductions), and **non-divisible tail-block / boundary semantics**.
- \`inputs\` & \`outputs\`: Define every tensor with \`name\`, \`dtype\`, \`format\` (default \`ND\`), and concrete \`targetShapes\` (plus optional \`shapeRange\`).
- \`attributes\`: Explicit map of operator hyperparameters (e.g. \`{"eps": 1e-6}\`).
- \`deliveryMode\`: Preserve the task's configured \`deliveryMode\` unless explicitly revised.

## 3. Double-Golden Reference & Accuracy Policy (Eq. 4-1 & Eq. 4-2)
- **Eq. 4-1 Element-wise Dual-Domain Criterion**:
  - Normal domain (\`|G_i| >= tau\`): \`|M_i - G_i| / |G_i| <= max(k * |B_i - G_i| / |G_i|, eta)\`
  - Small domain (\`|G_i| < tau\`): \`|M_i - G_i| <= delta\`
- **Eq. 4-2 Global Distribution Criteria**:
  - \`RMSE(M, G) <= max(kRmse * RMSE(B, G), epsRmse)\`
  - \`|EB(M, G)| = |(1/N) * sum((M_i - G_i) / max(|G_i|, tau))| <= epsEb\`
- \`requireSanitizerZeroError\` MUST be \`true\`.
- Recommended Ascend NPU defaults by \`dtype\`:

${formatDtypePolicyTable()}

- **\`goldenScriptContent\` Python Contract**:
  - Must be a non-empty, standalone Python reference script defining BOTH double-golden entrypoints:
    - \`def ${goldenFn}(...):\` — high-precision FP64/FP32 reference implementation producing \`G\`.
    - \`def ${baselineFn}(...):\` — same-precision target-dtype reference implementation producing \`B\` (e.g., PyTorch in target dtype).
  - Both functions MUST accept PyTorch \`torch.Tensor\` arguments (plus optional \`eps\` parameter if applicable) and return a \`torch.Tensor\` using PyTorch ops (so they run seamlessly on CPU or NPU tensors without calling \`.numpy()\`).
  - The verifier calls \`${goldenFn}\` with CPU tensors in their **original contract dtypes** (e.g. FP16/BF16), without pre-upcasting. \`${goldenFn}\` MUST upcast internally to \`torch.float64\` for CPU computation and return a high-precision \`torch.float64\` or \`torch.float32\` tensor. Returning FP16/BF16 from the floating operator golden function is rejected as a tool failure.

## 4. Roofline Static Cost Derivation Rules (Eq. 4-3)
- Derive \`theoreticalCost\` analytically from \`mathSpec\` and representative \`targetShapes\` (no runtime profiling):
  - \`ops\` (**strictly > 0**): total theoretical arithmetic operations across the representative workload.
  - \`minBytes\` (**strictly > 0**): compulsory global memory traffic \`sum(input_elements * sizeof(dtype)) + sum(output_elements * sizeof(dtype))\`.
  - \`dominantUnit\`: \`"cube"\` for matrix/convolution ops (MatMul, Conv2D, GEMM), or \`"vector"\` for elementwise/normalization/softmax/reduction ops.

## 5. Test Suite Completeness Rules (\`testCases\`)
- Provide \`randomSeed\` (non-negative integer) and a non-empty \`cases\` list.
- Each case must specify \`caseId\`, \`category\` (\`"normal" | "boundary" | "tail"\`), \`inputShapes\` (covering every declared input tensor name), and \`distribution\` (e.g., \`"uniform"\`, \`"normal"\`, \`"near_zero"\`, \`"mixed_scale"\`).
- You MUST include:
  1. At least **1 \`normal\`** case (aligned, typical scale);
  2. At least **1 \`boundary\` or \`tail\`** case (explicitly testing non-divisible tail dimensions, e.g., dims not divisible by 16/32B or UB vector block width, and/or small-domain near-zero inputs).

## 6. Output Format
The \`stage1/\` working directory contains no existing operator source code; do not waste turns running file search tools (\`Glob\`, \`Grep\`, \`Read\`). Return a single JSON object conforming strictly to \`Stage1DesignDraftSchema\` with top-level keys:
\`specContract\`, \`goldenScriptContent\`, \`testCases\`, \`rationale\`.`;
}

/**
 * Construct the initial per-turn prompt for Stage 1 draft generation.
 */
export function buildStage1InitialTurnPrompt(
  taskMeta: TaskMeta,
  ragContext?: Stage1RagContext,
): string {
  const initialInputsBlock =
    taskMeta.initialInputs && taskMeta.initialInputs.length > 0
      ? `### Initial Input Hints\n\`\`\`json\n${JSON.stringify(taskMeta.initialInputs, null, 2)}\n\`\`\`\n\n`
      : '';
  const ragBlock = formatStage1RagSection(ragContext);

  return `## Task Specification Request
- **taskId**: \`${taskMeta.taskId}\`
- **operatorName**: \`${taskMeta.operatorName}\`
- **targetDevice**: \`${taskMeta.environment.npuDeviceName}\` (CANN \`${taskMeta.environment.cannVersion}\`, P_peak=\`${taskMeta.environment.pPeakOpsPerSec}\` Ops/s, B_peak=\`${taskMeta.environment.bPeakBytesPerSec}\` B/s)
- **deliveryMode**: \`${JSON.stringify(taskMeta.config.deliveryMode)}\`

### Requirement Prompt
${taskMeta.requirementPrompt}

${initialInputsBlock}${ragBlock}Generate the complete \`Stage1DesignDraft\` JSON object now.`;
}

/**
 * Construct an auto-repair per-turn prompt injecting deterministic validator errors.
 */
export function buildStage1AutoRepairPrompt(input: {
  taskMeta: TaskMeta;
  previousDraft: unknown;
  validationResult: DesignValidationResult;
  round: number;
}): string {
  const errorBullets = input.validationResult.errors.map((e, i) => `${i + 1}. ${e}`).join('\n');
  const warningSection =
    input.validationResult.warnings.length > 0
      ? `\n### Validator Warnings\n${input.validationResult.warnings.map((w) => `- ${w}`).join('\n')}\n`
      : '';

  return `## Stage 1 Auto-Repair Round ${input.round}
Your previous \`Stage1DesignDraft\` for \`${input.taskMeta.operatorName}\` (\`${input.taskMeta.taskId}\`) failed deterministic validation.

### Blocking Validation Errors (Must Fix All)
${errorBullets}
${warningSection}
### Previous Draft
\`\`\`json
${JSON.stringify(input.previousDraft, null, 2)}
\`\`\`

Fix every validation error above while preserving all valid parts of the specification, and return the complete corrected \`Stage1DesignDraft\` JSON object.`;
}

/**
 * Construct a human-feedback / Batch-annotation revision per-turn prompt.
 */
export function buildStage1RevisionPrompt(input: {
  taskMeta: TaskMeta;
  currentDraft: Stage1DesignDraft;
  humanFeedback: Stage1HumanFeedback | string;
  ragContext?: Stage1RagContext;
}): string {
  const ragBlock = formatStage1RagSection(input.ragContext);
  return `## Stage 1 Human Review Revision Request
Apply the operator review feedback below to update the \`Stage1DesignDraft\` for \`${input.taskMeta.operatorName}\` (\`${input.taskMeta.taskId}\`).

${formatHumanFeedbackSection(input.humanFeedback)}

${ragBlock}### Current Approved/Pending Draft
\`\`\`json
${JSON.stringify(input.currentDraft, null, 2)}
\`\`\`

Incorporate all requested modifications and Batch annotations, ensure all validation rules (positive Roofline cost, normal + boundary/tail coverage, and double-golden signatures) remain satisfied, and return the complete updated \`Stage1DesignDraft\` JSON object.`;
}
