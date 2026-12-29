import {
  AccuracyResultSchema,
  ProfilingBottleneckSummarySchema,
  SanitizerResultSchema,
  type AccuracyResult,
  type PrimaryBottleneck,
  type ProfilingBottleneckSummary,
  type SanitizerIssue,
  type SanitizerIssueKind,
  type SanitizerResult,
} from '@multiops/contracts';
import type { BuildDiagnostic } from './ports.js';

const CLANG_DIAG_WITH_COL_RE =
  /^(.+?):(\d+):(\d+):\s*(fatal error|error|warning|note)(?:\s*\[([^\]]+)\])?:\s*(.+)$/;
const CLANG_DIAG_NO_COL_RE =
  /^(.+?):(\d+):\s*(fatal error|error|warning|note)(?:\s*\[([^\]]+)\])?:\s*(.+)$/;
const TRAILING_DIAG_CODE_RE = /\s+\[([A-Za-z0-9_.:-]+)\]\s*$/;
const TOOL_ERROR_RE =
  /^(ld\.lld|lld|ld|clang(?:\+\+)?|bisheng|aicore(?:-clang)?|ccache):\s*(fatal error|error|warning|note):\s*(.+)$/i;
const CMAKE_DIAG_RE =
  /^CMake\s+(Error|Warning)(?:\s+at\s+([^:(\s]+):(\d+)(?:\s*\([^)]*\))?)?:\s*(.*)$/i;
const LINKER_REF_RE =
  /^(.+?):(?:\([^)]+\+0x[0-9a-f]+\)|(\d+)):\s*((?:undefined reference to|multiple definition of)\s+.+)$/i;

function normalizeSeverity(raw: string): BuildDiagnostic['severity'] {
  const lower = raw.toLowerCase();
  if (lower === 'warning') {
    return 'warning';
  }
  if (lower === 'note') {
    return 'note';
  }
  return 'error';
}

function extractMessageAndCode(
  rawMessage: string,
  explicitCode?: string,
): { message: string; code?: string } {
  let message = rawMessage.trim();
  let code = explicitCode?.trim();
  if (!code) {
    const trailing = TRAILING_DIAG_CODE_RE.exec(message);
    if (trailing?.[1]) {
      code = trailing[1];
      message = message.slice(0, trailing.index).trim();
    }
  }
  return code ? { message, code } : { message };
}

/**
 * Parse bisheng / Clang / CMake / ld.lld compiler and linker output into structured diagnostics.
 */
export function parseBishengDiagnostics(stderr: string, stdout = ''): BuildDiagnostic[] {
  const diagnostics: BuildDiagnostic[] = [];
  const seen = new Set<string>();

  const pushDiagnostic = (diag: BuildDiagnostic): void => {
    const key = `${diag.severity}|${diag.file}|${diag.line ?? ''}|${diag.column ?? ''}|${diag.message}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    diagnostics.push(diag);
  };

  const scanText = (text: string): void => {
    if (!text) {
      return;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = (lines[i] ?? '').trimEnd();
      if (line.trim().length === 0) {
        continue;
      }

      const withCol = CLANG_DIAG_WITH_COL_RE.exec(line);
      if (withCol) {
        const file = withCol[1]!.trim();
        const lineNum = Number.parseInt(withCol[2]!, 10);
        const colNum = Number.parseInt(withCol[3]!, 10);
        const severity = normalizeSeverity(withCol[4]!);
        const { message, code } = extractMessageAndCode(withCol[6]!, withCol[5]);
        pushDiagnostic({
          severity,
          file,
          line: lineNum,
          column: colNum,
          ...(code ? { code } : {}),
          message,
        });
        continue;
      }

      const cmakeMatch = CMAKE_DIAG_RE.exec(line);
      if (cmakeMatch) {
        const severity = normalizeSeverity(cmakeMatch[1]!);
        const file = cmakeMatch[2]?.trim() || 'CMakeLists.txt';
        const lineNum = cmakeMatch[3] ? Number.parseInt(cmakeMatch[3], 10) : undefined;
        let message = cmakeMatch[4]?.trim() ?? '';
        if (message.length === 0 && i + 1 < lines.length) {
          const nextLine = (lines[i + 1] ?? '').trim();
          if (nextLine.length > 0) {
            message = nextLine;
            i += 1;
          }
        }
        pushDiagnostic({
          severity,
          file,
          ...(lineNum !== undefined ? { line: lineNum } : {}),
          code: 'CMAKE',
          message: message.length > 0 ? message : `CMake ${severity}`,
        });
        continue;
      }

      const toolMatch = TOOL_ERROR_RE.exec(line);
      if (toolMatch) {
        const tool = toolMatch[1]!;
        const severity = normalizeSeverity(toolMatch[2]!);
        const { message, code } = extractMessageAndCode(toolMatch[3]!);
        pushDiagnostic({
          severity,
          file: tool,
          ...(code ? { code } : {}),
          message,
        });
        continue;
      }

      const linkerMatch = LINKER_REF_RE.exec(line);
      if (linkerMatch) {
        const file = linkerMatch[1]!.trim();
        const lineNum = linkerMatch[2] ? Number.parseInt(linkerMatch[2], 10) : undefined;
        pushDiagnostic({
          severity: 'error',
          file,
          ...(lineNum !== undefined ? { line: lineNum } : {}),
          code: 'LD',
          message: linkerMatch[3]!.trim(),
        });
        continue;
      }

      const noCol = CLANG_DIAG_NO_COL_RE.exec(line);
      if (noCol) {
        const file = noCol[1]!.trim();
        const lineNum = Number.parseInt(noCol[2]!, 10);
        const severity = normalizeSeverity(noCol[3]!);
        const { message, code } = extractMessageAndCode(noCol[5]!, noCol[4]);
        pushDiagnostic({
          severity,
          file,
          line: lineNum,
          ...(code ? { code } : {}),
          message,
        });
      }
    }
  };

  scanText(stderr);
  scanText(stdout);

  return diagnostics;
}

function classifySanitizerKind(text: string): SanitizerIssueKind {
  const lower = text.toLowerCase();
  if (/uninitialized|initcheck|read\s+from\s+uninitialized/.test(lower)) {
    return 'uninitialized_read';
  }
  if (
    /sync\s*error|synccheck|unmatched\s+set_flag|wait_flag|pipe[_\s]+barrier|deadlock|barrier\s+error/.test(
      lower,
    )
  ) {
    return 'sync_error';
  }
  if (/unaligned|misaligned|alignment\s+(?:error|fault|violation)/.test(lower)) {
    return 'misaligned_access';
  }
  if (/out[-_\s]?of[-_\s]?bounds|oob\b|buffer\s+overflow|exceeds\s+allocated/.test(lower)) {
    return 'out_of_bounds';
  }
  if (/illegal\s+read|invalid\s+read|unauthorized\s+read/.test(lower)) {
    return 'illegal_read';
  }
  if (/illegal\s+write|invalid\s+write|unauthorized\s+write/.test(lower)) {
    return 'illegal_write';
  }
  if (
    /\brace\b|\bhazard\b|\bdcci\b|\bwaw\b|\bwar\b|raw\s+hazard|core\s+overwrite|multi-?core\s+overwrite|race_or_core_overwrite/.test(
      lower,
    )
  ) {
    return 'race_or_core_overwrite';
  }
  if (/memory\s+leak|leaked\s+\d+\s+byte|direct\s+leak|indirect\s+leak/.test(lower)) {
    return 'memory_leak';
  }
  return 'other';
}

const SANITIZER_HEADER_RE =
  /^(?:=+\s*(?:ERROR|LEAK)\s*:\s*|\[ERROR\]\s*|ERROR\s*:\s*|Direct leak of\s+|Indirect leak of\s+)(.+)$/i;
const SANITIZER_ADDRESS_RE = /\b(0x[0-9a-fA-F]{4,})\b/;
const SANITIZER_KERNEL_RE = /(?:kernel(?:\s+name)?\s*[:=]\s*|in\s+kernel\s+)([A-Za-z0-9_]+)/i;
const SANITIZER_LOCATION_RE =
  /(?:location\s*[:=]\s*|at\s+)([A-Za-z0-9_./\\:-]+:\d+(?::\d+)?)/i;
const SANITIZER_SUMMARY_COUNT_RE =
  /(?:ERROR\s+SUMMARY|msSanitizer(?:\s+SUMMARY)?|Summary)\s*:\s*(\d+)\s+error/i;
const SANITIZER_NO_ERROR_RE = /(?:Sanitizer finished[^\n]*)?No error detected/i;
const SANITIZER_COMPLETION_RE =
  /(?:Sanitizer finished[^\n]*(?:No error detected|\d+\s+error[^\n]*)|ERROR\s+SUMMARY\s*:\s*\d+\s+errors?[^\n]*|msSanitizer(?:\s+SUMMARY)?\s*:\s*\d+\s+errors?[^\n]*|Summary\s*:\s*\d+\s+error[^\n]*|No error detected)/i;
const EXECUTED_CASES_ENV_RE = /MULTIOPS_EXECUTED_CASES=([A-Za-z0-9_.:,+-]+)/;
const EXECUTED_CASES_BENCH_RE = /multiops_bench ok \([^)]*cases:\s*([^)]*)\)/i;

/**
 * Extract the concrete verification case IDs a driver reports as executed. Supports both
 * the Python driver's `MULTIOPS_EXECUTED_CASES=` line and `bench_main`'s completion line.
 */
export function extractExecutedCaseIds(output: string): string[] {
  const envMatch = EXECUTED_CASES_ENV_RE.exec(output);
  if (envMatch?.[1]) {
    return envMatch[1]
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
  }
  const benchMatch = EXECUTED_CASES_BENCH_RE.exec(output);
  if (benchMatch?.[1]) {
    return benchMatch[1]
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
  }
  return [];
}

/**
 * Parse Ascend CANN `msSanitizer` output into structured memory and race diagnostics.
 */
export function parseMsSanitizerReport(output: string): SanitizerResult {
  const lines = output.split(/\r?\n/);
  const issues: SanitizerIssue[] = [];
  let current: SanitizerIssue | null = null;
  let declaredErrorCount: number | undefined;

  const flushCurrent = (): void => {
    if (current) {
      issues.push(current);
      current = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      flushCurrent();
      continue;
    }

    const summaryMatch = SANITIZER_SUMMARY_COUNT_RE.exec(line);
    if (summaryMatch?.[1]) {
      declaredErrorCount = Number.parseInt(summaryMatch[1], 10);
      flushCurrent();
      continue;
    }

    if (SANITIZER_NO_ERROR_RE.test(line)) {
      if (declaredErrorCount === undefined) {
        declaredErrorCount = 0;
      }
      flushCurrent();
      continue;
    }

    if (/^=+$/.test(line)) {
      flushCurrent();
      continue;
    }

    const headerMatch = SANITIZER_HEADER_RE.exec(line);
    if (headerMatch?.[1]) {
      flushCurrent();
      const message = headerMatch[1].replace(/=+$/, '').trim();
      const addrMatch = SANITIZER_ADDRESS_RE.exec(line);
      const kernelMatch = SANITIZER_KERNEL_RE.exec(line);
      const locMatch = SANITIZER_LOCATION_RE.exec(line);
      current = {
        kind: classifySanitizerKind(line),
        message: message.length > 0 ? message : line,
        ...(addrMatch?.[1] ? { address: addrMatch[1] } : {}),
        ...(kernelMatch?.[1] ? { kernelName: kernelMatch[1] } : {}),
        ...(locMatch?.[1] ? { sourceLocation: locMatch[1] } : {}),
      };
      continue;
    }

    // Inline error lines like "Invalid write of size 4 at 0x... in kernel ..."
    if (
      /^(?:illegal|invalid)\s+(?:read|write)|out[-_\s]?of[-_\s]?bounds|(?:mis|un)aligned\s+access|race\s+condition|core\s+overwrite|uninitialized\s+(?:read|access)|read\s+from\s+uninitialized|sync\s+error|unmatched\s+(?:set_flag|wait_flag)|deadlock|missing\s+dcci|data\s+race|hazard/i.test(
        line,
      )
    ) {
      flushCurrent();
      const addrMatch = SANITIZER_ADDRESS_RE.exec(line);
      const kernelMatch = SANITIZER_KERNEL_RE.exec(line);
      const locMatch = SANITIZER_LOCATION_RE.exec(line);
      current = {
        kind: classifySanitizerKind(line),
        message: line,
        ...(addrMatch?.[1] ? { address: addrMatch[1] } : {}),
        ...(kernelMatch?.[1] ? { kernelName: kernelMatch[1] } : {}),
        ...(locMatch?.[1] ? { sourceLocation: locMatch[1] } : {}),
      };
      continue;
    }

    if (current) {
      if (!current.address) {
        const addrMatch = SANITIZER_ADDRESS_RE.exec(line);
        if (addrMatch?.[1]) {
          current.address = addrMatch[1];
        }
      }
      if (!current.kernelName) {
        const kernelMatch = SANITIZER_KERNEL_RE.exec(line);
        if (kernelMatch?.[1]) {
          current.kernelName = kernelMatch[1];
        }
      }
      if (!current.sourceLocation) {
        const locMatch = SANITIZER_LOCATION_RE.exec(line);
        if (locMatch?.[1]) {
          current.sourceLocation = locMatch[1];
        }
      }
    }
  }
  flushCurrent();

  if (issues.length === 0 && declaredErrorCount !== undefined && declaredErrorCount > 0) {
    issues.push({
      kind: 'other',
      message: `msSanitizer reported ${declaredErrorCount} error(s) without detailed stack frame`,
    });
  }

  const issueCount = issues.length;
  const completionMatch = SANITIZER_COMPLETION_RE.exec(output);
  const completedSummary = completionMatch?.[0]?.trim();
  const completed = completedSummary !== undefined || declaredErrorCount !== undefined;
  const declaredZero = declaredErrorCount ?? 0;
  const zeroError = completed && issueCount === 0 && declaredZero === 0;
  const rawSummary = !completed
    ? 'msSanitizer produced no recognizable completion summary'
    : zeroError
      ? 'msSanitizer: 0 error(s) detected'
      : `msSanitizer: ${issueCount} error(s) detected`;
  const executedCaseIds = extractExecutedCaseIds(output);

  return SanitizerResultSchema.parse({
    passed: zeroError,
    zeroError,
    issueCount,
    issues,
    rawSummary,
    ...(completedSummary !== undefined ? { completedSummary } : {}),
    completed,
    ...(executedCaseIds.length > 0 ? { executedCaseIds } : {}),
  });
}

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parseCsvRows(raw: string): Array<Record<string, unknown>> {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) {
    return [];
  }
  const headers = splitCsvLine(lines[0]!);
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 1; i < lines.length; i += 1) {
    const values = splitCsvLine(lines[i]!);
    if (values.length === 0 || (values.length === 1 && values[0] === '')) {
      continue;
    }
    const row: Record<string, unknown> = {};
    for (let col = 0; col < headers.length; col += 1) {
      const header = headers[col];
      if (header && header.length > 0) {
        row[header] = values[col] ?? '';
      }
    }
    rows.push(row);
  }
  return rows;
}

function normalizeRowKeys(row: Record<string, unknown>): {
  values: Map<string, unknown>;
  percentKeys: Set<string>;
} {
  const values = new Map<string, unknown>();
  const percentKeys = new Set<string>();
  for (const [k, v] of Object.entries(row)) {
    const norm = k.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    values.set(norm, v);
    if (/\(%\)\s*$/.test(k.trim())) {
      percentKeys.add(norm);
    }
  }
  return { values, percentKeys };
}

function parseNumericValue(
  value: unknown,
  normalizePercentRatio: boolean,
  forcePercentDivide = false,
): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return undefined;
    }
    if (forcePercentDivide || (normalizePercentRatio && value > 1 && value <= 100)) {
      return value / 100;
    }
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed === 'N/A' || trimmed === '-') {
      return undefined;
    }
    const hasPercent = trimmed.endsWith('%');
    const numericPart = hasPercent ? trimmed.slice(0, -1).trim() : trimmed;
    const parsed = Number(numericPart);
    if (!Number.isFinite(parsed)) {
      return undefined;
    }
    if (forcePercentDivide || hasPercent || (normalizePercentRatio && parsed > 1 && parsed <= 100)) {
      return parsed / 100;
    }
    return parsed;
  }
  return undefined;
}

function pickField(
  normRow: { values: Map<string, unknown>; percentKeys: Set<string> },
  candidates: readonly string[],
  normalizePercentRatio: boolean,
): number | undefined {
  for (const key of candidates) {
    const raw = normRow.values.get(key);
    if (raw !== undefined) {
      const num = parseNumericValue(
        raw,
        normalizePercentRatio,
        normRow.percentKeys.has(key),
      );
      if (num !== undefined) {
        return num;
      }
    }
  }
  return undefined;
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function classifyPrimaryBottleneck(metrics: {
  cubeUtil: number;
  vectorUtil: number;
  scalarRatio: number;
  mteRatio: number;
  bubbleRatio: number;
  syncRatio: number;
  memoryAmplification: number;
}): PrimaryBottleneck {
  const {
    cubeUtil,
    vectorUtil,
    mteRatio,
    bubbleRatio,
    syncRatio,
    memoryAmplification,
  } = metrics;

  if (syncRatio >= 0.25 && syncRatio >= mteRatio && syncRatio >= bubbleRatio) {
    return 'sync_overhead';
  }
  if (
    mteRatio >= 0.45 ||
    (memoryAmplification >= 2.0 && mteRatio >= 0.35 && mteRatio >= cubeUtil && mteRatio >= vectorUtil)
  ) {
    return 'memory_gm_ub';
  }
  if (bubbleRatio >= 0.18 && bubbleRatio >= cubeUtil * 0.4 && bubbleRatio >= vectorUtil * 0.4) {
    return 'pipeline_bubble';
  }
  if (cubeUtil >= 0.55 && cubeUtil >= vectorUtil) {
    return 'compute_cube';
  }
  if (vectorUtil >= 0.55 && vectorUtil > cubeUtil) {
    return 'compute_vector';
  }
  if (
    mteRatio < 0.35 &&
    bubbleRatio < 0.15 &&
    syncRatio < 0.15 &&
    (cubeUtil >= 0.35 || vectorUtil >= 0.35)
  ) {
    return 'balanced';
  }
  if (mteRatio >= cubeUtil && mteRatio >= vectorUtil && mteRatio >= bubbleRatio) {
    return 'memory_gm_ub';
  }
  if (bubbleRatio >= cubeUtil && bubbleRatio >= vectorUtil) {
    return 'pipeline_bubble';
  }
  return cubeUtil >= vectorUtil ? 'compute_cube' : 'compute_vector';
}

/**
 * Parse `msprof` summary text into raw rows. Returns an empty array when no valid
 * CSV/JSON rows are present (callers must fail closed instead of fabricating metrics).
 */
export function parseMsprofRows(rawCsvOrJson: string): Array<Record<string, unknown>> {
  const trimmed = rawCsvOrJson.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is Record<string, unknown> => typeof item === 'object' && item !== null,
      );
    }
    if (typeof parsed === 'object' && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      const nested = obj.rows ?? obj.data ?? obj.op_summary ?? obj.summary;
      if (Array.isArray(nested)) {
        return nested.filter(
          (item): item is Record<string, unknown> => typeof item === 'object' && item !== null,
        );
      }
      return [obj];
    }
    return [];
  }
  return parseCsvRows(trimmed);
}

/**
 * True only when the raw msprof payload yields at least one row carrying a positive
 * task duration. This is the gate that prevents a missing CSV from being back-filled
 * with the Python-side latency and default utilisation ratios.
 */
export function hasValidMsprofMeasurement(rawCsvOrJson: string): boolean {
  let rows: Array<Record<string, unknown>>;
  try {
    rows = parseMsprofRows(rawCsvOrJson);
  } catch {
    return false;
  }
  for (const row of rows) {
    const norm = normalizeRowKeys(row);
    const latUs = pickField(
      norm,
      ['task_duration_us', 'duration_us', 'medianlatencyus', 'median_latency_us', 'task_duration'],
      false,
    );
    if (latUs !== undefined && latUs > 0) {
      return true;
    }
    const latNs = pickField(norm, ['task_duration_ns', 'duration_ns'], false);
    if (latNs !== undefined && latNs > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Parse `msprof` `op_summary` CSV or JSON output and classify the primary hardware bottleneck.
 */
export function parseMsprofSummary(
  rawCsvOrJson: string,
  fallbackMedianLatencyUs: number,
): ProfilingBottleneckSummary {
  const trimmed = rawCsvOrJson.trim();
  let rows: Array<Record<string, unknown>> = [];
  try {
    rows = parseMsprofRows(trimmed);
  } catch {
    rows = [];
  }

  const latencies: number[] = [];
  const cubeUtils: number[] = [];
  const vectorUtils: number[] = [];
  const scalarRatios: number[] = [];
  const mteRatios: number[] = [];
  const bubbleRatios: number[] = [];
  const syncRatios: number[] = [];
  const memAmps: number[] = [];

  for (const row of rows) {
    const norm = normalizeRowKeys(row);
    const taskTypeRaw = String(norm.values.get('task_type') ?? '').toUpperCase();
    const aicTimeUs = pickField(norm, ['aicore_time_us', 'aic_time_us'], false);
    const aivTimeUs = pickField(norm, ['aiv_time_us'], false);
    const isVectorTask =
      taskTypeRaw.includes('VECTOR') ||
      (aivTimeUs !== undefined && aivTimeUs > 0 && (aicTimeUs === undefined || aicTimeUs === 0));
    const isCubeTask =
      (taskTypeRaw === 'AI_CORE' || taskTypeRaw.includes('CUBE')) && !isVectorTask;

    let latUs = pickField(
      norm,
      ['task_duration_us', 'duration_us', 'medianlatencyus', 'median_latency_us', 'task_duration'],
      false,
    );
    if (latUs === undefined) {
      const latNs = pickField(norm, ['task_duration_ns', 'duration_ns'], false);
      if (latNs !== undefined) {
        latUs = latNs / 1000;
      }
    }
    if (latUs !== undefined && latUs > 0) {
      latencies.push(latUs);
    }

    const cube = pickField(
      norm,
      ['aic_mac_ratio', 'aic_cube_ratio', 'mac_ratio', 'cube_utilization', 'cubeutil'],
      true,
    );
    if (cube !== undefined) {
      cubeUtils.push(clampUnit(cube));
    }

    const vec = pickField(
      norm,
      isVectorTask
        ? ['aiv_vec_ratio', 'aic_vec_ratio', 'vec_utilization', 'vectorutil', 'vec_ratio']
        : ['aic_vec_ratio', 'aiv_vec_ratio', 'vec_utilization', 'vectorutil', 'vec_ratio'],
      true,
    );
    if (vec !== undefined) {
      vectorUtils.push(clampUnit(vec));
    }

    const scalar = pickField(
      norm,
      isVectorTask
        ? ['aiv_scalar_ratio', 'aic_scalar_ratio', 'scalar_ratio', 'scalarratio']
        : isCubeTask
          ? ['aic_scalar_ratio', 'aiv_scalar_ratio', 'scalar_ratio', 'scalarratio']
          : ['aiv_scalar_ratio', 'aic_scalar_ratio', 'scalar_ratio', 'scalarratio'],
      true,
    );
    if (scalar !== undefined) {
      scalarRatios.push(clampUnit(scalar));
    }

    const explicitMte = pickField(norm, ['mte_ratio', 'mteratio'], true);
    if (explicitMte !== undefined) {
      mteRatios.push(clampUnit(explicitMte));
    } else {
      const mteCandidates = isVectorTask
        ? [
            pickField(norm, ['aiv_mte2_ratio', 'mte2_ratio', 'aic_mte2_ratio'], true),
            pickField(norm, ['aiv_mte3_ratio', 'mte3_ratio', 'aic_mte3_ratio'], true),
            pickField(norm, ['aiv_mte1_ratio', 'mte1_ratio', 'aic_mte1_ratio'], true),
          ]
        : [
            pickField(norm, ['aic_mte2_ratio', 'aiv_mte2_ratio', 'mte2_ratio'], true),
            pickField(norm, ['aic_mte3_ratio', 'aiv_mte3_ratio', 'mte3_ratio'], true),
            pickField(norm, ['aic_mte1_ratio', 'aiv_mte1_ratio', 'mte1_ratio'], true),
          ];
      const validMte = mteCandidates.filter((v): v is number => v !== undefined);
      if (validMte.length > 0) {
        mteRatios.push(clampUnit(Math.max(...validMte)));
      }
    }

    let bubble = pickField(
      norm,
      ['pipe_bubble_ratio', 'aic_pipe_bubble_ratio', 'aiv_pipe_bubble_ratio', 'bubble_ratio', 'bubbleratio'],
      true,
    );
    if (bubble === undefined && latUs !== undefined && latUs > 0) {
      const activeCoreTime = isVectorTask
        ? aivTimeUs
        : aicTimeUs !== undefined && aivTimeUs !== undefined
          ? Math.max(aicTimeUs, aivTimeUs)
          : (aicTimeUs ?? aivTimeUs);
      if (activeCoreTime !== undefined && activeCoreTime >= 0 && latUs >= activeCoreTime) {
        bubble = (latUs - activeCoreTime) / latUs;
      }
    }
    if (bubble !== undefined) {
      bubbleRatios.push(clampUnit(bubble));
    }

    let sync = pickField(
      norm,
      ['sync_ratio', 'pipe_sync_ratio', 'aic_wait_ratio', 'aiv_wait_ratio', 'wait_ratio'],
      true,
    );
    if (sync === undefined && latUs !== undefined && latUs > 0) {
      const waitUs = pickField(norm, ['task_wait_time_us'], false);
      if (waitUs !== undefined && waitUs >= 0) {
        sync = waitUs / latUs;
      }
    }
    if (sync !== undefined) {
      syncRatios.push(clampUnit(sync));
    }

    const memAmp = pickField(
      norm,
      ['gm_bw_amplification', 'memory_amplification', 'memoryamplification', 'bw_amplification'],
      false,
    );
    if (memAmp !== undefined && memAmp >= 0) {
      memAmps.push(memAmp);
    }
  }

  const medianLatencyUs = median(latencies) ?? fallbackMedianLatencyUs;
  const cubeUtil = round4(clampUnit(median(cubeUtils) ?? 0));
  const vectorUtil = round4(clampUnit(median(vectorUtils) ?? 0));
  const scalarRatio = round4(clampUnit(median(scalarRatios) ?? 0));
  const mteRatio = round4(clampUnit(median(mteRatios) ?? 0));
  const bubbleRatio = round4(clampUnit(median(bubbleRatios) ?? 0));
  const syncRatio = round4(clampUnit(median(syncRatios) ?? 0));
  const memoryAmplification = round4(Math.max(0, median(memAmps) ?? 1));

  const primaryBottleneck = classifyPrimaryBottleneck({
    cubeUtil,
    vectorUtil,
    scalarRatio,
    mteRatio,
    bubbleRatio,
    syncRatio,
    memoryAmplification,
  });

  return ProfilingBottleneckSummarySchema.parse({
    medianLatencyUs,
    cubeUtil,
    vectorUtil,
    scalarRatio,
    mteRatio,
    bubbleRatio,
    memoryAmplification,
    primaryBottleneck,
  });
}

export const MULTIOPS_JSON_BEGIN_MARKER = '__MULTIOPS_JSON_BEGIN__';
export const MULTIOPS_JSON_END_MARKER = '__MULTIOPS_JSON_END__';

/**
 * Extract a marked JSON payload from Python runner stdout.
 */
export function extractMarkedJsonPayload(stdout: string): unknown {
  const beginIdx = stdout.lastIndexOf(MULTIOPS_JSON_BEGIN_MARKER);
  if (beginIdx === -1) {
    throw new Error(
      `Missing ${MULTIOPS_JSON_BEGIN_MARKER} marker in runner stdout`,
    );
  }
  const afterBegin = beginIdx + MULTIOPS_JSON_BEGIN_MARKER.length;
  const endIdx = stdout.indexOf(MULTIOPS_JSON_END_MARKER, afterBegin);
  if (endIdx === -1) {
    throw new Error(
      `Missing ${MULTIOPS_JSON_END_MARKER} marker in runner stdout`,
    );
  }
  const jsonText = stdout.slice(afterBegin, endIdx).trim();
  if (jsonText.length === 0) {
    throw new Error('Empty JSON payload between MultiOps markers');
  }
  return JSON.parse(jsonText) as unknown;
}

/**
 * Parse and schema-validate the structured double-golden AccuracyResult printed by the Python driver.
 */
export function parseDoubleGoldenJsonOutput(stdout: string): AccuracyResult {
  const raw = extractMarkedJsonPayload(stdout);
  return AccuracyResultSchema.parse(raw);
}
