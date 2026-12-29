export type MarkdownAlign = 'left' | 'center' | 'right';

export interface MarkdownHeadingBlock {
  type: 'heading';
  level: 1 | 2 | 3 | 4;
  text: string;
}

export interface MarkdownCodeBlock {
  type: 'code_block';
  lang: string;
  code: string;
}

export interface MarkdownTableBlock {
  type: 'table';
  align: MarkdownAlign[];
  header: string[];
  rows: string[][];
}

export interface MarkdownListBlock {
  type: 'list';
  ordered: boolean;
  listStyle?: 'decimal' | 'upper-alpha';
  items: string[];
}

export interface MarkdownBlockquoteBlock {
  type: 'blockquote';
  text: string;
}

export interface MarkdownHrBlock {
  type: 'hr';
}

export interface MarkdownParagraphBlock {
  type: 'paragraph';
  text: string;
}

export type MarkdownBlock =
  | MarkdownHeadingBlock
  | MarkdownCodeBlock
  | MarkdownTableBlock
  | MarkdownListBlock
  | MarkdownBlockquoteBlock
  | MarkdownHrBlock
  | MarkdownParagraphBlock;

export interface MarkdownTextInline {
  type: 'text';
  text: string;
}

export interface MarkdownCodeInline {
  type: 'code';
  text: string;
}

export interface MarkdownStrongInline {
  type: 'strong';
  children: MarkdownInline[];
}

export interface MarkdownEmInline {
  type: 'em';
  children: MarkdownInline[];
}

export interface MarkdownLinkInline {
  type: 'link';
  text: string;
  url: string;
}

export interface MarkdownMentionInline {
  type: 'mention';
  name: string;
}

export type MarkdownInline =
  | MarkdownTextInline
  | MarkdownCodeInline
  | MarkdownStrongInline
  | MarkdownEmInline
  | MarkdownLinkInline
  | MarkdownMentionInline;

const FENCE_START_RE = /^\s*```(.*)$/;
const FENCE_END_RE = /^\s*```\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,4})\s+(.*)$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^\s*>\s?/;
const UL_ITEM_RE = /^\s{0,3}[-*+]\s+(.*)$/;
const OL_ITEM_RE = /^\s{0,3}\d+(?:[.)]\s+|[、）]\s*)(.*)$/;
const ALPHA_ITEM_RE = /^\s{0,3}[A-Z][.、)]\s+(.*)$/;
const CIRCLED_ITEM_RE = /^\s{0,3}[①②③④⑤⑥⑦⑧⑨⑩]\s*(.*)$/;
const TABLE_SEPARATOR_CELL_RE = /^:?-{3,}:?$/;
const SAFE_LINK_RE = /^https?:\/\//i;
const MENTION_RE = /^@([A-Za-z0-9_-]+)/;
const LINK_RE = /^\[([^\]]+)\]\(([^)\s]+)\)/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? '';
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line: string): MarkdownAlign[] | null {
  if (!line.includes('|')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const align: MarkdownAlign[] = [];
  for (const raw of cells) {
    const cell = raw.trim();
    if (!TABLE_SEPARATOR_CELL_RE.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    align.push(left && right ? 'center' : right ? 'right' : 'left');
  }
  return align;
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const line = lines[index];
  const next = lines[index + 1];
  if (!line || !next || !line.includes('|')) return false;
  const align = parseTableSeparator(next);
  if (!align) return false;
  return splitTableRow(line).length === align.length;
}

type ListKind = 'bullet' | 'decimal' | 'upper-alpha' | 'circled';

function isUpperAlphaListStart(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  if (!ALPHA_ITEM_RE.test(line)) return false;
  const next = lines[index + 1];
  if (next !== undefined && ALPHA_ITEM_RE.test(next)) return true;
  const prev = index > 0 ? (lines[index - 1] ?? '').trimEnd() : '';
  return /[:：]$/.test(prev);
}

function startListKind(lines: readonly string[], index: number): ListKind | null {
  const line = lines[index] ?? '';
  if (UL_ITEM_RE.test(line)) return 'bullet';
  if (OL_ITEM_RE.test(line)) return 'decimal';
  if (isUpperAlphaListStart(lines, index)) return 'upper-alpha';
  if (CIRCLED_ITEM_RE.test(line)) return 'circled';
  return null;
}

function isBlockStart(lines: readonly string[], index: number): boolean {
  const line = lines[index];
  if (!line) return false;
  return (
    FENCE_START_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    isTableStart(lines, index) ||
    startListKind(lines, index) !== null
  );
}

function listItemText(line: string, kind: ListKind): string | null {
  switch (kind) {
    case 'bullet': {
      const match = UL_ITEM_RE.exec(line);
      return match ? (match[1] ?? '').trim() : null;
    }
    case 'decimal': {
      const match = OL_ITEM_RE.exec(line);
      return match ? (match[1] ?? '').trim() : null;
    }
    case 'upper-alpha': {
      const match = ALPHA_ITEM_RE.exec(line);
      return match ? (match[1] ?? '').trim() : null;
    }
    case 'circled': {
      const match = CIRCLED_ITEM_RE.exec(line);
      return match ? (match[1] ?? '').trim() : null;
    }
    default:
      return null;
  }
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    const fence = FENCE_START_RE.exec(line);
    if (fence) {
      const lang = (fence[1] ?? '').trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE_END_RE.test(lines[i] ?? '')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code_block', lang, code: codeLines.join('\n') });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const hashes = heading[1] ?? '#';
      const level = Math.min(hashes.length, 4) as 1 | 2 | 3 | 4;
      const text = (heading[2] ?? '').replace(/\s+#+\s*$/, '').trim();
      blocks.push({ type: 'heading', level, text });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (isTableStart(lines, i)) {
      const header = splitTableRow(line);
      const align = parseTableSeparator(lines[i + 1] ?? '') ?? [];
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i] ?? '';
        if (rowLine.trim().length === 0 || !rowLine.includes('|')) break;
        if (FENCE_START_RE.test(rowLine) || HEADING_RE.test(rowLine) || HR_RE.test(rowLine)) break;
        const cells = splitTableRow(rowLine);
        rows.push(
          Array.from({ length: header.length }, (_, col) => cells[col] ?? ''),
        );
        i += 1;
      }
      blocks.push({ type: 'table', align, header, rows });
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(QUOTE_RE, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', text: quoteLines.join('\n') });
      continue;
    }

    const listKind = startListKind(lines, i);
    if (listKind !== null) {
      const ordered = listKind !== 'bullet';
      const items: string[] = [];
      let current: string | null = null;
      while (i < lines.length) {
        const itemLine = lines[i] ?? '';
        if (itemLine.trim().length === 0) break;
        const nextItem = listItemText(itemLine, listKind);
        if (nextItem !== null) {
          if (current !== null) items.push(current.trim());
          current = nextItem;
          i += 1;
          continue;
        }
        if (current !== null && /^\s+/.test(itemLine)) {
          current = `${current} ${itemLine.trim()}`;
          i += 1;
          continue;
        }
        break;
      }
      if (current !== null) items.push(current.trim());
      const block: MarkdownListBlock = { type: 'list', ordered, items };
      if (listKind === 'upper-alpha') block.listStyle = 'upper-alpha';
      blocks.push(block);
      continue;
    }

    const paragraphLines: string[] = [];
    while (i < lines.length) {
      const paraLine = lines[i] ?? '';
      if (paraLine.trim().length === 0) break;
      if (paragraphLines.length > 0 && isBlockStart(lines, i)) break;
      paragraphLines.push(paraLine.trim());
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: paragraphLines.join('\n') });
  }

  return blocks;
}

function pushText(nodes: MarkdownInline[], text: string): void {
  if (text.length === 0) return;
  const last = nodes[nodes.length - 1];
  if (last?.type === 'text') {
    last.text += text;
  } else {
    nodes.push({ type: 'text', text });
  }
}

function canOpenEmphasis(text: string, index: number): boolean {
  const prev = index > 0 ? (text[index - 1] ?? '') : '';
  const next = text[index + 1] ?? '';
  if (next.length === 0 || /\s/.test(next) || next === '*') return false;
  if (/[A-Za-z0-9_]/.test(prev)) return false;
  return true;
}

function findEmphasisClose(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] !== '*') continue;
    if (text[i + 1] === '*') {
      i += 1;
      continue;
    }
    const prev = text[i - 1] ?? '';
    const next = text[i + 1] ?? '';
    if (prev.length === 0 || /\s/.test(prev)) continue;
    if (next.length > 0 && /[A-Za-z0-9_]/.test(next)) continue;
    return i;
  }
  return -1;
}

export function parseMarkdownInlines(text: string): MarkdownInline[] {
  const nodes: MarkdownInline[] = [];
  let plain = '';
  let i = 0;

  const flushPlain = () => {
    if (plain.length > 0) {
      pushText(nodes, plain);
      plain = '';
    }
  };

  while (i < text.length) {
    const ch = text[i] ?? '';

    if (ch === '`') {
      const close = text.indexOf('`', i + 1);
      if (close > i + 1) {
        flushPlain();
        nodes.push({ type: 'code', text: text.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
    }

    if (ch === '*') {
      if (text.startsWith('**', i)) {
        const close = text.indexOf('**', i + 2);
        if (close > i + 2) {
          flushPlain();
          nodes.push({ type: 'strong', children: parseMarkdownInlines(text.slice(i + 2, close)) });
          i = close + 2;
          continue;
        }
      } else if (canOpenEmphasis(text, i)) {
        const close = findEmphasisClose(text, i + 1);
        if (close > i + 1) {
          flushPlain();
          nodes.push({ type: 'em', children: parseMarkdownInlines(text.slice(i + 1, close)) });
          i = close + 1;
          continue;
        }
      }
    }

    if (ch === '_' && text.startsWith('__', i)) {
      const prev = i > 0 ? (text[i - 1] ?? '') : '';
      const next = text[i + 2] ?? '';
      if (!/[A-Za-z0-9_]/.test(prev) && next.length > 0 && !/\s/.test(next)) {
        const close = text.indexOf('__', i + 2);
        if (close > i + 2) {
          const inner = text.slice(i + 2, close);
          const after = text[close + 2] ?? '';
          const innerEnd = inner[inner.length - 1] ?? '';
          if (
            !/[A-Za-z0-9_]/.test(after) &&
            innerEnd.length > 0 &&
            !/\s/.test(innerEnd)
          ) {
            flushPlain();
            nodes.push({ type: 'strong', children: parseMarkdownInlines(inner) });
            i = close + 2;
            continue;
          }
        }
      }
    }

    if (ch === '[') {
      const link = LINK_RE.exec(text.slice(i));
      if (link) {
        const label = link[1] ?? '';
        const url = link[2] ?? '';
        if (SAFE_LINK_RE.test(url)) {
          flushPlain();
          nodes.push({ type: 'link', text: label, url });
          i += link[0].length;
          continue;
        }
        plain += link[0];
        i += link[0].length;
        continue;
      }
    }

    if (ch === '@') {
      const prev = i > 0 ? (text[i - 1] ?? '') : '';
      if (!/[A-Za-z0-9_]/.test(prev)) {
        const mention = MENTION_RE.exec(text.slice(i));
        if (mention) {
          flushPlain();
          nodes.push({ type: 'mention', name: mention[1] ?? '' });
          i += mention[0].length;
          continue;
        }
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}

export function stripMarkdownToPlainPreview(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const pieces: string[] = [];
  for (const line of lines) {
    if (FENCE_START_RE.test(line)) continue;
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)) continue;
    if (HR_RE.test(line)) continue;
    let piece = line;
    piece = piece.replace(/^\s{0,3}#{1,6}\s+/, '');
    piece = piece.replace(/^(?:\s*>\s?)+/, '');
    piece = piece.replace(/^\s*(?:(?:[-*+]|\d+[.)]|[A-Z][.)、])\s+|\d+[、）]\s*|[①-⑩]\s*)/, '');
    piece = piece.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string) => label);
    piece = piece.replace(/\*\*|__/g, '');
    piece = piece.replace(/`/g, '');
    piece = piece.replace(/\*/g, '');
    piece = piece.replace(/\|/g, ' ');
    pieces.push(piece.trim());
  }
  return pieces.join(' ').replace(/\s+/g, ' ').trim();
}
