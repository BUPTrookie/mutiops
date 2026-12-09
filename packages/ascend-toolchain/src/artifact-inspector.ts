import {
  BinaryInspectionResultSchema,
  type BinaryInspectionResult,
  type IsaCategoryCounts,
} from '@multiops/contracts';

const SCALAR_OPCODE_RE =
  /^(?:MOV|MOVI|MOVK|ADD|ADDI|SUB|MUL|MADD|AND|OR|SHR|SHL|SBITSET0?|SBITCLR0?|CMP|B|BL|BR|NOP)(?:\b|$)/;
const CUBE_OPCODE_RE = /^(?:MAD|MMAD|LOAD_L0|FIXP)(?:\b|$)/;
const SYNC_OPCODE_RE = /^(?:SET_FLAG|WAIT_FLAG|PIPE_BARRIER|BARRIER|PIPE_ALL)(?:\b|$)/;
const MTE_OPCODE_RE =
  /^(?:COPY_GM_TO_UB|COPY_UB_TO_GM|LOAD_|STORE_|LOOP_SIZE_)/;
const MEMORY_OPCODE_RE = /^(?:LD|ST|DC_PRELOAD)/;

function classifyOpcode(opcode: string): keyof IsaCategoryCounts {
  const upper = opcode.toUpperCase();
  if (SYNC_OPCODE_RE.test(upper)) return 'sync';
  if (CUBE_OPCODE_RE.test(upper)) return 'cube';
  if (MTE_OPCODE_RE.test(upper)) return 'mte';
  if (upper.startsWith('V') || upper === 'MOVEMASK') return 'vector';
  if (MEMORY_OPCODE_RE.test(upper)) return 'memory';
  if (SCALAR_OPCODE_RE.test(upper)) return 'scalar';
  return 'other';
}

function normalizeOpcode(raw: string): string {
  return raw.toUpperCase().split('.')[0] ?? raw.toUpperCase();
}

export function parseAscendSassDisassembly(
  asmText: string,
  sections: string[] = [],
  symbols: string[] = [],
): BinaryInspectionResult {
  const lines = asmText.replace(/\r\n/g, '\n').split('\n');
  const kernelSymbols: string[] = [];
  const parsedSections = new Set(sections);
  const instructionLines: string[] = [];
  const opcodeCounts = new Map<string, number>();
  const isa: IsaCategoryCounts = {
    cube: 0,
    vector: 0,
    mte: 0,
    scalar: 0,
    sync: 0,
    memory: 0,
    other: 0,
  };
  let pipeBarrierAllCount = 0;
  let setWaitFlagCount = 0;
  let totalInstructions = 0;

  const instructionRe =
    /^\s*([0-9a-fA-F]+):\s*(?:([0-9a-fA-F]+)\s+)?([A-Za-z][A-Za-z0-9_.]*)\s*(.*)$/;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const sectionMatch = /^Disassembly of section\s+([^:]+):/i.exec(line.trim());
    if (sectionMatch?.[1]) {
      parsedSections.add(sectionMatch[1].trim());
      continue;
    }
    const symbolMatch = /^([0-9a-fA-F]+)\s+<([^>]+)>:/.exec(line.trim());
    if (symbolMatch?.[2]) {
      kernelSymbols.push(symbolMatch[2]);
      instructionLines.push(line);
      continue;
    }
    const insn = instructionRe.exec(line);
    if (!insn) continue;
    const opcode = normalizeOpcode(insn[3]!);
    totalInstructions += 1;
    opcodeCounts.set(opcode, (opcodeCounts.get(opcode) ?? 0) + 1);
    isa[classifyOpcode(opcode)] += 1;
    if (opcode === 'PIPE_BARRIER' || opcode === 'PIPE_ALL') {
      pipeBarrierAllCount += 1;
    }
    if (opcode === 'SET_FLAG' || opcode === 'WAIT_FLAG') {
      setWaitFlagCount += 1;
    }
    instructionLines.push(line);
  }

  // Recover symbols from un-address-tagged forms as a fallback.
  if (kernelSymbols.length === 0) {
    const symbolRe = /<([A-Za-z_][A-Za-z0-9_.$]*)>:/g;
    let match: RegExpExecArray | null;
    while ((match = symbolRe.exec(asmText)) !== null) {
      if (match[1]) kernelSymbols.push(match[1]);
    }
  }

  const selectedSymbols =
    symbols.length > 0
      ? kernelSymbols.filter((symbol) =>
          symbols.some((wanted) => symbol === wanted || symbol.includes(wanted)),
        )
      : kernelSymbols;

  const opcodeHistogram = Object.fromEntries(
    [...opcodeCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 32),
  );

  const sourceLeakFree =
    !/\.(?:c|cc|cpp|cxx|h|hpp|py):\d+/i.test(asmText) &&
    !/^\s*;\s*source\b/im.test(asmText) &&
    !/^\s*(?:File|Source):\s+\S+/im.test(asmText);

  const rawExcerpt = instructionLines
    .map((line) =>
      line
        .replace(/\s*(?:#|;).*?\.(?:c|cc|cpp|cxx|h|hpp|py):\d+.*$/i, '')
        .replace(/^\s*;\s*source\b.*$/i, ''),
    )
    .join('\n')
    .slice(0, 4096);
  const verdict =
    totalInstructions > 0 && sourceLeakFree
      ? 'ASM-OK'
      : totalInstructions > 0
        ? 'ASM-PARTIAL'
        : 'ASM-WAIVED';

  return BinaryInspectionResultSchema.parse({
    tool: 'msobjdump',
    available: totalInstructions > 0,
    verdict,
    ...(totalInstructions === 0
      ? { reason: 'No elf64-hiipu instructions parsed from disassembly output' }
      : !sourceLeakFree
        ? { reason: 'Disassembly contains source-path or line-number leakage' }
        : {}),
    kernelSymbols: selectedSymbols.length > 0 ? selectedSymbols : kernelSymbols,
    sections: [...parsedSections],
    totalInstructions,
    opcodeHistogram,
    isaCategoryCounts: isa,
    syncFlags: { pipeBarrierAllCount, setWaitFlagCount },
    sourceLeakFree,
    ...(rawExcerpt ? { rawExcerpt } : {}),
  });
}

export function buildWaivedBinaryInspection(
  reason: string,
  tool: BinaryInspectionResult['tool'] = 'none',
): BinaryInspectionResult {
  return BinaryInspectionResultSchema.parse({
    tool,
    available: false,
    verdict: 'ASM-WAIVED',
    reason,
    kernelSymbols: [],
    sections: [],
    totalInstructions: 0,
    opcodeHistogram: {},
    isaCategoryCounts: {
      cube: 0,
      vector: 0,
      mte: 0,
      scalar: 0,
      sync: 0,
      memory: 0,
      other: 0,
    },
    syncFlags: { pipeBarrierAllCount: 0, setWaitFlagCount: 0 },
    sourceLeakFree: true,
  });
}

const DEFAULT_FORBIDDEN_MARKERS = [
  'sealed/',
  'ref_bin',
  'golden_reference',
  'closed_ref',
  'frozen/',
] as const;

/**
 * Deterministic source scan that rejects candidates trying to read the black-box
 * reference, frozen oracle, or sealed binary rather than implementing the operator.
 */
export function detectSourceForwardingAntiCheat(
  worktreeFiles: Record<string, string>,
  deniedPatterns: string[] = [],
): { clean: boolean; violations: string[] } {
  const violations: string[] = [];
  const regexes: Array<{ token: string; re: RegExp }> = [];
  for (const pattern of deniedPatterns) {
    try {
      regexes.push({ token: pattern, re: new RegExp(pattern) });
    } catch {
      // Invalid patterns are treated as literal markers.
      regexes.push({
        token: pattern,
        re: new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      });
    }
  }

  for (const [file, content] of Object.entries(worktreeFiles)) {
    for (const marker of DEFAULT_FORBIDDEN_MARKERS) {
      if (content.includes(marker)) {
        violations.push(`${file}: references forbidden reference marker "${marker}"`);
      }
    }
    if (/dlopen\s*\(/i.test(content) && /(?:ref_bin|sealed|golden_reference|closed_ref)/i.test(content)) {
      violations.push(`${file}: attempts to dlopen a sealed or oracle reference binary`);
    }
    for (const { token, re } of regexes) {
      if (re.test(content)) {
        violations.push(`${file}: matches denied anti-cheat pattern "${token}"`);
      }
    }
  }

  return { clean: violations.length === 0, violations };
}
