export type CodeLanguage =
  | 'cpp'
  | 'python'
  | 'json'
  | 'cmake'
  | 'markdown'
  | 'shell'
  | 'text';

export type CodeTokenKind =
  | 'plain'
  | 'keyword'
  | 'ascend'
  | 'type'
  | 'string'
  | 'comment'
  | 'number'
  | 'preprocessor'
  | 'key';

export interface CodeToken {
  text: string;
  kind: CodeTokenKind;
}

export const CODEX_LIGHT_TOKEN_COLORS: Record<CodeTokenKind, string> = {
  plain: '#111827',
  keyword: '#6d28d9',
  ascend: '#0f766e',
  type: '#1d4ed8',
  string: '#15803d',
  comment: '#6b7280',
  number: '#c2410c',
  preprocessor: '#7e22ce',
  key: '#0369a1',
};

export function inferCodeLanguage(filePath: string): CodeLanguage {
  const normalized = filePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  const base = (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized).toLowerCase();
  if (base === 'cmakelists.txt' || base.endsWith('.cmake')) {
    return 'cmake';
  }
  const dotIdx = base.lastIndexOf('.');
  const ext = dotIdx >= 0 ? base.slice(dotIdx) : '';
  switch (ext) {
    case '.cpp':
    case '.cc':
    case '.cxx':
    case '.c':
    case '.h':
    case '.hpp':
    case '.hh':
    case '.cu':
    case '.cuh':
      return 'cpp';
    case '.py':
    case '.pyi':
      return 'python';
    case '.json':
    case '.jsonl':
      return 'json';
    case '.md':
    case '.markdown':
      return 'markdown';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'shell';
    default:
      return 'text';
  }
}

const CPP_KEYWORDS = new Set([
  'alignas',
  'alignof',
  'and',
  'asm',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'constexpr',
  'consteval',
  'continue',
  'decltype',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'explicit',
  'export',
  'extern',
  'false',
  'final',
  'for',
  'friend',
  'goto',
  'if',
  'inline',
  'mutable',
  'namespace',
  'new',
  'noexcept',
  'nullptr',
  'operator',
  'override',
  'private',
  'protected',
  'public',
  'register',
  'reinterpret_cast',
  'return',
  'sizeof',
  'static',
  'static_assert',
  'static_cast',
  'struct',
  'switch',
  'template',
  'this',
  'throw',
  'true',
  'try',
  'typedef',
  'typeid',
  'typename',
  'union',
  'using',
  'virtual',
  'volatile',
  'while',
]);

const CPP_TYPES = new Set([
  'auto',
  'bool',
  'char',
  'double',
  'float',
  'half',
  'bfloat16_t',
  'int',
  'int8_t',
  'int16_t',
  'int32_t',
  'int64_t',
  'int4b_t',
  'long',
  'short',
  'signed',
  'size_t',
  'uint8_t',
  'uint16_t',
  'uint32_t',
  'uint64_t',
  'uint4b_t',
  'unsigned',
  'void',
  'fp16',
  'bf16',
  'fp32',
]);

const ASCEND_PRIMITIVES = new Set([
  '__aicore__',
  '__global__',
  '__gm__',
  '__local__',
  '__ub__',
  '__ca__',
  '__cb__',
  '__cc__',
  'AscendC',
  'LocalTensor',
  'GlobalTensor',
  'TPipe',
  'TQue',
  'TQueBind',
  'TBuf',
  'TPosition',
  'QuePosition',
  'DataCopy',
  'DataCopyPad',
  'DataCopyExtParams',
  'DataCopyPadExtParams',
  'PipeBarrier',
  'SetFlag',
  'WaitFlag',
  'CrossCoreSetFlag',
  'CrossCoreWaitFlag',
  'SyncAll',
  'GetBlockIdx',
  'GetBlockNum',
  'EnQue',
  'DeQue',
  'AllocTensor',
  'FreeTensor',
  'InitBuffer',
  'InitShareBuf',
  'InitGlobalMemory',
  'Add',
  'Sub',
  'Mul',
  'Div',
  'Adds',
  'Muls',
  'Axpy',
  'Sqrt',
  'Rsqrt',
  'Exp',
  'Ln',
  'Max',
  'Min',
  'ReduceSum',
  'ReduceMax',
  'Brcb',
  'Duplicate',
  'Cast',
  'Matmul',
  'HardEvent',
  'MTE2',
  'MTE3',
  'PIPE_V',
  'PIPE_M',
  'PIPE_S',
  'PIPE_MTE2',
  'PIPE_MTE3',
  'VECIN',
  'VECOUT',
  'VECCALC',
  'GM_ADDR',
  'KERNEL_TASK_TYPE_DEFAULT',
  'GET_TILING_DATA',
  'REGISTER_TILING_DEFAULT',
  'TILING_DATA_FIELD_DEF',
  'BEGIN_TILING_DATA_DEF',
  'END_TILING_DATA_DEF',
  'SetAtomicAdd',
  'SetAtomicNone',
  'DumpTensor',
  'PRINTF',
]);

const PYTHON_KEYWORDS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

const PYTHON_TYPES = new Set([
  'int',
  'float',
  'str',
  'bool',
  'bytes',
  'list',
  'dict',
  'tuple',
  'set',
  'object',
  'self',
  'cls',
  'torch',
  'np',
  'acl',
  'float16',
  'bfloat16',
  'float32',
]);

const CMAKE_COMMANDS = new Set([
  'cmake_minimum_required',
  'project',
  'set',
  'unset',
  'option',
  'if',
  'elseif',
  'else',
  'endif',
  'foreach',
  'endforeach',
  'function',
  'endfunction',
  'macro',
  'endmacro',
  'add_library',
  'add_executable',
  'add_custom_target',
  'add_custom_command',
  'target_include_directories',
  'target_link_libraries',
  'target_compile_options',
  'target_compile_definitions',
  'include',
  'include_directories',
  'find_package',
  'message',
  'install',
  'list',
  'file',
  'string',
]);

const SHELL_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'in',
  'do',
  'done',
  'while',
  'until',
  'case',
  'esac',
  'function',
  'return',
  'exit',
  'export',
  'local',
  'readonly',
  'set',
  'unset',
  'source',
  'echo',
  'cd',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'cat',
  'grep',
  'true',
  'false',
]);

function pushMergedToken(tokens: CodeToken[], text: string, kind: CodeTokenKind): void {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    tokens.push({ text, kind });
  }
}

function scanQuotedString(line: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return line.length;
}

function scanNumber(line: string, start: number): number {
  let i = start;
  if (line[i] === '0' && (line[i + 1] === 'x' || line[i + 1] === 'X' || line[i + 1] === 'b' || line[i + 1] === 'B')) {
    i += 2;
    while (i < line.length && /[0-9a-fA-F_]/.test(line[i]!)) {
      i += 1;
    }
  } else {
    while (i < line.length && /[0-9_]/.test(line[i]!)) {
      i += 1;
    }
    if (line[i] === '.' && i + 1 < line.length && /[0-9]/.test(line[i + 1]!)) {
      i += 1;
      while (i < line.length && /[0-9_]/.test(line[i]!)) {
        i += 1;
      }
    }
    if ((line[i] === 'e' || line[i] === 'E') && i + 1 < line.length) {
      let j = i + 1;
      if (line[j] === '+' || line[j] === '-') j += 1;
      if (j < line.length && /[0-9]/.test(line[j]!)) {
        i = j + 1;
        while (i < line.length && /[0-9_]/.test(line[i]!)) {
          i += 1;
        }
      }
    }
  }
  while (i < line.length && /[fFlLuU]/.test(line[i]!)) {
    i += 1;
  }
  return i;
}

function tokenizeCppLine(
  line: string,
  state?: { inBlockComment: boolean },
): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;

  if (state?.inBlockComment) {
    const closeIdx = line.indexOf('*/');
    if (closeIdx === -1) {
      return line ? [{ text: line, kind: 'comment' }] : [];
    }
    pushMergedToken(tokens, line.slice(0, closeIdx + 2), 'comment');
    state.inBlockComment = false;
    i = closeIdx + 2;
  }

  // Handle preprocessor directive when starting line (outside block comment)
  if (i === 0) {
    const preMatch = /^(\s*)(#\s*[A-Za-z_]\w*)(.*)$/.exec(line);
    if (preMatch) {
      if (preMatch[1]) pushMergedToken(tokens, preMatch[1], 'plain');
      pushMergedToken(tokens, preMatch[2]!, 'preprocessor');
      const rest = preMatch[3] ?? '';
      if (rest) {
        // Tokenize include path or macro args cleanly
        let r = 0;
        while (r < rest.length) {
          const ch = rest[r]!;
          if (ch === '"' || ch === '<') {
            const closeChar = ch === '"' ? '"' : '>';
            const end = rest.indexOf(closeChar, r + 1);
            if (end !== -1 && (ch === '"' || preMatch[2]!.includes('include'))) {
              pushMergedToken(tokens, rest.slice(r, end + 1), 'string');
              r = end + 1;
              continue;
            }
          }
          if (rest.startsWith('//', r)) {
            pushMergedToken(tokens, rest.slice(r), 'comment');
            break;
          }
          const sub = tokenizeCppSegment(rest.slice(r), state);
          for (const t of sub) pushMergedToken(tokens, t.text, t.kind);
          break;
        }
      }
      return tokens;
    }
  }

  const tail = tokenizeCppSegment(line.slice(i), state);
  for (const t of tail) pushMergedToken(tokens, t.text, t.kind);
  return tokens;
}

function tokenizeCppSegment(
  segment: string,
  state?: { inBlockComment: boolean },
): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (segment.startsWith('//', i)) {
      pushMergedToken(tokens, segment.slice(i), 'comment');
      break;
    }
    if (segment.startsWith('/*', i)) {
      const closeIdx = segment.indexOf('*/', i + 2);
      if (closeIdx === -1) {
        if (state) state.inBlockComment = true;
        pushMergedToken(tokens, segment.slice(i), 'comment');
        break;
      }
      pushMergedToken(tokens, segment.slice(i, closeIdx + 2), 'comment');
      i = closeIdx + 2;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      const end = scanQuotedString(segment, i, ch);
      pushMergedToken(tokens, segment.slice(i, end), 'string');
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(segment[i - 1]!))) {
      const end = scanNumber(segment, i);
      pushMergedToken(tokens, segment.slice(i, end), 'number');
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < segment.length && /[A-Za-z0-9_]/.test(segment[end]!)) {
        end += 1;
      }
      const word = segment.slice(i, end);
      let kind: CodeTokenKind = 'plain';
      if (ASCEND_PRIMITIVES.has(word)) {
        kind = 'ascend';
      } else if (CPP_KEYWORDS.has(word)) {
        kind = 'keyword';
      } else if (CPP_TYPES.has(word)) {
        kind = 'type';
      }
      pushMergedToken(tokens, word, kind);
      i = end;
      continue;
    }
    pushMergedToken(tokens, ch, 'plain');
    i += 1;
  }
  return tokens;
}

function tokenizePythonLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const decMatch = /^(\s*)(@[A-Za-z_][\w.]*)/.exec(line);
  if (decMatch) {
    if (decMatch[1]) pushMergedToken(tokens, decMatch[1], 'plain');
    pushMergedToken(tokens, decMatch[2]!, 'preprocessor');
    i = decMatch[0].length;
  }
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '#') {
      pushMergedToken(tokens, line.slice(i), 'comment');
      break;
    }
    if (
      (ch === 'f' || ch === 'r' || ch === 'b' || ch === 'u' || ch === 'F' || ch === 'R') &&
      (line[i + 1] === '"' || line[i + 1] === '\'')
    ) {
      const end = scanQuotedString(line, i + 1, line[i + 1]!);
      pushMergedToken(tokens, line.slice(i, end), 'string');
      i = end;
      continue;
    }
    if (ch === '"' || ch === '\'') {
      const triple = line.slice(i, i + 3);
      if (triple === '"""' || triple === "'''") {
        const close = line.indexOf(triple, i + 3);
        const end = close === -1 ? line.length : close + 3;
        pushMergedToken(tokens, line.slice(i, end), 'string');
        i = end;
        continue;
      }
      const end = scanQuotedString(line, i, ch);
      pushMergedToken(tokens, line.slice(i, end), 'string');
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]!))) {
      const end = scanNumber(line, i);
      pushMergedToken(tokens, line.slice(i, end), 'number');
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < line.length && /[A-Za-z0-9_]/.test(line[end]!)) end += 1;
      const word = line.slice(i, end);
      let kind: CodeTokenKind = 'plain';
      if (PYTHON_KEYWORDS.has(word)) kind = 'keyword';
      else if (PYTHON_TYPES.has(word)) kind = 'type';
      pushMergedToken(tokens, word, kind);
      i = end;
      continue;
    }
    pushMergedToken(tokens, ch, 'plain');
    i += 1;
  }
  return tokens;
}

function tokenizeJsonLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '"') {
      const end = scanQuotedString(line, i, '"');
      const after = line.slice(end).trimStart();
      const isKey = after.startsWith(':');
      pushMergedToken(tokens, line.slice(i, end), isKey ? 'key' : 'string');
      i = end;
      continue;
    }
    if ((ch === '-' && /[0-9]/.test(line[i + 1] ?? '')) || /[0-9]/.test(ch)) {
      const end = scanNumber(line, ch === '-' ? i + 1 : i);
      pushMergedToken(tokens, line.slice(i, end), 'number');
      i = end;
      continue;
    }
    if (/[a-z]/.test(ch)) {
      let end = i + 1;
      while (end < line.length && /[a-z]/.test(line[end]!)) end += 1;
      const word = line.slice(i, end);
      const kind: CodeTokenKind =
        word === 'true' || word === 'false' || word === 'null' ? 'keyword' : 'plain';
      pushMergedToken(tokens, word, kind);
      i = end;
      continue;
    }
    pushMergedToken(tokens, ch, 'plain');
    i += 1;
  }
  return tokens;
}

function tokenizeCmakeLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '#') {
      pushMergedToken(tokens, line.slice(i), 'comment');
      break;
    }
    if (ch === '"') {
      const end = scanQuotedString(line, i, '"');
      pushMergedToken(tokens, line.slice(i, end), 'string');
      i = end;
      continue;
    }
    if (line.startsWith('${', i)) {
      const end = line.indexOf('}', i + 2);
      if (end !== -1) {
        pushMergedToken(tokens, line.slice(i, end + 1), 'ascend');
        i = end + 1;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < line.length && /[A-Za-z0-9_]/.test(line[end]!)) end += 1;
      const word = line.slice(i, end);
      const kind: CodeTokenKind = CMAKE_COMMANDS.has(word.toLowerCase()) ? 'keyword' : 'plain';
      pushMergedToken(tokens, word, kind);
      i = end;
      continue;
    }
    pushMergedToken(tokens, ch, 'plain');
    i += 1;
  }
  return tokens;
}

function tokenizeMarkdownLine(line: string): CodeToken[] {
  const headingMatch = /^(\s*#{1,6}\s+.*)$/.exec(line);
  if (headingMatch) {
    return [{ text: line, kind: 'key' }];
  }
  if (/^\s*```/.test(line)) {
    return [{ text: line, kind: 'preprocessor' }];
  }
  if (/^\s*>/.test(line)) {
    return [{ text: line, kind: 'comment' }];
  }
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '`') {
      const end = line.indexOf('`', i + 1);
      if (end !== -1) {
        pushMergedToken(tokens, line.slice(i, end + 1), 'ascend');
        i = end + 1;
        continue;
      }
    }
    if (line.startsWith('**', i)) {
      const end = line.indexOf('**', i + 2);
      if (end !== -1) {
        pushMergedToken(tokens, line.slice(i, end + 2), 'keyword');
        i = end + 2;
        continue;
      }
    }
    pushMergedToken(tokens, ch, 'plain');
    i += 1;
  }
  return tokens;
}

function tokenizeShellLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '#') {
      pushMergedToken(tokens, line.slice(i), 'comment');
      break;
    }
    if (ch === '"' || ch === '\'') {
      const end = scanQuotedString(line, i, ch);
      pushMergedToken(tokens, line.slice(i, end), 'string');
      i = end;
      continue;
    }
    if (ch === '$') {
      let end = i + 1;
      if (line[end] === '{') {
        const close = line.indexOf('}', end + 1);
        end = close !== -1 ? close + 1 : line.length;
      } else {
        while (end < line.length && /[A-Za-z0-9_?]/.test(line[end]!)) end += 1;
      }
      pushMergedToken(tokens, line.slice(i, end), 'ascend');
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_-]/.test(line[i - 1]!))) {
      const end = scanNumber(line, i);
      pushMergedToken(tokens, line.slice(i, end), 'number');
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < line.length && /[A-Za-z0-9_]/.test(line[end]!)) end += 1;
      const word = line.slice(i, end);
      const kind: CodeTokenKind = SHELL_KEYWORDS.has(word) ? 'keyword' : 'plain';
      pushMergedToken(tokens, word, kind);
      i = end;
      continue;
    }
    pushMergedToken(tokens, ch, 'plain');
    i += 1;
  }
  return tokens;
}

export function tokenizeCodeLine(line: string, language: CodeLanguage | string): CodeToken[] {
  if (!line) return [];
  switch (language) {
    case 'cpp':
      return tokenizeCppLine(line);
    case 'python':
      return tokenizePythonLine(line);
    case 'json':
      return tokenizeJsonLine(line);
    case 'cmake':
      return tokenizeCmakeLine(line);
    case 'markdown':
      return tokenizeMarkdownLine(line);
    case 'shell':
      return tokenizeShellLine(line);
    default:
      return [{ text: line, kind: 'plain' }];
  }
}

export function tokenizeCodeLines(
  lines: readonly string[],
  language: CodeLanguage | string,
): CodeToken[][] {
  if (language === 'cpp') {
    const state = { inBlockComment: false };
    return lines.map((line) => tokenizeCppLine(line, state));
  }
  return lines.map((line) => tokenizeCodeLine(line, language));
}

// -----------------------------------------------------------------------------
// Inline Word-Level Diff Engine
// -----------------------------------------------------------------------------

export interface InlineDiffSpan {
  text: string;
  changed: boolean;
}

export interface InlineHighlightPair {
  oldSpans: InlineDiffSpan[];
  newSpans: InlineDiffSpan[];
}

function splitWordTokens(text: string): string[] {
  if (!text) return [];
  const matches = text.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/g);
  return matches ?? [text];
}

function pushInlineSpan(spans: InlineDiffSpan[], text: string, changed: boolean): void {
  if (!text) return;
  const last = spans[spans.length - 1];
  if (last && last.changed === changed) {
    last.text += text;
  } else {
    spans.push({ text, changed });
  }
}

export function computeInlineHighlights(oldLine: string, newLine: string): InlineHighlightPair {
  if (oldLine === newLine) {
    return {
      oldSpans: oldLine ? [{ text: oldLine, changed: false }] : [],
      newSpans: newLine ? [{ text: newLine, changed: false }] : [],
    };
  }
  if (!oldLine) {
    return {
      oldSpans: [],
      newSpans: [{ text: newLine, changed: true }],
    };
  }
  if (!newLine) {
    return {
      oldSpans: [{ text: oldLine, changed: true }],
      newSpans: [],
    };
  }

  const a = splitWordTokens(oldLine);
  const b = splitWordTokens(newLine);

  // Trim common prefix & suffix tokens for fast LCS
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  const oldSpans: InlineDiffSpan[] = [];
  const newSpans: InlineDiffSpan[] = [];

  for (let i = 0; i < prefix; i += 1) {
    pushInlineSpan(oldSpans, a[i]!, false);
    pushInlineSpan(newSpans, b[i]!, false);
  }

  const m = aMid.length;
  const n = bMid.length;

  if (m === 0 && n === 0) {
    // Nothing in middle
  } else if (m * n > 40_000) {
    // Fallback for extremely long minified lines
    pushInlineSpan(oldSpans, aMid.join(''), true);
    pushInlineSpan(newSpans, bMid.join(''), true);
  } else {
    // Standard LCS DP table
    const dp = new Int32Array((m + 1) * (n + 1));
    const cols = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) {
          dp[i * cols + j] = 1 + dp[(i + 1) * cols + (j + 1)]!;
        } else {
          const down = dp[(i + 1) * cols + j]!;
          const right = dp[i * cols + (j + 1)]!;
          dp[i * cols + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        pushInlineSpan(oldSpans, aMid[i]!, false);
        pushInlineSpan(newSpans, bMid[j]!, false);
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        pushInlineSpan(oldSpans, aMid[i]!, true);
        i += 1;
      } else {
        pushInlineSpan(newSpans, bMid[j]!, true);
        j += 1;
      }
    }
    while (i < m) {
      pushInlineSpan(oldSpans, aMid[i]!, true);
      i += 1;
    }
    while (j < n) {
      pushInlineSpan(newSpans, bMid[j]!, true);
      j += 1;
    }
  }

  for (let i = a.length - suffix; i < a.length; i += 1) {
    pushInlineSpan(oldSpans, a[i]!, false);
  }
  for (let i = b.length - suffix; i < b.length; i += 1) {
    pushInlineSpan(newSpans, b[i]!, false);
  }

  return { oldSpans, newSpans };
}

// -----------------------------------------------------------------------------
// Unified & Split Diff Engine
// -----------------------------------------------------------------------------

export type DiffRowKind = 'hunk' | 'context' | 'add' | 'del' | 'meta';

export interface UnifiedDiffRow {
  index: number;
  kind: DiffRowKind;
  oldLineNo?: number;
  newLineNo?: number;
  content: string;
  rawLine: string;
  hunkIndex?: number;
  inlineSpans?: InlineDiffSpan[];
}

export interface DiffHunkInfo {
  hunkIndex: number;
  rowIndex: number;
  firstChangeRowIndex: number;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
}

export interface ParsedUnifiedPatch {
  rows: UnifiedDiffRow[];
  hunks: DiffHunkInfo[];
  hunkIndices: number[];
  insertions: number;
  deletions: number;
  isBinary: boolean;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

function annotatePairedInlineHighlights(rows: UnifiedDiffRow[]): void {
  let i = 0;
  while (i < rows.length) {
    if (rows[i]!.kind !== 'del') {
      i += 1;
      continue;
    }
    const delStart = i;
    while (i < rows.length && rows[i]!.kind === 'del') {
      i += 1;
    }
    const delEnd = i;
    const addStart = i;
    while (i < rows.length && rows[i]!.kind === 'add') {
      i += 1;
    }
    const addEnd = i;

    const delCount = delEnd - delStart;
    const addCount = addEnd - addStart;
    const pairCount = Math.min(delCount, addCount);
    for (let k = 0; k < pairCount; k += 1) {
      const delRow = rows[delStart + k]!;
      const addRow = rows[addStart + k]!;
      const { oldSpans, newSpans } = computeInlineHighlights(delRow.content, addRow.content);
      delRow.inlineSpans = oldSpans;
      addRow.inlineSpans = newSpans;
    }
  }
}

export function parseUnifiedPatch(patch: string): ParsedUnifiedPatch {
  if (!patch) {
    return {
      rows: [],
      hunks: [],
      hunkIndices: [],
      insertions: 0,
      deletions: 0,
      isBinary: false,
    };
  }

  const rawLines = patch.split(/\r?\n/);
  // Trim single trailing empty line produced by trailing newline
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const rows: UnifiedDiffRow[] = [];
  const hunks: DiffHunkInfo[] = [];
  let isBinary = false;
  let insertions = 0;
  let deletions = 0;

  let inHunk = false;
  let currentHunkIndex = -1;
  let oldLineNo = 0;
  let newLineNo = 0;

  for (const rawLine of rawLines) {
    if (
      rawLine.startsWith('Binary files ') ||
      rawLine === 'GIT binary patch'
    ) {
      isBinary = true;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(rawLine);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3]!, 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;

      currentHunkIndex = hunks.length;
      const rowIndex = rows.length;
      rows.push({
        index: rowIndex,
        kind: 'hunk',
        content: rawLine,
        rawLine,
        hunkIndex: currentHunkIndex,
      });
      hunks.push({
        hunkIndex: currentHunkIndex,
        rowIndex,
        firstChangeRowIndex: rowIndex,
        oldStart,
        oldCount,
        newStart,
        newCount,
        header: rawLine,
      });
      inHunk = true;
      oldLineNo = oldStart;
      newLineNo = newStart;
      continue;
    }

    if (!inHunk) {
      rows.push({
        index: rows.length,
        kind: 'meta',
        content: rawLine,
        rawLine,
      });
      continue;
    }

    if (rawLine.startsWith('+')) {
      const rowIndex = rows.length;
      const hunkInfo = hunks[currentHunkIndex]!;
      if (hunkInfo.firstChangeRowIndex === hunkInfo.rowIndex) {
        hunkInfo.firstChangeRowIndex = rowIndex;
      }
      insertions += 1;
      rows.push({
        index: rowIndex,
        kind: 'add',
        newLineNo,
        content: rawLine.slice(1),
        rawLine,
        hunkIndex: currentHunkIndex,
      });
      newLineNo += 1;
    } else if (rawLine.startsWith('-')) {
      const rowIndex = rows.length;
      const hunkInfo = hunks[currentHunkIndex]!;
      if (hunkInfo.firstChangeRowIndex === hunkInfo.rowIndex) {
        hunkInfo.firstChangeRowIndex = rowIndex;
      }
      deletions += 1;
      rows.push({
        index: rowIndex,
        kind: 'del',
        oldLineNo,
        content: rawLine.slice(1),
        rawLine,
        hunkIndex: currentHunkIndex,
      });
      oldLineNo += 1;
    } else if (rawLine.startsWith('\\')) {
      // "\ No newline at end of file"
      rows.push({
        index: rows.length,
        kind: 'meta',
        content: rawLine,
        rawLine,
        hunkIndex: currentHunkIndex,
      });
    } else if (
      rawLine.startsWith('diff --git ') ||
      rawLine.startsWith('--- ') ||
      rawLine.startsWith('+++ ')
    ) {
      inHunk = false;
      rows.push({
        index: rows.length,
        kind: 'meta',
        content: rawLine,
        rawLine,
      });
    } else {
      const content = rawLine.startsWith(' ') ? rawLine.slice(1) : rawLine;
      rows.push({
        index: rows.length,
        kind: 'context',
        oldLineNo,
        newLineNo,
        content,
        rawLine,
        hunkIndex: currentHunkIndex,
      });
      oldLineNo += 1;
      newLineNo += 1;
    }
  }

  annotatePairedInlineHighlights(rows);

  return {
    rows,
    hunks,
    hunkIndices: hunks.map((h) => h.rowIndex),
    insertions,
    deletions,
    isBinary,
  };
}

export interface SplitDiffCell {
  lineNo?: number;
  content: string;
  kind: 'context' | 'add' | 'del' | 'empty';
  inlineSpans?: InlineDiffSpan[];
}

export interface SplitDiffRow {
  index: number;
  kind: 'hunk' | 'pair' | 'collapsed';
  hunkIndex?: number;
  hunkHeader?: string;
  left?: SplitDiffCell;
  right?: SplitDiffCell;
  gapId?: string;
  collapsedCount?: number;
  collapsedOldStart?: number;
  collapsedNewStart?: number;
  collapsedLines?: string[];
}

export interface BuiltSplitDiff {
  rows: SplitDiffRow[];
  hunks: DiffHunkInfo[];
  hunkIndices: number[];
}

export interface BuildDiffRowsOptions {
  originalContent?: string;
  modifiedContent?: string;
  collapseGaps?: boolean;
  expandedGapIds?: ReadonlySet<string>;
}

function splitContentLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

export function buildSplitDiffRows(
  patchOrParsed: string | ParsedUnifiedPatch,
  options: BuildDiffRowsOptions = {},
): BuiltSplitDiff {
  const parsed =
    typeof patchOrParsed === 'string' ? parseUnifiedPatch(patchOrParsed) : patchOrParsed;

  const origLines =
    options.originalContent !== undefined ? splitContentLines(options.originalContent) : undefined;
  const modLines =
    options.modifiedContent !== undefined ? splitContentLines(options.modifiedContent) : undefined;
  const useGaps = Boolean(options.collapseGaps && origLines && parsed.hunks.length > 0);
  const expanded = options.expandedGapIds;

  const splitRows: SplitDiffRow[] = [];
  const hunkIndices: number[] = [];

  const pushGapOrExpanded = (
    gapId: string,
    oldStart1Based: number,
    oldEnd1Based: number,
    newStart1Based: number,
  ) => {
    const count = oldEnd1Based - oldStart1Based + 1;
    if (count <= 0 || !origLines) return;
    const slice = origLines.slice(oldStart1Based - 1, oldEnd1Based);
    if (slice.length === 0) return;

    if (expanded?.has(gapId)) {
      for (let k = 0; k < slice.length; k += 1) {
        const line = slice[k]!;
        splitRows.push({
          index: splitRows.length,
          kind: 'pair',
          left: { lineNo: oldStart1Based + k, content: line, kind: 'context' },
          right: { lineNo: newStart1Based + k, content: line, kind: 'context' },
        });
      }
    } else {
      splitRows.push({
        index: splitRows.length,
        kind: 'collapsed',
        gapId,
        collapsedCount: slice.length,
        collapsedOldStart: oldStart1Based,
        collapsedNewStart: newStart1Based,
        collapsedLines: slice,
      });
    }
  };

  let prevHunkOldEnd = 0; // last 1-based old line included in previous hunk
  let prevHunkNewEnd = 0;

  let i = 0;
  const rows = parsed.rows;
  while (i < rows.length) {
    const row = rows[i]!;
    if (row.kind === 'meta') {
      i += 1;
      continue;
    }

    if (row.kind === 'hunk') {
      const hunk = parsed.hunks[row.hunkIndex!];
      if (useGaps && hunk && hunk.oldStart > 1) {
        const gapStartOld = prevHunkOldEnd + 1;
        const gapEndOld = hunk.oldStart - 1;
        const gapStartNew = prevHunkNewEnd + 1;
        if (gapEndOld >= gapStartOld) {
          pushGapOrExpanded(`gap-${hunk.hunkIndex}`, gapStartOld, gapEndOld, gapStartNew);
        }
      }
      if (hunk) {
        prevHunkOldEnd = hunk.oldStart + Math.max(0, hunk.oldCount) - 1;
        prevHunkNewEnd = hunk.newStart + Math.max(0, hunk.newCount) - 1;
      }

      const splitHunkIdx = splitRows.length;
      hunkIndices.push(splitHunkIdx);
      splitRows.push({
        index: splitHunkIdx,
        kind: 'hunk',
        hunkIndex: row.hunkIndex,
        hunkHeader: row.content,
      });
      i += 1;
      continue;
    }

    if (row.kind === 'context') {
      splitRows.push({
        index: splitRows.length,
        kind: 'pair',
        hunkIndex: row.hunkIndex,
        left: { lineNo: row.oldLineNo, content: row.content, kind: 'context' },
        right: { lineNo: row.newLineNo, content: row.content, kind: 'context' },
      });
      i += 1;
      continue;
    }

    if (row.kind === 'del' || row.kind === 'add') {
      const dels: UnifiedDiffRow[] = [];
      const adds: UnifiedDiffRow[] = [];
      while (i < rows.length && rows[i]!.kind === 'del') {
        dels.push(rows[i]!);
        i += 1;
      }
      while (i < rows.length && rows[i]!.kind === 'add') {
        adds.push(rows[i]!);
        i += 1;
      }
      const maxLen = Math.max(dels.length, adds.length);
      for (let k = 0; k < maxLen; k += 1) {
        const d = dels[k];
        const a = adds[k];
        splitRows.push({
          index: splitRows.length,
          kind: 'pair',
          hunkIndex: d?.hunkIndex ?? a?.hunkIndex,
          left: d
            ? {
                lineNo: d.oldLineNo,
                content: d.content,
                kind: 'del',
                inlineSpans: d.inlineSpans,
              }
            : { content: '', kind: 'empty' },
          right: a
            ? {
                lineNo: a.newLineNo,
                content: a.content,
                kind: 'add',
                inlineSpans: a.inlineSpans,
              }
            : { content: '', kind: 'empty' },
        });
      }
      continue;
    }

    i += 1;
  }

  if (useGaps && origLines) {
    const totalOrig = origLines.length;
    const tailLimit = modLines ? Math.min(totalOrig, prevHunkOldEnd + (modLines.length - prevHunkNewEnd)) : totalOrig;
    if (prevHunkOldEnd < tailLimit) {
      pushGapOrExpanded('gap-tail', prevHunkOldEnd + 1, tailLimit, prevHunkNewEnd + 1);
    }
  }

  return {
    rows: splitRows,
    hunks: parsed.hunks,
    hunkIndices,
  };
}

export type UnifiedDisplayRow =
  | {
      kind: 'diff';
      index: number;
      row: UnifiedDiffRow;
    }
  | {
      kind: 'collapsed';
      index: number;
      gapId: string;
      collapsedCount: number;
      oldStart: number;
      newStart: number;
      lines: string[];
    };

export function buildUnifiedDisplayRows(
  parsed: ParsedUnifiedPatch,
  options: BuildDiffRowsOptions = {},
): { items: UnifiedDisplayRow[]; hunkIndices: number[] } {
  const origLines =
    options.originalContent !== undefined ? splitContentLines(options.originalContent) : undefined;
  const modLines =
    options.modifiedContent !== undefined ? splitContentLines(options.modifiedContent) : undefined;
  const useGaps = Boolean(options.collapseGaps && origLines && parsed.hunks.length > 0);
  const expanded = options.expandedGapIds;

  const items: UnifiedDisplayRow[] = [];
  const hunkIndices: number[] = [];

  const pushGapOrExpanded = (
    gapId: string,
    oldStart1Based: number,
    oldEnd1Based: number,
    newStart1Based: number,
  ) => {
    if (!origLines) return;
    const count = oldEnd1Based - oldStart1Based + 1;
    if (count <= 0) return;
    const slice = origLines.slice(oldStart1Based - 1, oldEnd1Based);
    if (slice.length === 0) return;

    if (expanded?.has(gapId)) {
      for (let k = 0; k < slice.length; k += 1) {
        const line = slice[k]!;
        items.push({
          kind: 'diff',
          index: items.length,
          row: {
            index: -1,
            kind: 'context',
            oldLineNo: oldStart1Based + k,
            newLineNo: newStart1Based + k,
            content: line,
            rawLine: ` ${line}`,
          },
        });
      }
    } else {
      items.push({
        kind: 'collapsed',
        index: items.length,
        gapId,
        collapsedCount: slice.length,
        oldStart: oldStart1Based,
        newStart: newStart1Based,
        lines: slice,
      });
    }
  };

  let prevHunkOldEnd = 0;
  let prevHunkNewEnd = 0;

  for (const row of parsed.rows) {
    if (row.kind === 'meta' && !row.rawLine.startsWith('\\')) {
      continue;
    }
    if (row.kind === 'hunk') {
      const hunk = parsed.hunks[row.hunkIndex!];
      if (useGaps && hunk && hunk.oldStart > 1) {
        const gapStartOld = prevHunkOldEnd + 1;
        const gapEndOld = hunk.oldStart - 1;
        const gapStartNew = prevHunkNewEnd + 1;
        if (gapEndOld >= gapStartOld) {
          pushGapOrExpanded(`gap-${hunk.hunkIndex}`, gapStartOld, gapEndOld, gapStartNew);
        }
      }
      if (hunk) {
        prevHunkOldEnd = hunk.oldStart + Math.max(0, hunk.oldCount) - 1;
        prevHunkNewEnd = hunk.newStart + Math.max(0, hunk.newCount) - 1;
      }
      hunkIndices.push(items.length);
    }
    items.push({
      kind: 'diff',
      index: items.length,
      row,
    });
  }

  if (useGaps && origLines) {
    const totalOrig = origLines.length;
    const tailLimit = modLines ? Math.min(totalOrig, prevHunkOldEnd + (modLines.length - prevHunkNewEnd)) : totalOrig;
    if (prevHunkOldEnd < tailLimit) {
      pushGapOrExpanded('gap-tail', prevHunkOldEnd + 1, tailLimit, prevHunkNewEnd + 1);
    }
  }

  return { items, hunkIndices };
}
