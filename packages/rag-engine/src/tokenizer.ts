/**
 * Ascend C / CANN mixed Chinese-English technical corpus tokenizer.
 *
 * Designed to preserve domain identifiers (FP16, BF16, MTE2, L0C, TQue, msSanitizer),
 * decompose CamelCase and snake_case symbols (HostTiling -> hosttiling, host, tiling;
 * UB_ALIGN_32B -> ub, align, 32b), and generate CJK unigrams + bigrams.
 */

const ENGLISH_STOPWORDS = new Set<string>([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'because',
  'been',
  'before',
  'being',
  'between',
  'but',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'during',
  'each',
  'for',
  'from',
  'further',
  'had',
  'has',
  'have',
  'here',
  'how',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'may',
  'might',
  'more',
  'most',
  'no',
  'nor',
  'not',
  'of',
  'on',
  'once',
  'only',
  'or',
  'other',
  'our',
  'out',
  'own',
  'same',
  'shall',
  'should',
  'so',
  'some',
  'such',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'through',
  'to',
  'too',
  'under',
  'until',
  'very',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'while',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

const CHINESE_STOPWORDS = new Set<string>([
  '的',
  '了',
  '和',
  '是',
  '在',
  '有',
  '与',
  '及',
  '或',
  '等',
  '将',
  '把',
  '被',
  '之',
  '而',
  '并',
  '且',
  '这',
  '那',
  '也',
  '都',
  '就',
  '很',
  '着',
  '过',
  '吗',
  '呢',
  '吧',
  '啊',
]);

const SEGMENT_PATTERN = /[A-Za-z0-9_]+|[\u4e00-\u9fff]+/g;

/**
 * Split a single CamelCase / PascalCase / alphanumeric token (without underscores)
 * into sub-parts while preserving technical alphanumeric tokens like 32B, FP16, MTE2, L0C.
 */
function splitCamelCaseParts(rawPart: string): string[] {
  // Insert boundaries between:
  // 1) lowercase letter followed by uppercase letter: msSanitizer -> ms Sanitizer
  // 2) digit followed by uppercase letter followed by lowercase letter: 32Bit -> 32 Bit (keep 32B intact)
  // 3) multiple uppercase letters followed by uppercase+lowercase: UBAlign -> UB Align, TQue -> T Que
  const spaced = rawPart
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([0-9])([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');

  return spaced.split(/\s+/).filter((part) => part.length > 0);
}

/**
 * Emit normalized English/alphanumeric tokens from a contiguous `[A-Za-z0-9_]+` chunk.
 */
function tokenizeAsciiChunk(chunk: string, out: string[]): void {
  const underscoreParts = chunk.split(/_+/).filter((part) => part.length > 0);
  if (underscoreParts.length === 0) {
    return;
  }

  for (const part of underscoreParts) {
    const lowerPart = part.toLowerCase();
    const subParts = splitCamelCaseParts(part);

    if (subParts.length > 1) {
      // Preserve compound identifier (e.g. HostTiling -> hosttiling, msSanitizer -> mssanitizer, TQue -> tque).
      if (!ENGLISH_STOPWORDS.has(lowerPart)) {
        out.push(lowerPart);
      }
      for (const sub of subParts) {
        const lowerSub = sub.toLowerCase();
        if (!ENGLISH_STOPWORDS.has(lowerSub) && (lowerSub.length > 1 || /^[0-9]$/.test(lowerSub))) {
          out.push(lowerSub);
        }
      }
    } else if (!ENGLISH_STOPWORDS.has(lowerPart)) {
      out.push(lowerPart);
      // Extract alphabetic prefix for versioned/indexed hardware units (e.g. MTE2 -> mte, L0C -> l0c).
      const alphaPrefixMatch = /^([a-z]{2,})([0-9]+)$/.exec(lowerPart);
      if (alphaPrefixMatch?.[1] && !ENGLISH_STOPWORDS.has(alphaPrefixMatch[1])) {
        out.push(alphaPrefixMatch[1]);
      }
    }
  }
}

/**
 * Emit unigrams (excluding stopwords) and bigrams from a contiguous CJK character run.
 */
function tokenizeCjkChunk(chunk: string, out: string[]): void {
  const chars = Array.from(chunk);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (!CHINESE_STOPWORDS.has(ch)) {
      out.push(ch);
    }
    if (i + 1 < chars.length) {
      const nextCh = chars[i + 1]!;
      out.push(`${ch}${nextCh}`);
    }
  }
}

/**
 * Tokenize mixed Chinese/English Ascend C and CANN technical text.
 *
 * Examples:
 * - `HostTiling` -> `['hosttiling', 'host', 'tiling']`
 * - `UB_ALIGN_32B` -> `['ub', 'align', '32b']`
 * - `FP16 BF16 MTE2 L0C TQue msSanitizer` -> preserves all domain identifiers
 */
export function tokenizeAscendText(text: string): string[] {
  if (!text) {
    return [];
  }

  const tokens: string[] = [];
  for (const match of text.matchAll(SEGMENT_PATTERN)) {
    const segment = match[0];
    if (!segment) {
      continue;
    }
    if (segment.charCodeAt(0) >= 0x4e00 && segment.charCodeAt(0) <= 0x9fff) {
      tokenizeCjkChunk(segment, tokens);
    } else {
      tokenizeAsciiChunk(segment, tokens);
    }
  }

  return tokens;
}
