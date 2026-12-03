import { describe, expect, it } from 'vitest';
import {
  buildSplitDiffRows,
  buildUnifiedDisplayRows,
  computeInlineHighlights,
  inferCodeLanguage,
  parseUnifiedPatch,
  tokenizeCodeLine,
  tokenizeCodeLines,
} from '../src/renderer/lib/code-engine.js';

describe('@multiops/desktop code-engine', () => {
  it('infers language from file paths accurately', () => {
    expect(inferCodeLanguage('stage2/branches/arch-0/src/rms_norm_kernel.cpp')).toBe('cpp');
    expect(inferCodeLanguage('include/tiling.h')).toBe('cpp');
    expect(inferCodeLanguage('scripts/verify.py')).toBe('python');
    expect(inferCodeLanguage('frozen/spec_contract.json')).toBe('json');
    expect(inferCodeLanguage('CMakeLists.txt')).toBe('cmake');
    expect(inferCodeLanguage('README.md')).toBe('markdown');
    expect(inferCodeLanguage('build.sh')).toBe('shell');
    expect(inferCodeLanguage('notes.txt')).toBe('text');
  });

  it('tokenizes Ascend C C++ lines with dedicated Ascend primitives and preserves line text invariant', () => {
    const sampleLines = [
      '#include "kernel_operator.h"',
      'extern "C" __global__ __aicore__ void rms_norm_kernel(GM_ADDR x, GM_ADDR y) {',
      '  TPipe pipe;',
      '  TQue<QuePosition::VECIN, 2> inQueueX;',
      '  TBuf<TPosition::VECCALC> tmpBuf;',
      '  LocalTensor<half> xLocal = inQueueX.AllocTensor<half>();',
      '  GlobalTensor<half> xGm;',
      '  DataCopyPad(xLocal, xGm[GetBlockIdx() * 256], copyParams, padParams);',
      '  PipeBarrier<PIPE_V>();',
      '  SetFlag<HardEvent::MTE2_V>(0);',
      '  WaitFlag<HardEvent::MTE2_V>(0);',
      '  return; // done in 32 blocks, GetBlockNum()',
      '}',
    ];

    const tokenized = tokenizeCodeLines(sampleLines, 'cpp');
    tokenized.forEach((tokens, i) => {
      expect(tokens.map((t) => t.text).join('')).toBe(sampleLines[i]);
    });

    const line1 = tokenizeCodeLine(sampleLines[1]!, 'cpp');
    expect(line1.some((t) => t.text === '__global__' && t.kind === 'ascend')).toBe(true);
    expect(line1.some((t) => t.text === '__aicore__' && t.kind === 'ascend')).toBe(true);
    expect(line1.some((t) => t.text === 'GM_ADDR' && t.kind === 'ascend')).toBe(true);
    expect(line1.some((t) => t.text === 'void' && t.kind === 'type')).toBe(true);

    const line3 = tokenizeCodeLine(sampleLines[3]!, 'cpp');
    expect(line3.some((t) => t.text === 'TQue' && t.kind === 'ascend')).toBe(true);
    expect(line3.some((t) => t.text === 'QuePosition' && t.kind === 'ascend')).toBe(true);
    expect(line3.some((t) => t.text === 'VECIN' && t.kind === 'ascend')).toBe(true);

    const line7 = tokenizeCodeLine(sampleLines[7]!, 'cpp');
    expect(line7.some((t) => t.text === 'DataCopyPad' && t.kind === 'ascend')).toBe(true);
    expect(line7.some((t) => t.text === 'GetBlockIdx' && t.kind === 'ascend')).toBe(true);
    expect(line7.some((t) => t.text === '256' && t.kind === 'number')).toBe(true);

    const line11 = tokenizeCodeLine(sampleLines[11]!, 'cpp');
    expect(line11.some((t) => t.text === 'return' && t.kind === 'keyword')).toBe(true);
    expect(line11.some((t) => t.kind === 'comment' && t.text.includes('GetBlockNum()'))).toBe(true);
  });

  it('tokenizes python, json, cmake, markdown, and shell while preserving text', () => {
    const cases: Array<{ lang: Parameters<typeof tokenizeCodeLine>[1]; line: string; expectedKind: string }> = [
      { lang: 'python', line: 'def verify(x: float16) -> None: # check', expectedKind: 'keyword' },
      { lang: 'json', line: '  "operatorName": "RmsNorm", "maxEvals": 24', expectedKind: 'key' },
      { lang: 'cmake', line: 'target_link_libraries(op_kern PRIVATE ${ASCEND_LIBS}) # link', expectedKind: 'keyword' },
      { lang: 'markdown', line: '## Optimization Notes', expectedKind: 'key' },
      { lang: 'shell', line: 'export ASCEND_OPP_PATH=${HOME}/opp # env', expectedKind: 'ascend' },
    ];

    for (const c of cases) {
      const tokens = tokenizeCodeLine(c.line, c.lang);
      expect(tokens.map((t) => t.text).join('')).toBe(c.line);
      expect(tokens.some((t) => t.kind === c.expectedKind)).toBe(true);
    }
  });

  it('computes precise word-level inline diff highlights', () => {
    const oldLine = '  DataCopy(dstLocal, srcGm, 128);';
    const newLine = '  DataCopyPad(dstLocal, srcGm, copyExtParams);';

    const { oldSpans, newSpans } = computeInlineHighlights(oldLine, newLine);
    expect(oldSpans.map((s) => s.text).join('')).toBe(oldLine);
    expect(newSpans.map((s) => s.text).join('')).toBe(newLine);

    expect(oldSpans.some((s) => s.changed && s.text.includes('DataCopy'))).toBe(true);
    expect(newSpans.some((s) => s.changed && s.text.includes('DataCopyPad'))).toBe(true);
    expect(oldSpans.some((s) => !s.changed && s.text.includes('dstLocal, srcGm'))).toBe(true);
    expect(oldSpans.some((s) => s.changed && s.text === '128')).toBe(true);
    expect(newSpans.some((s) => s.changed && s.text === 'copyExtParams')).toBe(true);
  });

  it('parses multi-hunk unified patches, generates split rows, inline highlights, and expandable context gaps', () => {
    const originalLines = [
      '#include "kernel_operator.h"',
      'using namespace AscendC;',
      'constexpr uint32_t TILE_LEN = 128;',
      'constexpr uint32_t BUFFER_NUM = 1;',
      '// setup',
      '// line 6',
      '// line 7',
      '// line 8',
      '// line 9',
      'void CopyIn() {',
      '  DataCopy(xLocal, xGm, TILE_LEN);',
      '}',
      '// trailing 13',
      '// trailing 14',
    ];
    const modifiedLines = [
      '#include "kernel_operator.h"',
      'using namespace AscendC;',
      'constexpr uint32_t TILE_LEN = 256;',
      'constexpr uint32_t BUFFER_NUM = 2;',
      '// setup',
      '// line 6',
      '// line 7',
      '// line 8',
      '// line 9',
      'void CopyIn() {',
      '  DataCopyPad(xLocal, xGm, TILE_LEN);',
      '}',
      '// trailing 13',
      '// trailing 14',
    ];

    const patch = [
      'diff --git a/kernel.cpp b/kernel.cpp',
      'index 1111111..2222222 100644',
      '--- a/kernel.cpp',
      '+++ b/kernel.cpp',
      '@@ -2,4 +2,4 @@ using namespace AscendC;',
      ' using namespace AscendC;',
      '-constexpr uint32_t TILE_LEN = 128;',
      '-constexpr uint32_t BUFFER_NUM = 1;',
      '+constexpr uint32_t TILE_LEN = 256;',
      '+constexpr uint32_t BUFFER_NUM = 2;',
      ' // setup',
      '@@ -10,3 +10,3 @@ void CopyIn() {',
      ' void CopyIn() {',
      '-  DataCopy(xLocal, xGm, TILE_LEN);',
      '+  DataCopyPad(xLocal, xGm, TILE_LEN);',
      ' }',
    ].join('\n');

    const parsed = parseUnifiedPatch(patch);
    expect(parsed.hunks).toHaveLength(2);
    expect(parsed.hunkIndices).toHaveLength(2);
    expect(parsed.insertions).toBe(3);
    expect(parsed.deletions).toBe(3);

    const pairedDel = parsed.rows.find((r) => r.kind === 'del' && r.content.includes('128'));
    const pairedAdd = parsed.rows.find((r) => r.kind === 'add' && r.content.includes('256'));
    expect(pairedDel?.oldLineNo).toBe(3);
    expect(pairedAdd?.newLineNo).toBe(3);
    expect(pairedDel?.inlineSpans?.some((s) => s.changed && s.text === '128')).toBe(true);
    expect(pairedAdd?.inlineSpans?.some((s) => s.changed && s.text === '256')).toBe(true);

    const origText = originalLines.join('\n');
    const modText = modifiedLines.join('\n');

    const splitCollapsed = buildSplitDiffRows(parsed, {
      originalContent: origText,
      modifiedContent: modText,
      collapseGaps: true,
    });
    expect(splitCollapsed.hunkIndices).toHaveLength(2);
    const collapsedRows = splitCollapsed.rows.filter((r) => r.kind === 'collapsed');
    // Top gap (line 1), middle gap (lines 6..9), bottom gap (lines 13..14)
    expect(collapsedRows.length).toBe(3);
    expect(collapsedRows[1]!.collapsedCount).toBe(4);

    // Expanding middle gap replaces collapsed marker with 4 context pairs
    const splitExpanded = buildSplitDiffRows(parsed, {
      originalContent: origText,
      modifiedContent: modText,
      collapseGaps: true,
      expandedGapIds: new Set([collapsedRows[1]!.gapId!]),
    });
    expect(splitExpanded.rows.filter((r) => r.kind === 'collapsed').length).toBe(2);
    expect(
      splitExpanded.rows.some(
        (r) => r.kind === 'pair' && r.left?.content === '// line 7' && r.left.lineNo === 7,
      ),
    ).toBe(true);

    // Unified display rows also support collapsible gaps
    const unifiedDisplay = buildUnifiedDisplayRows(parsed, {
      originalContent: origText,
      modifiedContent: modText,
      collapseGaps: true,
    });
    expect(unifiedDisplay.hunkIndices).toHaveLength(2);
    expect(unifiedDisplay.items.some((item) => item.kind === 'collapsed')).toBe(true);
  });
});
