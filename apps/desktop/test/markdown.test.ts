import { describe, expect, it } from 'vitest';
import {
  parseMarkdownBlocks,
  parseMarkdownInlines,
  stripMarkdownToPlainPreview,
} from '../src/renderer/lib/markdown.js';

describe('@multiops/desktop markdown block parser', () => {
  it('parses headings, soft-wrapped paragraphs and blank-line separated paragraphs', () => {
    const blocks = parseMarkdownBlocks(
      '# 一级标题\n\n## 二级标题\n### 三级标题\n#### 四级标题\n\n第一行\n第二行\n\n第二段内容',
    );
    expect(blocks).toEqual([
      { type: 'heading', level: 1, text: '一级标题' },
      { type: 'heading', level: 2, text: '二级标题' },
      { type: 'heading', level: 3, text: '三级标题' },
      { type: 'heading', level: 4, text: '四级标题' },
      { type: 'paragraph', text: '第一行\n第二行' },
      { type: 'paragraph', text: '第二段内容' },
    ]);
  });

  it('parses fenced code blocks with language and keeps markdown characters verbatim', () => {
    const blocks = parseMarkdownBlocks(
      '```ts\nconst text = "**not bold** @user";\n\nconsole.log(text);\n```\n\n```\nplain code\n```',
    );
    expect(blocks).toEqual([
      {
        type: 'code_block',
        lang: 'ts',
        code: 'const text = "**not bold** @user";\n\nconsole.log(text);',
      },
      { type: 'code_block', lang: '', code: 'plain code' },
    ]);
  });

  it('parses unordered and ordered lists with indented continuation lines', () => {
    const blocks = parseMarkdownBlocks(
      '- 第一项\n  续行内容\n- 第二项\n* 第三项\n+ 第四项\n\n1. 第一步\n2) 第二步\n   续行步骤',
    );
    expect(blocks).toEqual([
      {
        type: 'list',
        ordered: false,
        items: ['第一项 续行内容', '第二项', '第三项', '第四项'],
      },
      {
        type: 'list',
        ordered: true,
        items: ['第一步', '第二步 续行步骤'],
      },
    ]);
  });

  it('parses GFM tables with per-column alignment, header and data rows', () => {
    const blocks = parseMarkdownBlocks(
      [
        '| 指标 | 延迟 | 加速比 |',
        '| --- | :---: | ---: |',
        '| 基线 | 10.2 | 1.00x |',
        '| 优化 | **5.1** | `2.0x` |',
      ].join('\n'),
    );
    expect(blocks).toEqual([
      {
        type: 'table',
        align: ['left', 'center', 'right'],
        header: ['指标', '延迟', '加速比'],
        rows: [
          ['基线', '10.2', '1.00x'],
          ['优化', '**5.1**', '`2.0x`'],
        ],
      },
    ]);
  });

  it('parses blockquotes and horizontal rules', () => {
    const blocks = parseMarkdownBlocks('> 引用一\n> 引用二\n\n---\n\n***\n\n___');
    expect(blocks).toEqual([
      { type: 'blockquote', text: '引用一\n引用二' },
      { type: 'hr' },
      { type: 'hr' },
      { type: 'hr' },
    ]);
  });

  it('splits alpha, numeral and circled lists glued to a preceding paragraph', () => {
    const blocks = parseMarkdownBlocks(
      [
        '最小修复（任一即可）：',
        'A. 您/运维在主机执行清理',
        'B. 给 multiops daemon 增加缓存',
        '',
        '排查步骤：',
        '1) 先看日志',
        '2) 再复现',
        '',
        '补充步骤：',
        '1、第一步',
        '2、第二步',
        '',
        '结论如下：',
        '① 第一项',
        '② 第二项',
      ].join('\n'),
    );
    expect(blocks).toEqual([
      { type: 'paragraph', text: '最小修复（任一即可）：' },
      {
        type: 'list',
        ordered: true,
        listStyle: 'upper-alpha',
        items: ['您/运维在主机执行清理', '给 multiops daemon 增加缓存'],
      },
      { type: 'paragraph', text: '排查步骤：' },
      { type: 'list', ordered: true, items: ['先看日志', '再复现'] },
      { type: 'paragraph', text: '补充步骤：' },
      { type: 'list', ordered: true, items: ['第一步', '第二步'] },
      { type: 'paragraph', text: '结论如下：' },
      { type: 'list', ordered: true, items: ['第一项', '第二项'] },
    ]);
  });

  it('keeps isolated letter-prefixed sentences as paragraphs unless continuing a list or following a colon line', () => {
    expect(parseMarkdownBlocks('A. 这是一句普通英文缩写开头的句子\n继续说明')).toEqual([
      { type: 'paragraph', text: 'A. 这是一句普通英文缩写开头的句子\n继续说明' },
    ]);
    expect(parseMarkdownBlocks('如下：\nA. 唯一项')).toEqual([
      { type: 'paragraph', text: '如下：' },
      { type: 'list', ordered: true, listStyle: 'upper-alpha', items: ['唯一项'] },
    ]);
    expect(parseMarkdownBlocks('前文\nA. 第一项\nB. 第二项')).toEqual([
      { type: 'paragraph', text: '前文' },
      {
        type: 'list',
        ordered: true,
        listStyle: 'upper-alpha',
        items: ['第一项', '第二项'],
      },
    ]);
  });

  it('does not swallow block starts into paragraphs and handles empty input', () => {
    expect(parseMarkdownBlocks('')).toEqual([]);
    const blocks = parseMarkdownBlocks('段落\n## 标题\n- 列表项');
    expect(blocks).toEqual([
      { type: 'paragraph', text: '段落' },
      { type: 'heading', level: 2, text: '标题' },
      { type: 'list', ordered: false, items: ['列表项'] },
    ]);
  });
});

describe('@multiops/desktop markdown inline parser', () => {
  it('parses strong text including nested inline code, italic and mentions', () => {
    expect(parseMarkdownInlines('**交付已完成并核验**')).toEqual([
      { type: 'strong', children: [{ type: 'text', text: '交付已完成并核验' }] },
    ]);
    expect(parseMarkdownInlines('** @leader 最终报告已发 @user **')).toEqual([
      {
        type: 'strong',
        children: [
          { type: 'text', text: ' ' },
          { type: 'mention', name: 'leader' },
          { type: 'text', text: ' 最终报告已发 ' },
          { type: 'mention', name: 'user' },
          { type: 'text', text: ' ' },
        ],
      },
    ]);
    expect(parseMarkdownInlines('**加粗 `code` *斜体* @leader**')).toEqual([
      {
        type: 'strong',
        children: [
          { type: 'text', text: '加粗 ' },
          { type: 'code', text: 'code' },
          { type: 'text', text: ' ' },
          { type: 'em', children: [{ type: 'text', text: '斜体' }] },
          { type: 'text', text: ' ' },
          { type: 'mention', name: 'leader' },
        ],
      },
    ]);
    expect(parseMarkdownInlines('__下划线加粗__')).toEqual([
      { type: 'strong', children: [{ type: 'text', text: '下划线加粗' }] },
    ]);
  });

  it('parses italic but leaves math multiplication and identifier underscores alone', () => {
    expect(parseMarkdownInlines('这是 *斜体* 文本')).toEqual([
      { type: 'text', text: '这是 ' },
      { type: 'em', children: [{ type: 'text', text: '斜体' }] },
      { type: 'text', text: ' 文本' },
    ]);
    expect(parseMarkdownInlines('2 * 3 * 4')).toEqual([{ type: 'text', text: '2 * 3 * 4' }]);
    expect(parseMarkdownInlines('m1c_weight')).toEqual([{ type: 'text', text: 'm1c_weight' }]);
  });

  it('keeps inline code verbatim without parsing bold or mentions inside', () => {
    expect(parseMarkdownInlines('`**not bold** @user`')).toEqual([
      { type: 'code', text: '**not bold** @user' },
    ]);
    expect(parseMarkdownInlines('运行 `cmd --flag` 后 **通过**')).toEqual([
      { type: 'text', text: '运行 ' },
      { type: 'code', text: 'cmd --flag' },
      { type: 'text', text: ' 后 ' },
      { type: 'strong', children: [{ type: 'text', text: '通过' }] },
    ]);
  });

  it('allows only http and https links and degrades unsafe protocols to plain text', () => {
    expect(
      parseMarkdownInlines('查看 [文档](https://example.com/a) 与 [源码](http://example.com/b)'),
    ).toEqual([
      { type: 'text', text: '查看 ' },
      { type: 'link', text: '文档', url: 'https://example.com/a' },
      { type: 'text', text: ' 与 ' },
      { type: 'link', text: '源码', url: 'http://example.com/b' },
    ]);
    expect(parseMarkdownInlines('[点我](javascript:alert(1))')).toEqual([
      { type: 'text', text: '[点我](javascript:alert(1))' },
    ]);
    expect(parseMarkdownInlines('[数据](data:text/html,hi)')).toEqual([
      { type: 'text', text: '[数据](data:text/html,hi)' },
    ]);
  });

  it('parses mentions without matching email addresses', () => {
    expect(parseMarkdownInlines('联系 foo@bar.com 或 @leader')).toEqual([
      { type: 'text', text: '联系 foo@bar.com 或 ' },
      { type: 'mention', name: 'leader' },
    ]);
    expect(parseMarkdownInlines('@user 请查看')).toEqual([
      { type: 'mention', name: 'user' },
      { type: 'text', text: ' 请查看' },
    ]);
  });
});

describe('@multiops/desktop markdown plain preview', () => {
  it('strips headings, emphasis, backticks, list/quote prefixes, table pipes and extra whitespace', () => {
    const preview = stripMarkdownToPlainPreview(
      [
        '## 最终汇报',
        '',
        '**交付已完成并核验**，核心指标见 `bench.ts`：',
        '',
        '- 延迟：42.5 μs',
        '- 加速比：2.1x',
        '',
        '> 备注：| 列1 | 列2 |',
        '1. 第一步',
      ].join('\n'),
    );
    expect(preview).toBe(
      '最终汇报 交付已完成并核验，核心指标见 bench.ts： 延迟：42.5 μs 加速比：2.1x 备注： 列1 列2 第一步',
    );
    for (const token of ['**', '__', '`', '#', '|', '\n']) {
      expect(preview).not.toContain(token);
    }
  });

  it('drops table separator rows and markdown links while keeping visible label text', () => {
    const preview = stripMarkdownToPlainPreview(
      '| 方案 | 延迟 |\n| --- | ---: |\n| 基线 | 10.2 |\n\n见 [报告](https://example.com/report)',
    );
    expect(preview).toBe('方案 延迟 基线 10.2 见 报告');
  });
});
