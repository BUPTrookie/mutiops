import type {
  FrozenSpecContract,
  HardwareDiagnosticDetails,
  SimulatorProfileResult,
} from '@multiops/contracts';
import { buildCaseManifest, type ManifestCase, type ManifestTensor } from './case-manifest.js';

type CsvRow = Record<string, string>;
type Interval = [number, number];

function normKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw !== 'string') {
    return undefined;
  }
  const s = raw.trim();
  if (s.length === 0) {
    return undefined;
  }
  const upper = s.toUpperCase();
  if (upper === 'NA' || upper === 'N/A' || upper === 'NAN' || upper === 'NONE' || s === '-') {
    return undefined;
  }
  const num = Number(s);
  return Number.isFinite(num) ? num : undefined;
}

function parseCsvRows(text: string | undefined): CsvRow[] {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return [];
  }
  const src = text.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      field = '';
      records.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }
  let header: string[] | undefined;
  const rows: CsvRow[] = [];
  for (const record of records) {
    if (record.every((cell) => cell.trim().length === 0)) {
      continue;
    }
    if (header === undefined) {
      header = record.map((cell) => cell.trim());
      continue;
    }
    const obj: CsvRow = {};
    for (let idx = 0; idx < header.length; idx += 1) {
      const key = normKey(header[idx] ?? '');
      if (key.length === 0) {
        continue;
      }
      const value = (record[idx] ?? '').trim();
      if (value.length > 0 || obj[key] === undefined) {
        obj[key] = value;
      }
    }
    if (Object.values(obj).some((value) => value.length > 0)) {
      rows.push(obj);
    }
  }
  return rows;
}

function pickNumber(row: CsvRow, candidates: readonly string[]): number | undefined {
  for (const candidate of candidates) {
    const nk = normKey(candidate);
    if (nk in row) {
      const parsed = parseFiniteNumber(row[nk]);
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }
  for (const candidate of candidates) {
    const nk = normKey(candidate);
    if (nk.length === 0) {
      continue;
    }
    for (const [rk, rv] of Object.entries(row)) {
      if (rk.includes(nk)) {
        const parsed = parseFiniteNumber(rv);
        if (parsed !== undefined) {
          return parsed;
        }
      }
    }
  }
  return undefined;
}

function pickString(row: CsvRow, candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    const nk = normKey(candidate);
    const value = row[nk];
    if (value !== undefined && value.length > 0) {
      const upper = value.toUpperCase();
      if (upper !== 'NA' && upper !== 'N/A') {
        return value;
      }
    }
  }
  return undefined;
}

function average(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  return roundTo(values.reduce((sum, value) => sum + value, 0) / values.length, 6);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

interface ExtractedStdoutReports {
  rooflineSummary?: string;
  performanceAdvice: string[];
  basic: Partial<HardwareDiagnosticDetails>;
}

function extractStdoutReports(stdout: string): ExtractedStdoutReports {
  const result: ExtractedStdoutReports = { performanceAdvice: [], basic: {} };
  if (stdout.trim().length === 0) {
    return result;
  }
  const roofMatch =
    /RoofLine Summary Report:\s*([\s\S]*?)(?:\n\[INFO\]|\n===|$)/i.exec(stdout);
  if (roofMatch !== null) {
    const lines = (roofMatch[1] ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length > 0) {
      result.rooflineSummary = lines.slice(0, 4).join(' ; ');
    }
  }
  const perfMatch =
    /Performance Summary Report:\s*([\s\S]*?)(?:\n\[INFO\]|\n===|$)/i.exec(stdout);
  if (perfMatch !== null) {
    for (const rawLine of (perfMatch[1] ?? '').split(/\r?\n/)) {
      const clean = rawLine.trim().replace(/^\d+\)\s*/, '');
      if (clean.length > 0) {
        result.performanceAdvice.push(clean);
      }
    }
  }
  const occupancyMatch =
    /Occupancy Summary Report:\s*([\s\S]*?)(?:\n\[INFO\]|\n===|$)/i.exec(stdout);
  if (occupancyMatch !== null) {
    const lines = (occupancyMatch[1] ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^\d+\)\s*/, ''))
      .filter((line) => line.length > 0 && !/^Occupancy Summary Report/i.test(line));
    for (const line of lines.slice(0, 4)) {
      if (!result.performanceAdvice.includes(line)) {
        result.performanceAdvice.push(`[Occupancy] ${line}`);
      }
    }
  }
  type BasicKey =
    | 'opName'
    | 'opType'
    | 'deviceTaskDurationUs'
    | 'blockDim'
    | 'currentFreqMhz'
    | 'ratedFreqMhz';
  const patterns: Array<[RegExp, BasicKey]> = [
    [/Op Name:\s*(.+)/, 'opName'],
    [/Op Type:\s*(.+)/, 'opType'],
    [/Task Duration\(us\):\s*([0-9.eE+-]+)/, 'deviceTaskDurationUs'],
    [/Block Dim:\s*(\d+)/, 'blockDim'],
    [/Current Freq(?:\(MHz\))?:\s*([0-9.]+)/, 'currentFreqMhz'],
    [/Rated Freq(?:\(MHz\))?:\s*([0-9.]+)/, 'ratedFreqMhz'],
  ];
  for (const [pattern, key] of patterns) {
    const match = pattern.exec(stdout);
    if (match === null) {
      continue;
    }
    const raw = (match[1] ?? '').trim();
    if (key === 'blockDim') {
      const num = parseFiniteNumber(raw);
      if (num !== undefined) {
        result.basic.blockDim = Math.trunc(num);
      }
    } else if (
      key === 'deviceTaskDurationUs' ||
      key === 'currentFreqMhz' ||
      key === 'ratedFreqMhz'
    ) {
      const num = parseFiniteNumber(raw);
      if (num !== undefined) {
        result.basic[key] = num;
      }
    } else {
      result.basic[key] = raw;
    }
  }
  return result;
}

function parseMemQuantity(raw: string): { value: number; unitBytes?: number } | undefined {
  const s = raw.trim();
  if (s.length === 0) {
    return undefined;
  }
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([A-Za-z]*)$/.exec(s);
  if (match === null) {
    return undefined;
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value)) {
    return undefined;
  }
  const unit = (match[2] ?? '').toLowerCase();
  if (unit.length === 0 || unit === 'b' || unit === 'byte' || unit === 'bytes') {
    return { value, unitBytes: 1 };
  }
  if (unit === 'kb' || unit === 'kib') {
    return { value, unitBytes: 1024 };
  }
  if (unit === 'mb' || unit === 'mib') {
    return { value, unitBytes: 1024 * 1024 };
  }
  if (unit === 'gb' || unit === 'gib') {
    return { value, unitBytes: 1024 * 1024 * 1024 };
  }
  return undefined;
}

function isGmMemoryColumn(key: string): boolean {
  const hasGmToken =
    /(?:^|_)(gm|global_mem|main_mem|hbm)(?:_|$)/.test(key) ||
    key.includes('gm_read') ||
    key.includes('gm_write') ||
    key.startsWith('read_') ||
    key.startsWith('write_');
  if (!hasGmToken) {
    return false;
  }
  const isBandwidthLike =
    /(?:^|_)(bw|bandwidth|rate|throughput|ratio|pct|percent|time|latency)(?:_|$)/.test(key) ||
    key.includes('_gb_s') ||
    key.includes('_mb_s') ||
    key.endsWith('_gb_s') ||
    key.endsWith('_b_s');
  return !isBandwidthLike;
}

function memoryColumnMultiplier(key: string): number {
  if (/(?:^|_)gb(?:_|$)/.test(key)) {
    return 1024 * 1024 * 1024;
  }
  if (/(?:^|_)mb(?:_|$)/.test(key)) {
    return 1024 * 1024;
  }
  if (/(?:^|_)kb(?:_|$)/.test(key)) {
    return 1024;
  }
  return 1;
}

function parseMemoryColumnQuantity(
  key: string,
  raw: string,
): number | undefined {
  const parsed = parseMemQuantity(raw);
  if (parsed === undefined || parsed.value < 0) {
    return undefined;
  }
  const cellUnit = parsed.unitBytes;
  if (raw.trim() !== String(parsed.value) && cellUnit !== undefined && cellUnit !== 1) {
    return parsed.value * cellUnit;
  }
  const text = raw.trim();
  if (/[A-Za-z]/.test(text)) {
    return parsed.value * (cellUnit ?? 1);
  }
  return parsed.value * memoryColumnMultiplier(key);
}

export interface MsprofOpDeviceDiagnosticsInput {
  opBasicInfoCsv?: string;
  pipeUtilizationCsv?: string;
  resourceConflictCsv?: string;
  memoryUbCsv?: string;
  l2CacheCsv?: string;
  memoryCsv?: string;
  memoryL0Csv?: string;
  arithmeticCsv?: string;
  stdout?: string;
  hostEventMedianUs?: number;
  minBytes?: number;
  replayMode?: 'kernel_warm' | 'application_cold';
  /** Raw `dump/fdata` text from a debug `msprof op --aic-metrics=Source` run. */
  sourceFdata?: string;
  /** Batched `llvm-symbolizer` output for the fdata offsets. */
  sourceSymbolizer?: string;
  /** Optional kernel symbol filter matching `op_basic_info.txt` Op Name. */
  sourceOpName?: string;
}

export interface SourceHotspotParseInput {
  fdata?: string;
  symbolizer?: string;
  opName?: string;
  limit?: number;
}

interface ParsedSourceFrame {
  instruction?: string;
  file?: string;
  line?: number;
}

function looksLikeSourceLocation(line: string): boolean {
  if (line === '??' || line === '??:?' || line === '?:?') return true;
  return /^.+:\d*(?::\d+)?$/.test(line) && !/::/.test(line.replace(/^[A-Za-z]:[\\/].*/, ''));
}

function parseSymbolizerFrames(block: string): ParsedSourceFrame[] {
  const frames: ParsedSourceFrame[] = [];
  let pendingFunction: string | undefined;
  let lastFunction: string | undefined;
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (looksLikeSourceLocation(line) && !line.startsWith('@@OFFSET')) {
      let file: string | undefined;
      let lineNum: number | undefined;
      const locMatch = /^(.*?):(\d+)(?::\d+)?$/.exec(line);
      if (locMatch !== null) {
        const rawFile = (locMatch[1] ?? '').trim();
        const parsedLine = Number(locMatch[2]);
        if (rawFile.length > 0 && rawFile !== '??' && !rawFile.startsWith('?')) {
          file = rawFile;
        }
        if (Number.isFinite(parsedLine) && parsedLine > 0) {
          lineNum = Math.trunc(parsedLine);
        }
      }
      const instruction = pendingFunction ?? lastFunction;
      if (file !== undefined && lineNum !== undefined) {
        frames.push({
          ...(instruction !== undefined ? { instruction } : {}),
          file,
          line: lineNum,
        });
      }
      pendingFunction = undefined;
      continue;
    }
    if (line === '??' || line.startsWith('?') && line.length <= 2) {
      pendingFunction = undefined;
      continue;
    }
    pendingFunction = line;
    lastFunction = line;
  }
  return frames;
}

function sanitizeSourceBasename(file: string): string | undefined {
  const normalized = file.replace(/\\/g, '/');
  const base = normalized.split('/').filter((part) => part.length > 0).pop();
  if (base === undefined || base.length === 0 || base === '??' || base === '?') {
    return undefined;
  }
  return base;
}

/**
 * Pure parser for opt-in `Source` PC-sampling hotspots. Consumes `dump/fdata`
 * basic-block counts plus `llvm-symbolizer` output, filters to the profiled
 * kernel, sanitizes source locations to `basename:line`, and returns strict
 * Top-N compact entries (no absolute paths or reference source paths).
 */
export function parseMsprofOpSourceHotspots(
  input: SourceHotspotParseInput,
): NonNullable<HardwareDiagnosticDetails['deviceSourceHotspots']> | undefined {
  const fdata = input.fdata ?? '';
  const symbolizer = input.symbolizer ?? '';
  if (fdata.trim().length === 0 || symbolizer.trim().length === 0) {
    return undefined;
  }
  const opName = (input.opName ?? '').trim();
  interface RawSample {
    func: string;
    offset: number;
    count: number;
  }
  const rawSamples: RawSample[] = [];
  for (const rawLine of fdata.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const tokens = line.split(/\s+/);
    if (tokens.length < 4) continue;
    const func = tokens.slice(1, -2).join(' ');
    const offsetToken = tokens[tokens.length - 2] ?? '';
    const countToken = tokens[tokens.length - 1] ?? '';
    if (!/^(?:0[xX])?[0-9a-fA-F]+$/.test(offsetToken)) continue;
    if (!/^\d+$/.test(countToken)) continue;
    const offset = Number.parseInt(offsetToken, 16);
    const count = Number.parseInt(countToken, 10);
    if (!Number.isFinite(offset) || !Number.isFinite(count) || count <= 0) continue;
    if (func.length === 0 || /^no_lbr$/i.test(func)) continue;
    rawSamples.push({ func, offset, count });
  }
  let targetSamples = rawSamples;
  if (opName.length > 0) {
    const exact = rawSamples.filter((sample) => sample.func === opName);
    if (exact.length > 0) {
      targetSamples = exact;
    } else {
      const fuzzy = rawSamples.filter(
        (sample) => sample.func.includes(opName) || opName.includes(sample.func),
      );
      if (fuzzy.length > 0) targetSamples = fuzzy;
    }
  }
  if (targetSamples.length === 0) return undefined;

  const countsByOffset = new Map<number, number>();
  for (const sample of targetSamples) {
    countsByOffset.set(sample.offset, (countsByOffset.get(sample.offset) ?? 0) + sample.count);
  }

  const offsetKey = (value: number): string => `0x${Math.max(0, Math.trunc(value)).toString(16)}`;
  const blocks = new Map<number, string>();
  const markerRegex = /^@@OFFSET\s+(?:0[xX])?([0-9a-fA-F]+)\s*$/gm;
  const markers: Array<{ offset: number; start: number; headerEnd: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = markerRegex.exec(symbolizer)) !== null) {
    markers.push({
      offset: Number.parseInt(match[1] ?? '0', 16),
      start: match.index,
      headerEnd: match.index + match[0].length,
    });
  }
  if (markers.length > 0) {
    for (let i = 0; i < markers.length; i += 1) {
      const current = markers[i]!;
      const nextStart = i + 1 < markers.length ? markers[i + 1]!.start : symbolizer.length;
      blocks.set(current.offset, symbolizer.slice(current.headerEnd, nextStart));
    }
  } else {
    // Fallback: accept plain blank-line-separated symbolizer blocks in sorted offset order.
    const chunks = symbolizer
      .split(/\r?\n\s*\r?\n/)
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.length > 0);
    const sortedOffsets = [...countsByOffset.keys()].sort((a, b) => a - b);
    if (chunks.length === sortedOffsets.length) {
      sortedOffsets.forEach((offset, idx) => blocks.set(offset, chunks[idx] ?? ''));
    } else {
      let cursor = 0;
      for (const rawLine of symbolizer.split(/\r?\n/)) {
        const addrMatch = /^(?:addr\s*)?(?:0[xX])?([0-9a-fA-F]+)\s*$/i.exec(rawLine.trim());
        if (addrMatch !== null && rawLine.trim().startsWith('0x')) {
          cursor = Number.parseInt(addrMatch[1] ?? '0', 16);
          continue;
        }
        if (cursor !== 0 || cursor === 0) {
          const existing = blocks.get(cursor) ?? '';
          blocks.set(cursor, `${existing}${rawLine}\n`);
        }
      }
    }
  }

  interface HotspotAgg {
    location: string;
    instruction?: string;
    count: number;
  }
  const agg = new Map<string, HotspotAgg>();
  let totalCount = 0;
  for (const [offset, count] of countsByOffset.entries()) {
    const block = blocks.get(offset);
    if (block === undefined || block.trim().length === 0) continue;
    const frames = parseSymbolizerFrames(block);
    if (frames.length === 0) continue;
    const preferred =
      frames.find((frame) => frame.file !== undefined && /(?:^|[\\/])op_kernel[\\/]/i.test(frame.file)) ??
      frames.find((frame) => frame.file !== undefined) ??
      frames[0];
    if (preferred === undefined || preferred.file === undefined || preferred.line === undefined) {
      continue;
    }
    const base = sanitizeSourceBasename(preferred.file);
    if (base === undefined) continue;
    const location = `${base}:${preferred.line}`;
    const instruction =
      preferred.instruction !== undefined && preferred.instruction.length > 0
        ? preferred.instruction.slice(0, 160)
        : undefined;
    const key = `${location}\u0000${instruction ?? ''}`;
    const entry = agg.get(key) ?? {
      location,
      ...(instruction !== undefined ? { instruction } : {}),
      count: 0,
    };
    entry.count += count;
    totalCount += count;
    agg.set(key, entry);
  }
  if (agg.size === 0 || totalCount <= 0) return undefined;
  const limit = Math.max(1, Math.min(8, Math.trunc(input.limit ?? 8)));
  const sorted = [...agg.values()]
    .sort((a, b) => b.count - a.count || a.location.localeCompare(b.location))
    .slice(0, limit);
  return sorted.map((entry) => ({
    location: entry.location,
    cycles: roundTo(entry.count, 2),
    sharePct: roundTo((entry.count / totalCount) * 100, 2),
    ...(entry.instruction !== undefined ? { instruction: entry.instruction } : {}),
  }));
}

/**
 * Parse `msprof op` hardware tables plus stdout into the compact
 * {@link HardwareDiagnosticDetails} report. Pure and deterministic: no I/O.
 */
export function parseMsprofOpDeviceDiagnostics(
  input: MsprofOpDeviceDiagnosticsInput,
): HardwareDiagnosticDetails {
  const out: HardwareDiagnosticDetails = {};
  const stdout = input.stdout ?? '';
  const reports = extractStdoutReports(stdout);
  Object.assign(out, reports.basic);

  const basicRows = parseCsvRows(input.opBasicInfoCsv);
  if (basicRows.length > 0) {
    const r0 = basicRows[0]!;
    const opName = pickString(r0, ['op_name', 'name']);
    if (opName !== undefined) out.opName = opName;
    const opType = pickString(r0, ['op_type', 'type']);
    if (opType !== undefined) out.opType = opType;
    const duration = pickNumber(r0, ['task_duration_us', 'task_duration']);
    if (duration !== undefined) out.deviceTaskDurationUs = roundTo(duration, 4);
    const blockDim = pickNumber(r0, ['block_dim']);
    if (blockDim !== undefined) out.blockDim = Math.trunc(blockDim);
    const currentFreq = pickNumber(r0, ['current_freq', 'cur_freq']);
    if (currentFreq !== undefined) out.currentFreqMhz = currentFreq;
    const ratedFreq = pickNumber(r0, ['rated_freq']);
    if (ratedFreq !== undefined) out.ratedFreqMhz = ratedFreq;
  }

  if (
    typeof input.hostEventMedianUs === 'number' &&
    Number.isFinite(input.hostEventMedianUs)
  ) {
    out.hostEventMedianUs = roundTo(input.hostEventMedianUs, 4);
    if (typeof out.deviceTaskDurationUs === 'number') {
      out.launchOverheadUs = roundTo(
        Math.max(0, input.hostEventMedianUs - out.deviceTaskDurationUs),
        4,
      );
    }
  }

  const pipeRows = parseCsvRows(input.pipeUtilizationCsv);
  const coreTimes: Array<[number, number]> = [];
  const aivTimes: Array<[number, number]> = [];
  const aicTimes: Array<[number, number]> = [];
  const pipeAcc = {
    mte1ActiveBwGBs: [] as number[],
    mte2ActiveBwGBs: [] as number[],
    mte3ActiveBwGBs: [] as number[],
    fixpipeActiveBwGBs: [] as number[],
    fixpipeRatio: [] as number[],
    vecRatio: [] as number[],
    cubeRatio: [] as number[],
    scalarRatio: [] as number[],
    mte2Ratio: [] as number[],
    mte3Ratio: [] as number[],
    scalarMte2StallUs: [] as number[],
    scalarMte3StallUs: [] as number[],
    scalarUbStallUs: [] as number[],
    scalarVectorStallUs: [] as number[],
    scalarWaitUs: [] as number[],
  };
  pipeRows.forEach((row, idx) => {
    const bidVal = pickNumber(row, ['block_id']);
    const bid = bidVal !== undefined ? Math.trunc(bidVal) : idx;
    const aivTime = pickNumber(row, ['aiv_time_us']);
    if (aivTime !== undefined && aivTime > 0) {
      aivTimes.push([bid, aivTime]);
    }
    const aicTime = pickNumber(row, ['aic_time_us']);
    if (aicTime !== undefined && aicTime > 0) {
      aicTimes.push([bid, aicTime]);
    }
    const coreTime = pickNumber(row, ['aiv_time_us', 'aic_time_us', 'aicore_time_us']);
    if (coreTime !== undefined && coreTime > 0) {
      coreTimes.push([bid, coreTime]);
    }
    const columns: Array<[keyof typeof pipeAcc, string[]]> = [
      ['mte1ActiveBwGBs', ['aic_mte1_active_bw_gb_s', 'aiv_mte1_active_bw_gb_s', 'mte1_active_bw']],
      ['mte2ActiveBwGBs', ['aiv_mte2_active_bw_gb_s', 'aic_mte2_active_bw_gb_s', 'aiv_mte2_active_bw', 'aic_mte2_active_bw']],
      ['mte3ActiveBwGBs', ['aiv_mte3_active_bw_gb_s', 'aic_mte3_active_bw_gb_s', 'aiv_mte3_active_bw', 'aic_mte3_active_bw']],
      ['fixpipeActiveBwGBs', ['aic_fixpipe_active_bw_gb_s', 'aiv_fixpipe_active_bw_gb_s', 'fixpipe_active_bw']],
      ['fixpipeRatio', ['aic_fixpipe_ratio', 'fixpipe_ratio']],
      ['vecRatio', ['aiv_vec_ratio']],
      ['cubeRatio', ['aic_cube_ratio']],
      ['scalarRatio', ['aiv_scalar_ratio', 'aic_scalar_ratio']],
      ['mte2Ratio', ['aiv_mte2_ratio', 'aic_mte2_ratio']],
      ['mte3Ratio', ['aiv_mte3_ratio', 'aic_mte3_ratio']],
      ['scalarMte2StallUs', ['aiv_scalar_mte2_stall_time_us', 'aic_scalar_mte2_stall_time_us']],
      ['scalarMte3StallUs', ['aiv_scalar_mte3_stall_time_us', 'aic_scalar_mte3_stall_time_us']],
      ['scalarUbStallUs', ['aiv_scalar_stall_by_ub_time_us', 'aiv_scalar_ub_stall_time_us', 'aic_scalar_ub_stall_time_us']],
      ['scalarVectorStallUs', ['aiv_scalar_vector_stall_time_us', 'aic_scalar_vector_stall_time_us']],
      ['scalarWaitUs', ['aiv_scalar_wait_time_us', 'aic_scalar_wait_time_us']],
    ];
    for (const [dst, cols] of columns) {
      const value = pickNumber(row, cols);
      if (value !== undefined) {
        pipeAcc[dst].push(value);
      }
    }
  });

  const buildImbalance = (times: Array<[number, number]>) => {
    const values = times.map(([, time]) => time);
    const minTime = Math.min(...values);
    let slowestBlock = times[0]![0];
    let maxTime = times[0]![1];
    for (const [blockId, time] of times) {
      if (time > maxTime) {
        maxTime = time;
        slowestBlock = blockId;
      }
    }
    return {
      activeBlocks: times.length,
      minCoreTimeUs: roundTo(minTime, 4),
      medianCoreTimeUs: roundTo(median(values), 4),
      maxCoreTimeUs: roundTo(maxTime, 4),
      imbalanceRatio: minTime > 0 ? roundTo(maxTime / minTime, 4) : 1,
      slowestBlockId: slowestBlock,
    };
  };

  if (coreTimes.length > 0) {
    const imbalance = buildImbalance(coreTimes);
    if (aivTimes.length > 0 && aicTimes.length > 0) {
      out.coreImbalance = {
        ...imbalance,
        aivImbalance: buildImbalance(aivTimes),
        aicImbalance: buildImbalance(aicTimes),
      };
    } else {
      out.coreImbalance = imbalance;
    }
  }
  const pipeDetails: NonNullable<HardwareDiagnosticDetails['pipeDetails']> = {};
  let hasPipeDetail = false;
  for (const [key, values] of Object.entries(pipeAcc) as Array<
    [keyof typeof pipeAcc, number[]]
  >) {
    const avg = average(values);
    if (avg !== undefined && avg !== 0) {
      pipeDetails[key] = avg;
      hasPipeDetail = true;
    }
  }
  if (hasPipeDetail) {
    out.pipeDetails = pipeDetails;
  }

  const rcRows = parseCsvRows(input.resourceConflictCsv);
  const rcAcc: Record<string, number[]> = {
    vecTotalConflictRatio: [],
    vecBankgroupConflictRatio: [],
    vecBankConflictRatio: [],
    vecRescConflictRatio: [],
    vecMteConflictRatio: [],
    vecWaitRatio: [],
    mte2WaitRatio: [],
    mte3WaitRatio: [],
    cubeWaitRatio: [],
    mte1WaitRatio: [],
  };
  const rcColumns: Array<[keyof typeof rcAcc, string[]]> = [
    ['vecTotalConflictRatio', ['aiv_vec_total_cflt_ratio']],
    ['vecBankgroupConflictRatio', ['aiv_vec_bankgroup_cflt_ratio']],
    ['vecBankConflictRatio', ['aiv_vec_bank_cflt_ratio']],
    ['vecRescConflictRatio', ['aiv_vec_resc_cflt_ratio']],
    ['vecMteConflictRatio', ['aiv_vec_mte_cflt_ratio']],
    ['vecWaitRatio', ['aiv_vec_wait_ratio']],
    ['mte2WaitRatio', ['aiv_mte2_wait_ratio', 'aic_mte2_wait_ratio']],
    ['mte3WaitRatio', ['aiv_mte3_wait_ratio', 'aic_mte3_wait_ratio']],
    ['cubeWaitRatio', ['aic_cube_wait_ratio']],
    ['mte1WaitRatio', ['aic_mte1_wait_ratio']],
  ];
  for (const row of rcRows) {
    for (const [dst, cols] of rcColumns) {
      const value = pickNumber(row, cols);
      if (value !== undefined) {
        rcAcc[dst]!.push(value);
      }
    }
  }
  const resourceConflict: NonNullable<HardwareDiagnosticDetails['resourceConflict']> = {};
  let hasConflict = false;
  for (const [key, values] of Object.entries(rcAcc) as Array<[string, number[]]>) {
    const avg = average(values);
    if (avg !== undefined && avg !== 0) {
      (resourceConflict as Record<string, number>)[key] = avg;
      hasConflict = true;
    }
  }
  if (hasConflict) {
    out.resourceConflict = resourceConflict;
  }

  const memoryDetails: NonNullable<HardwareDiagnosticDetails['memoryDetails']> = {};
  const ubRows = parseCsvRows(input.memoryUbCsv);
  const ubColumns: Array<[string, string[]]> = [
    ['ubReadBwVectorGBs', ['aiv_ub_read_bw_vector_gb_s', 'aiv_ub_read_bw_vector', 'ub_read_bw_vector_gb_s']],
    ['ubWriteBwVectorGBs', ['aiv_ub_write_bw_vector_gb_s', 'aiv_ub_write_bw_vector', 'ub_write_bw_vector_gb_s']],
    ['ubReadBwScalarGBs', ['aiv_ub_read_bw_scalar_gb_s', 'aiv_ub_read_bw_scalar', 'ub_read_bw_scalar_gb_s']],
    ['ubWriteBwScalarGBs', ['aiv_ub_write_bw_scalar_gb_s', 'aiv_ub_write_bw_scalar', 'ub_write_bw_scalar_gb_s']],
  ];
  for (const [dst, cols] of ubColumns) {
    const values: number[] = [];
    for (const row of ubRows) {
      const value = pickNumber(row, cols);
      if (value !== undefined) values.push(value);
    }
    const avg = average(values);
    if (avg !== undefined && avg !== 0) {
      (memoryDetails as Record<string, number>)[dst] = avg;
    }
  }

  const memRows = parseCsvRows(input.memoryCsv);
  const l0Rows = parseCsvRows(input.memoryL0Csv);
  const memoryBwColumns: Array<[string, string[]]> = [
    ['l1ReadBwGBs', ['aic_l1_read_bw_gb_s', 'aiv_l1_read_bw_gb_s', 'l1_read_bw_gb_s', 'aic_l1_read_bw', 'l1_read_bw']],
    ['l1WriteBwGBs', ['aic_l1_write_bw_gb_s', 'aiv_l1_write_bw_gb_s', 'l1_write_bw_gb_s', 'aic_l1_write_bw', 'l1_write_bw']],
    ['l0aReadBwGBs', ['aic_l0a_read_bw_gb_s', 'l0a_read_bw_gb_s', 'aic_l0a_read_bw', 'l0a_read_bw']],
    ['l0bReadBwGBs', ['aic_l0b_read_bw_gb_s', 'l0b_read_bw_gb_s', 'aic_l0b_read_bw', 'l0b_read_bw']],
    ['l0cReadBwGBs', ['aic_l0c_read_bw_gb_s', 'l0c_read_bw_gb_s', 'aic_l0c_read_bw', 'l0c_read_bw']],
    ['l0cWriteBwGBs', ['aic_l0c_write_bw_gb_s', 'l0c_write_bw_gb_s', 'aic_l0c_write_bw', 'l0c_write_bw']],
  ];
  for (const [dst, cols] of memoryBwColumns) {
    const collect = (rows: CsvRow[]): number[] => {
      const values: number[] = [];
      for (const row of rows) {
        const value = pickNumber(row, cols);
        if (value !== undefined) values.push(value);
      }
      return values;
    };
    let values = collect(l0Rows);
    if (values.length === 0) {
      values = collect(memRows);
    }
    const avg = average(values);
    if (avg !== undefined && avg !== 0) {
      (memoryDetails as Record<string, number>)[dst] = avg;
    }
  }

  const l2Rows = parseCsvRows(input.l2CacheCsv);
  const l2Columns: Array<[string, string[]]> = [
    ['l2ReadHitRatePct', ['aiv_read_hit_rate', 'aic_read_hit_rate', 'l2_read_hit_rate', 'read_hit_rate']],
    ['l2WriteHitRatePct', ['aiv_write_hit_rate', 'aic_write_hit_rate', 'l2_write_hit_rate', 'write_hit_rate']],
    ['l2TotalHitRatePct', ['aiv_total_hit_rate', 'aic_total_hit_rate', 'l2_total_hit_rate', 'total_hit_rate']],
  ];
  for (const [dst, cols] of l2Columns) {
    const values: number[] = [];
    for (const row of l2Rows) {
      const value = pickNumber(row, cols);
      if (value !== undefined) values.push(value);
    }
    const avg = average(values);
    if (avg !== undefined) {
      (memoryDetails as Record<string, number>)[dst] = avg;
    }
  }

  let gmReadTotal = 0;
  let gmWriteTotal = 0;
  for (const row of memRows) {
    for (const [key, raw] of Object.entries(row)) {
      if (!isGmMemoryColumn(key)) continue;
      const isRead = /(?:^|_)read(?:_|$)/.test(key) || key.includes('read');
      const isWrite = /(?:^|_)write(?:_|$)/.test(key) || key.includes('write');
      if (isRead === isWrite) continue;
      const quantity = parseMemoryColumnQuantity(key, raw);
      if (quantity === undefined) continue;
      if (isRead) {
        gmReadTotal += quantity;
      } else {
        gmWriteTotal += quantity;
      }
    }
  }
  if (gmReadTotal + gmWriteTotal === 0 && memRows.length > 0) {
    // Also support vertical Metric/Value tables used by some CANN releases.
    for (const row of memRows) {
      const label = pickString(row, ['metric', 'name', 'key', 'item', 'field']);
      const rawValue = pickString(row, ['value', 'val', 'bytes', 'size']);
      if (label === undefined || rawValue === undefined) continue;
      const key = normKey(label);
      if (!isGmMemoryColumn(key)) continue;
      const quantity = parseMemoryColumnQuantity(key, rawValue);
      if (quantity === undefined) continue;
      const isRead = key.includes('read');
      const isWrite = key.includes('write');
      if (isRead) gmReadTotal += quantity;
      else if (isWrite) gmWriteTotal += quantity;
    }
  }
  if (gmReadTotal + gmWriteTotal > 0) {
    const totalGm = gmReadTotal + gmWriteTotal;
    memoryDetails.actualGmReadBytes = roundTo(gmReadTotal, 2);
    memoryDetails.actualGmWriteBytes = roundTo(gmWriteTotal, 2);
    memoryDetails.actualGmTotalBytes = roundTo(totalGm, 2);
    if (typeof input.minBytes === 'number' && input.minBytes > 0) {
      memoryDetails.memoryAmplification = roundTo(totalGm / input.minBytes, 4);
    }
  }
  if (Object.keys(memoryDetails).length > 0) {
    out.memoryDetails = memoryDetails;
  }

  const arithRows = parseCsvRows(input.arithmeticCsv);
  const arithColumns: Array<[string, string[]]> = [
    ['cubeMacRatio', ['aic_mac_ratio', 'mac_ratio']],
    ['vecFp16Ratio', ['aiv_vec_fp16_ratio', 'vec_fp16_ratio']],
    ['vecFp32Ratio', ['aiv_vec_fp32_ratio', 'vec_fp32_ratio']],
    ['vecInt32Ratio', ['aiv_vec_int32_ratio', 'vec_int32_ratio']],
  ];
  const arithmeticDetails: NonNullable<HardwareDiagnosticDetails['arithmeticDetails']> = {};
  for (const [dst, cols] of arithColumns) {
    const values: number[] = [];
    for (const row of arithRows) {
      const value = pickNumber(row, cols);
      if (value !== undefined) values.push(value);
    }
    const avg = average(values);
    if (avg !== undefined && avg !== 0) {
      (arithmeticDetails as Record<string, number>)[dst] = avg;
    }
  }
  if (Object.keys(arithmeticDetails).length > 0) {
    out.arithmeticDetails = arithmeticDetails;
  }

  if (reports.rooflineSummary !== undefined) {
    out.rooflineSummary = reports.rooflineSummary;
  }
  if (reports.performanceAdvice.length > 0) {
    out.performanceAdvice = reports.performanceAdvice;
  }
  if (input.replayMode !== undefined) {
    out.replayMode = input.replayMode;
  }
  if (
    typeof input.sourceFdata === 'string' &&
    input.sourceFdata.length > 0 &&
    typeof input.sourceSymbolizer === 'string' &&
    input.sourceSymbolizer.length > 0
  ) {
    const hotspots = parseMsprofOpSourceHotspots({
      fdata: input.sourceFdata,
      symbolizer: input.sourceSymbolizer,
      ...((input.sourceOpName ?? out.opName) !== undefined
        ? { opName: input.sourceOpName ?? out.opName }
        : {}),
    });
    if (hotspots !== undefined && hotspots.length > 0) {
      out.deviceSourceHotspots = hotspots;
    }
  }
  return out;
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  if (intervals.length === 0) {
    return [];
  }
  const ordered = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Interval[] = [[ordered[0]![0], ordered[0]![1]]];
  for (let i = 1; i < ordered.length; i += 1) {
    const [start, end] = ordered[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) {
      if (end > last[1]) {
        last[1] = end;
      }
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function intervalLength(intervals: readonly Interval[]): number {
  return mergeIntervals(intervals).reduce((sum, [start, end]) => sum + Math.max(0, end - start), 0);
}

function clipIntervals(intervals: readonly Interval[], lo: number, hi: number): Interval[] {
  const clipped: Interval[] = [];
  for (const [start, end] of intervals) {
    const cs = Math.max(start, lo);
    const ce = Math.min(end, hi);
    if (ce > cs) {
      clipped.push([cs, ce]);
    }
  }
  return clipped;
}

const PREFERRED_PIPE_ORDER = [
  'SCALAR',
  'VECTOR',
  'CUBE',
  'MTE1',
  'MTE2',
  'MTE3',
  'FIXPIPE',
  'SCALARLDST',
];

function renderAsciiGantt(
  pipeIntervals: ReadonlyMap<string, Interval[]>,
  segLo: number,
  segHi: number,
  cols = 48,
  unitLabel = 'cycles',
): string {
  const span = segHi - segLo;
  if (span <= 0 || pipeIntervals.size === 0) {
    return '';
  }
  const activePipes: string[] = [];
  for (const pipe of PREFERRED_PIPE_ORDER) {
    const intervals = pipeIntervals.get(pipe);
    if (intervals !== undefined && clipIntervals(intervals, segLo, segHi).length > 0) {
      activePipes.push(pipe);
    }
  }
  for (const pipe of [...pipeIntervals.keys()].sort()) {
    if (activePipes.includes(pipe)) continue;
    const intervals = pipeIntervals.get(pipe);
    if (intervals !== undefined && clipIntervals(intervals, segLo, segHi).length > 0) {
      activePipes.push(pipe);
    }
  }
  const rows = activePipes.slice(0, 6);
  if (rows.length === 0) {
    return '';
  }
  const bucketWidth = span / cols;
  const lines = [
    `Steady-State Pipe Timeline (${segLo.toFixed(1)}..${segHi.toFixed(1)} ${unitLabel} | █>=65% ▓>=25% ░>0% ·=idle)`,
  ];
  for (const pipe of rows) {
    const clipped = mergeIntervals(clipIntervals(pipeIntervals.get(pipe) ?? [], segLo, segHi));
    let chars = '';
    for (let idx = 0; idx < cols; idx += 1) {
      const bLo = segLo + idx * bucketWidth;
      const bHi = bLo + bucketWidth;
      const occ = intervalLength(clipIntervals(clipped, bLo, bHi)) / bucketWidth;
      if (occ >= 0.65) chars += '█';
      else if (occ >= 0.25) chars += '▓';
      else if (occ > 0) chars += '░';
      else chars += '·';
    }
    lines.push(`${pipe.padEnd(10, ' ')} |${chars}|`);
  }
  return lines.join('\n');
}

const SEMANTIC_DETAIL_LABELS: Record<string, string> = {
  pipe: 'PIPE',
  triggerpipe: 'TRIGGERPIPE',
  flagid: 'FLAGID',
  src: 'Src',
  dst: 'Dst',
  dtype: 'dtype',
};

function normalizeInstrDetail(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const semantic: string[] = [];
  const semanticPattern = /\b(PIPE|TRIGGERPIPE|FLAGID|Src|Dst|dtype)\s*:\s*([^\s,;|]+)/gi;
  for (const match of trimmed.matchAll(semanticPattern)) {
    const rawLabel = match[1] ?? '';
    const canonical = SEMANTIC_DETAIL_LABELS[rawLabel.toLowerCase()] ?? rawLabel;
    const value = (match[2] ?? '')
      .replace(/\b(?:XD|XN|XM|XI|XJ|IMM|id)\s*:\s*[^\s,;|]+/gi, '')
      .replace(/[)\]}]+$/g, '');
    semantic.push(value.length > 0 ? `${canonical}:${value}` : canonical);
  }
  if (semantic.length > 0) {
    return semantic.join(' ').slice(0, 72);
  }
  return trimmed
    .replace(/\b(?:XD|XN|XM|XI|XJ|IMM|id)\s*:\s*(?:0x[0-9a-fA-F]+|[^\s,;|]+)/gi, ' ')
    .replace(/\b0x[0-9a-fA-F]+\b/gi, ' ')
    .replace(/[|;,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72);
}

function parseCompositeLocation(value: string): { file: string; line?: number } {
  const trimmed = value.trim();
  const colonMatch = /^(.*?):(\d+)(?::\d+)?$/.exec(trimmed);
  if (colonMatch !== null) {
    const file = (colonMatch[1] ?? '').trim();
    const line = parseFiniteNumber(colonMatch[2]);
    if (file.length > 0 && line !== undefined) {
      return { file, line: Math.trunc(line) };
    }
  }
  const parenMatch = /^(.*)\((\d+)\)$/.exec(trimmed);
  if (parenMatch !== null) {
    const file = (parenMatch[1] ?? '').trim();
    const line = parseFiniteNumber(parenMatch[2]);
    if (file.length > 0 && line !== undefined) {
      return { file, line: Math.trunc(line) };
    }
  }
  return { file: trimmed };
}

export interface SimulatorOutputsInput {
  instrExeCsv?: string;
  codeExeCsv?: string;
  traceJson?: string | Record<string, unknown> | unknown[];
  stdout?: string;
  socVersion?: string;
  coreId?: number;
  caseId?: string;
  simulatedShapeSummary?: string;
  outerDimReduced?: boolean;
  debugSymbolsAvailable?: boolean;
  freqMhz?: number;
}

/**
 * Parse CPU simulator outputs (`instr_exe.csv`, `code_exe.csv`, Chrome `trace.json`,
 * stdout timing lines) into a compact structured report with steady-state Gantt.
 */
export function parseSimulatorOutputs(input: SimulatorOutputsInput): SimulatorProfileResult {
  const out: SimulatorProfileResult = { ok: true };
  if (input.socVersion !== undefined) out.socVersion = input.socVersion;
  out.coreId = input.coreId ?? 0;
  if (input.caseId !== undefined) out.caseId = input.caseId;
  if (input.simulatedShapeSummary !== undefined) {
    out.simulatedShapeSummary = input.simulatedShapeSummary;
  }
  if (input.outerDimReduced !== undefined) out.outerDimReduced = input.outerDimReduced;

  const stdout = input.stdout ?? '';
  const labeledCore =
    /core\d+[^\n]*?duration_time\s*\(us\)\s*[:=]?\s*([0-9.eE+-]+)[^\n]*?running_time\s*\(us\)\s*[:=]?\s*([0-9.eE+-]+)/i.exec(
      stdout,
    );
  if (labeledCore !== null) {
    const duration = parseFiniteNumber(labeledCore[1]);
    const running = parseFiniteNumber(labeledCore[2]);
    if (duration !== undefined) out.durationUs = duration;
    if (running !== undefined) out.runningUs = running;
  } else {
    const bareCore = /core\d+\.\S+\s+([0-9.]+)\s+([0-9.]+)/.exec(stdout);
    if (bareCore !== null) {
      const duration = parseFiniteNumber(bareCore[1]);
      const running = parseFiniteNumber(bareCore[2]);
      if (duration !== undefined) out.durationUs = duration;
      if (running !== undefined) out.runningUs = running;
    } else {
      const durOnly = /duration_time\s*\(us\)\s*[:=]?\s*([0-9.eE+-]+)/i.exec(stdout);
      const runOnly = /running_time\s*\(us\)\s*[:=]?\s*([0-9.eE+-]+)/i.exec(stdout);
      if (durOnly !== null) {
        const duration = parseFiniteNumber(durOnly[1]);
        if (duration !== undefined) out.durationUs = duration;
      }
      if (runOnly !== null) {
        const running = parseFiniteNumber(runOnly[1]);
        if (running !== undefined) out.runningUs = running;
      }
    }
  }
  const tickMatch = /Total tick:\s*(\d+)/i.exec(stdout);
  if (tickMatch !== null) {
    const total = parseFiniteNumber(tickMatch[1]);
    if (total !== undefined) out.totalCycles = Math.trunc(total);
  }

  const instrRows = parseCsvRows(input.instrExeCsv);
  interface InstrAgg {
    instr: string;
    pipe: string;
    callCount: number;
    cycles: number;
    runningUs: number;
    detail: string;
  }
  interface SyncAgg {
    instr: string;
    pipe: string;
    direction?: string;
    callCount: number;
    cycles: number;
  }
  const aggInstr = new Map<string, InstrAgg>();
  const aggSync = new Map<string, SyncAgg>();
  let totalInstrCycles = 0;
  for (const row of instrRows) {
    const instr = row['instr'] || 'UNKNOWN';
    const pipe = (row['pipe'] || 'OTHER').toUpperCase();
    const cycles = parseFiniteNumber(row['cycles']) ?? 0;
    const calls = Math.trunc(parseFiniteNumber(row['call_count']) ?? 0);
    const runUs = parseFiniteNumber(row['running_time_us']) ?? 0;
    const detailClean = normalizeInstrDetail(row['detail'] ?? '');
    const rawDirection = pickString(row, ['direction', 'dir']);
    const direction =
      rawDirection !== undefined && rawDirection.length > 0
        ? rawDirection
        : detailClean.length > 0
          ? detailClean
          : undefined;
    totalInstrCycles += cycles;
    const key = `${instr}\u0000${pipe}\u0000${detailClean}`;
    const entry = aggInstr.get(key) ?? {
      instr,
      pipe,
      callCount: 0,
      cycles: 0,
      runningUs: 0,
      detail: detailClean,
    };
    entry.callCount += calls;
    entry.cycles += cycles;
    entry.runningUs += runUs;
    aggInstr.set(key, entry);
    if (/^(?:WAIT_FLAG|SET_FLAG|BAR|PIPE_BARRIER|WAIT_EVENT|SET_EVENT)\b/i.test(instr.trim())) {
      const syncKey = `${instr}\u0000${pipe}\u0000${direction ?? ''}`;
      const syncEntry = aggSync.get(syncKey) ?? {
        instr,
        pipe,
        ...(direction !== undefined ? { direction } : {}),
        callCount: 0,
        cycles: 0,
      };
      syncEntry.callCount += calls;
      syncEntry.cycles += cycles;
      aggSync.set(syncKey, syncEntry);
    }
  }
  if (aggInstr.size > 0) {
    const denom = totalInstrCycles > 0 ? totalInstrCycles : 1;
    const sorted = [...aggInstr.values()].sort((a, b) => b.cycles - a.cycles).slice(0, 8);
    out.topInstructions = sorted.map((entry) => ({
      instr: entry.instr,
      pipe: entry.pipe,
      callCount: entry.callCount,
      cycles: roundTo(entry.cycles, 1),
      cycleSharePct: roundTo((entry.cycles / denom) * 100, 2),
      runningUs: roundTo(entry.runningUs, 4),
      ...(entry.detail.length > 0 ? { detail: entry.detail } : {}),
    }));
  }
  if (aggSync.size > 0) {
    const denom = totalInstrCycles > 0 ? totalInstrCycles : 1;
    const sorted = [...aggSync.values()].sort((a, b) => b.cycles - a.cycles).slice(0, 6);
    out.syncBreakdown = sorted.map((entry) => ({
      instr: entry.instr,
      pipe: entry.pipe,
      ...(entry.direction !== undefined ? { direction: entry.direction } : {}),
      callCount: entry.callCount,
      cycles: roundTo(entry.cycles, 1),
      cycleSharePct: roundTo((entry.cycles / denom) * 100, 2),
    }));
  }

  const codeRows = parseCsvRows(input.codeExeCsv);
  interface CodeAgg {
    file: string;
    line: number;
    directPipe?: string;
    cycles: number;
  }
  const aggCode = new Map<string, CodeAgg>();
  let totalCodeCycles = 0;
  const codeCyclesPerUs =
    out.durationUs !== undefined &&
    out.durationUs > 0 &&
    out.totalCycles !== undefined &&
    out.totalCycles > 0
      ? out.totalCycles / out.durationUs
      : input.freqMhz !== undefined && input.freqMhz > 0
        ? input.freqMhz
        : 1800;
  for (const row of codeRows) {
    let fileRaw = pickString(row, ['file', 'file_name', 'source_file', 'code_file']);
    let lineNum = pickNumber(row, ['line', 'line_no', 'line_num']);
    if (fileRaw === undefined || lineNum === undefined) {
      const compositeRaw =
        pickString(row, ['code', 'source', 'location']) ??
        (fileRaw !== undefined && fileRaw.includes(':') ? fileRaw : undefined);
      if (compositeRaw !== undefined) {
        const parsed = parseCompositeLocation(compositeRaw);
        if (fileRaw === undefined) {
          fileRaw = parsed.file;
        }
        if (lineNum === undefined && parsed.line !== undefined) {
          lineNum = parsed.line;
        }
      }
    }
    const cycleValue = pickNumber(row, ['cycles', 'cycle']);
    const runningUs = pickNumber(row, ['running_time_us', 'running_time', 'time_us']);
    const callCount = pickNumber(row, ['call_count', 'calls']);
    const cycles =
      cycleValue !== undefined && cycleValue > 0
        ? cycleValue
        : runningUs !== undefined && runningUs > 0
          ? runningUs * codeCyclesPerUs
          : callCount !== undefined && callCount > 0
            ? callCount
            : undefined;
    if (
      fileRaw === undefined ||
      lineNum === undefined ||
      cycles === undefined ||
      cycles <= 0
    ) {
      continue;
    }
    const shortFile =
      fileRaw.replace(/\\/g, '/').split('/').filter((part) => part.length > 0).pop() ??
      fileRaw;
    const line = Math.trunc(lineNum);
    const directPipe = pickString(row, ['pipe', 'pipe_type', 'unit']);
    const key = `${shortFile}\u0000${line}\u0000${directPipe ?? ''}`;
    totalCodeCycles += cycles;
    const entry = aggCode.get(key) ?? {
      file: shortFile,
      line,
      ...(directPipe !== undefined ? { directPipe } : {}),
      cycles: 0,
    };
    entry.cycles += cycles;
    aggCode.set(key, entry);
  }
  out.debugSymbolsAvailable = aggCode.size > 0;
  if (aggCode.size > 0) {
    const denom = totalCodeCycles > 0 ? totalCodeCycles : 1;
    const sorted = [...aggCode.values()].sort((a, b) => b.cycles - a.cycles).slice(0, 8);
    out.topSourceLines = sorted.map((entry) => ({
      file: entry.file,
      line: entry.line,
      cycles: roundTo(entry.cycles, 1),
      cycleSharePct: roundTo((entry.cycles / denom) * 100, 2),
      ...(entry.directPipe !== undefined ? { pipe: entry.directPipe } : {}),
    }));
  }

  let traceData: unknown;
  if (typeof input.traceJson === 'string') {
    if (input.traceJson.trim().length > 0) {
      try {
        traceData = JSON.parse(input.traceJson.replace(/^\uFEFF/, ''));
      } catch {
        traceData = undefined;
      }
    }
  } else {
    traceData = input.traceJson;
  }
  let events: unknown[] = [];
  if (Array.isArray(traceData)) {
    events = traceData;
  } else if (
    traceData !== null &&
    typeof traceData === 'object' &&
    Array.isArray((traceData as { traceEvents?: unknown }).traceEvents)
  ) {
    events = (traceData as { traceEvents: unknown[] }).traceEvents;
  }
  if (events.length > 0) {
    const overheadAcc = {
      cacheTimeTotalUs: 0,
      ccuTimeTotalUs: 0,
      cacheTimeEvents: 0,
      ccuTimeEvents: 0,
      instructionDurationUs: 0,
    };
    const pidToPipe = new Map<string, string>();
    for (const rawEvent of events) {
      if (rawEvent === null || typeof rawEvent !== 'object') continue;
      const ev = rawEvent as Record<string, unknown>;
      if (ev.ph === 'M' && ev.name === 'process_name') {
        const args = ev.args as Record<string, unknown> | undefined;
        const name = typeof args?.name === 'string' ? args.name.trim().toUpperCase() : '';
        if (name.length > 0) {
          pidToPipe.set(String(ev.pid), name);
        }
      }
    }
    const pipeIntervals = new Map<string, Interval[]>();
    const pipeCounts = new Map<string, number>();
    const allIntervals: Interval[] = [];
    let minTs = Number.POSITIVE_INFINITY;
    let maxEnd = Number.NEGATIVE_INFINITY;
    for (const rawEvent of events) {
      if (rawEvent === null || typeof rawEvent !== 'object') continue;
      const ev = rawEvent as Record<string, unknown>;
      if (ev.ph !== 'X') continue;
      const ts = parseFiniteNumber(ev.ts);
      const dur = parseFiniteNumber(ev.dur);
      if (ts === undefined || dur === undefined || dur <= 0) continue;
      const eventName = normKey(typeof ev.name === 'string' ? ev.name : '');
      if (eventName === 'cache_time' || eventName === 'ccu_time') {
        if (eventName === 'cache_time') {
          overheadAcc.cacheTimeTotalUs += dur;
          overheadAcc.cacheTimeEvents += 1;
        } else {
          overheadAcc.ccuTimeTotalUs += dur;
          overheadAcc.ccuTimeEvents += 1;
        }
        continue;
      }
      overheadAcc.instructionDurationUs += dur;
      const cat = typeof ev.cat === 'string' && ev.cat.length > 0 ? ev.cat : 'OTHER';
      const pipe = pidToPipe.get(String(ev.pid)) ?? cat.toUpperCase();
      const end = ts + dur;
      const list = pipeIntervals.get(pipe) ?? [];
      list.push([ts, end]);
      pipeIntervals.set(pipe, list);
      pipeCounts.set(pipe, (pipeCounts.get(pipe) ?? 0) + 1);
      allIntervals.push([ts, end]);
      if (ts < minTs) minTs = ts;
      if (end > maxEnd) maxEnd = end;
    }
    if (overheadAcc.cacheTimeEvents > 0 || overheadAcc.ccuTimeEvents > 0) {
      const overheadSum = overheadAcc.cacheTimeTotalUs + overheadAcc.ccuTimeTotalUs;
      const denominator = overheadAcc.instructionDurationUs + overheadSum;
      out.overheadSummary = {
        cacheTimeTotalUs: roundTo(overheadAcc.cacheTimeTotalUs, 2),
        ccuTimeTotalUs: roundTo(overheadAcc.ccuTimeTotalUs, 2),
        cacheTimeEvents: overheadAcc.cacheTimeEvents,
        ccuTimeEvents: overheadAcc.ccuTimeEvents,
        ...(denominator > 0
          ? {
              cacheTimeSharePct: roundTo(
                (overheadAcc.cacheTimeTotalUs / denominator) * 100,
                2,
              ),
              ccuTimeSharePct: roundTo((overheadAcc.ccuTimeTotalUs / denominator) * 100, 2),
            }
          : {}),
      };
    }
    if (allIntervals.length > 0 && maxEnd > minTs) {
      const wall = maxEnd - minTs;
      const unionActive = intervalLength(allIntervals);
      const traceInUs =
        (out.durationUs !== undefined &&
          out.durationUs > 0 &&
          Math.abs(wall - out.durationUs) / out.durationUs < 0.6) ||
        (wall < 10_000 &&
          out.totalCycles !== undefined &&
          out.totalCycles > wall * 10);
      const cyclesPerUnit = traceInUs
        ? out.durationUs !== undefined &&
          out.durationUs > 0 &&
          out.totalCycles !== undefined &&
          out.totalCycles > 0
          ? out.totalCycles / out.durationUs
          : input.freqMhz !== undefined && input.freqMhz > 0
            ? input.freqMhz
            : 1800
        : 1;
      const scaleCycle = (value: number): number =>
        traceInUs ? Math.round(value * cyclesPerUnit) : roundTo(value, 2);
      const pipesSummary: NonNullable<SimulatorProfileResult['pipes']> = [];
      let sumPipeActive = 0;
      for (const pipe of [...pipeIntervals.keys()].sort()) {
        const act = intervalLength(pipeIntervals.get(pipe)!);
        sumPipeActive += act;
        pipesSummary.push({
          pipe,
          activeCycles: scaleCycle(act),
          activeRatio: roundTo(act / wall, 4),
          instrCount: pipeCounts.get(pipe) ?? 0,
        });
      }
      pipesSummary.sort((a, b) => b.activeCycles - a.activeCycles);
      const totalWallCycles = scaleCycle(wall);
      const unionActiveCycles = scaleCycle(unionActive);
      const bubble = Math.max(0, wall - unionActive);
      const sumPipeActiveCycles = traceInUs
        ? pipesSummary.reduce((sum, entry) => sum + entry.activeCycles, 0)
        : roundTo(sumPipeActive, 2);
      const bubbleCycles = traceInUs
        ? Math.max(0, totalWallCycles - unionActiveCycles)
        : roundTo(bubble, 2);
      out.pipes = pipesSummary;
      out.overlap = {
        totalWallCycles,
        unionActiveCycles,
        sumPipeActiveCycles,
        concurrencyRatio:
          unionActive > 0 ? roundTo(sumPipeActive / Math.max(1, unionActive), 3) : 0,
        bubbleCycles,
        bubbleRatio: roundTo(bubble / wall, 4),
        theoreticalNoBubbleCycles: unionActiveCycles,
        potentialSpeedupRatio:
          unionActive > 0 ? roundTo(wall / Math.max(1, unionActive), 3) : 1,
      };

      const sLo = minTs + 0.2 * wall;
      const sHi = minTs + 0.8 * wall;
      const sSpan = sHi - sLo;
      const sUnion = intervalLength(clipIntervals(allIntervals, sLo, sHi));
      let sSum = 0;
      const sShares: Record<string, number> = {};
      for (const [pipe, intervals] of pipeIntervals.entries()) {
        const act = intervalLength(clipIntervals(intervals, sLo, sHi));
        sSum += act;
        if (act > 0 && sSpan > 0) {
          sShares[pipe] = roundTo(act / sSpan, 4);
        }
      }
      out.segments = {
        prologueCycles: scaleCycle(0.2 * wall),
        steadyStateCycles: scaleCycle(sSpan),
        epilogueCycles: scaleCycle(0.2 * wall),
        steadyStateOverlapRatio: sUnion > 0 ? roundTo(sSum / sUnion, 3) : 0,
        steadyStateBubbleRatio:
          sSpan > 0 ? roundTo(Math.max(0, sSpan - sUnion) / sSpan, 4) : 0,
        steadyStatePipeShares: sShares,
      };
      out.asciiTimeline = renderAsciiGantt(
        pipeIntervals,
        sLo,
        sHi,
        48,
        traceInUs ? 'us' : 'cycles',
      );
    }
  }

  return out;
}

function reduceShape(
  shape: readonly number[],
  maxOuterRows: number,
): { shape: number[]; changed: boolean } {
  if (shape.length < 2) {
    return { shape: [...shape], changed: false };
  }
  const out = [...shape];
  for (let axis = 0; axis < out.length - 1; axis += 1) {
    if ((out[axis] ?? 0) > maxOuterRows) {
      out[axis] = maxOuterRows;
      return { shape: out, changed: true };
    }
  }
  return { shape: out, changed: false };
}

export interface BuildReducedSimCasesOptions {
  caseId?: string;
  maxOuterRows?: number;
  reduceOuterDim?: boolean;
}

export interface ReducedSimCasesPayload {
  reducedTestCasesJson: string;
  caseId: string;
  simulatedShapeSummary: string;
  outerDimReduced: boolean;
}

/**
 * Select the requested / primary case and reduce only its outer loop dimension so the
 * CPU simulator runs 4-6 complete iterations while keeping inner tile/cols and 1D weights
 * verbatim. The returned JSON is directly consumable by `buildCaseManifest` and
 * `bench_main --cases-file`.
 */
export function buildReducedSimCasesPayload(
  rawTestCases: unknown,
  contract: FrozenSpecContract,
  options: BuildReducedSimCasesOptions = {},
): ReducedSimCasesPayload {
  const manifest = buildCaseManifest(rawTestCases, contract);
  if (manifest.cases.length === 0) {
    throw new Error('test_cases.json 中没有可用用例');
  }
  let selected: ManifestCase | undefined;
  if (options.caseId !== undefined) {
    selected = manifest.cases.find((item) => item.caseId === options.caseId);
  }
  if (selected === undefined) {
    selected = manifest.cases.find((item) => item.caseId === manifest.primaryCaseId);
  }
  if (selected === undefined) {
    selected = manifest.cases[0]!;
  }

  const rawMax = options.maxOuterRows ?? 6;
  const maxOuterRows =
    Number.isFinite(rawMax) && rawMax >= 1 ? Math.max(1, Math.floor(rawMax)) : 6;
  const shouldReduce = options.reduceOuterDim !== false;
  let reducedAny = false;
  const reduceTensors = (tensors: readonly ManifestTensor[]): ManifestTensor[] =>
    tensors.map((tensor) => {
      if (!shouldReduce) {
        return { ...tensor, shape: [...tensor.shape] };
      }
      const reduced = reduceShape(tensor.shape, maxOuterRows);
      reducedAny = reducedAny || reduced.changed;
      return { ...tensor, shape: reduced.shape };
    });

  const reducedCase: ManifestCase = {
    ...selected,
    inputs: reduceTensors(selected.inputs),
    outputs: reduceTensors(selected.outputs),
  };
  const shapeTokens = [...reducedCase.inputs, ...reducedCase.outputs].map(
    (tensor) => `${tensor.name}[${tensor.shape.join(',')}]`,
  );
  const simulatedShapeSummary = shapeTokens.join(', ');
  const reducedTestCasesJson = JSON.stringify(
    {
      schemaVersion: manifest.schemaVersion,
      family: manifest.family,
      randomSeed: manifest.randomSeed,
      primaryCaseId: reducedCase.caseId,
      ...(manifest.boundaryCaseId !== undefined
        ? { boundaryCaseId: manifest.boundaryCaseId }
        : {}),
      ...(manifest.tailCaseId !== undefined ? { tailCaseId: manifest.tailCaseId } : {}),
      cases: [reducedCase],
    },
    null,
    2,
  );
  return {
    reducedTestCasesJson,
    caseId: reducedCase.caseId,
    simulatedShapeSummary,
    outerDimReduced: reducedAny,
  };
}
