import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Edit3,
  Eye,
  FileCode,
  GitCompare,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Save,
  Search,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildSplitDiffRows,
  buildUnifiedDisplayRows,
  parseUnifiedPatch,
  tokenizeCodeLine,
  tokenizeCodeLines,
  type CodeLanguage,
  type CodeToken,
  type InlineDiffSpan,
  type SplitDiffCell,
} from '../lib/code-engine';

export type CodeTabViewMode = 'source' | 'unified' | 'split';

export interface CodeWorkbenchDiffData {
  path: string;
  patch: string;
  originalContent: string;
  modifiedContent: string;
  isBinary: boolean;
  truncated: boolean;
}

export interface DiffContextSpec {
  mode: 'refs' | 'worktree';
  branchId?: string;
  baseRef: string;
  targetRef?: string;
  filePath: string;
}

export interface CodeWorkbenchTab {
  id: string;
  title: string;
  relPath?: string;
  language: CodeLanguage;
  viewMode: CodeTabViewMode;
  userOverrodeViewMode?: boolean;
  loading: boolean;
  error?: string;
  content?: string;
  draftContent?: string;
  isEditing?: boolean;
  saving?: boolean;
  readOnly: boolean;
  readOnlyLabel?: string;
  totalBytes?: number;
  lineCount?: number;
  truncated?: boolean;
  isBinary?: boolean;
  diffContext?: DiffContextSpec;
  diffData?: CodeWorkbenchDiffData;
}

export interface InlineReviewComment {
  id: string;
  tabId: string;
  filePath: string;
  line: number;
  side?: 'old' | 'new';
  codeLine: string;
  comment: string;
  createdAt: string;
}

export interface CodeWorkbenchOverlayProps {
  tabs: CodeWorkbenchTab[];
  activeTabId?: string;
  comments: InlineReviewComment[];
  sendingReviews: boolean;
  isMaximized: boolean;
  onToggleMaximize: () => void;
  onCloseOverlay: () => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onChangeViewMode: (tabId: string, mode: CodeTabViewMode) => void;
  onToggleEdit: (tabId: string, editing: boolean) => void;
  onChangeDraft: (tabId: string, content: string) => void;
  onSaveFile: (tabId: string) => Promise<void>;
  onAddComment: (comment: Omit<InlineReviewComment, 'id' | 'createdAt'>) => void;
  onDeleteComment: (commentId: string) => void;
  onClearComments: () => void;
  onSendBatchComments: () => Promise<void>;
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Render syntax tokens combined with optional word-level inline diff highlights
 * and optional in-page search term highlights.
 */
function renderSyntaxAndDiffLine(
  text: string,
  tokens: readonly CodeToken[],
  inlineSpans?: readonly InlineDiffSpan[],
  diffKind?: 'add' | 'del',
  searchNeedle?: string,
): React.ReactNode {
  if (!text) return ' ';

  // Fast path when no inlineSpans
  if (!inlineSpans || inlineSpans.length === 0) {
    return tokens.map((tok, idx) => (
      <span key={idx} className={`tok-${tok.kind}`}>
        {highlightSearchInText(tok.text, searchNeedle)}
      </span>
    ));
  }

  // Intersect token segments with inlineSpans boundaries so both syntax color and word diff render cleanly
  const segments: Array<{ text: string; kind: CodeToken['kind']; changed: boolean }> = [];
  let tokIdx = 0;
  let tokOffset = 0;
  let spanIdx = 0;
  let spanOffset = 0;

  while (tokIdx < tokens.length && spanIdx < inlineSpans.length) {
    const tok = tokens[tokIdx]!;
    const span = inlineSpans[spanIdx]!;
    const tokRem = tok.text.length - tokOffset;
    const spanRem = span.text.length - spanOffset;
    const take = Math.min(tokRem, spanRem);

    if (take > 0) {
      segments.push({
        text: tok.text.slice(tokOffset, tokOffset + take),
        kind: tok.kind,
        changed: span.changed,
      });
    }

    tokOffset += take;
    spanOffset += take;
    if (tokOffset >= tok.text.length) {
      tokIdx += 1;
      tokOffset = 0;
    }
    if (spanOffset >= span.text.length) {
      spanIdx += 1;
      spanOffset = 0;
    }
  }

  return segments.map((seg, idx) => {
    const cls = [
      `tok-${seg.kind}`,
      seg.changed ? (diffKind === 'del' ? 'diff-word-del' : 'diff-word-add') : '',
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <span key={idx} className={cls}>
        {highlightSearchInText(seg.text, searchNeedle)}
      </span>
    );
  });
}

function highlightSearchInText(text: string, needle?: string): React.ReactNode {
  if (!needle) return text;
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  if (!lowerNeedle || !lowerText.includes(lowerNeedle)) return text;

  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let matchIdx = lowerText.indexOf(lowerNeedle, cursor);
  let key = 0;
  while (matchIdx !== -1) {
    if (matchIdx > cursor) {
      parts.push(text.slice(cursor, matchIdx));
    }
    parts.push(
      <mark key={key++} className="cw-search-mark">
        {text.slice(matchIdx, matchIdx + needle.length)}
      </mark>,
    );
    cursor = matchIdx + needle.length;
    matchIdx = lowerText.indexOf(lowerNeedle, cursor);
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return <>{parts}</>;
}

interface ActiveCommentDraft {
  line: number;
  side?: 'old' | 'new';
  codeLine: string;
}

export function CodeWorkbenchOverlay({
  tabs,
  activeTabId,
  comments,
  sendingReviews,
  isMaximized,
  onToggleMaximize,
  onCloseOverlay,
  onSelectTab,
  onCloseTab,
  onChangeViewMode,
  onToggleEdit,
  onChangeDraft,
  onSaveFile,
  onAddComment,
  onDeleteComment,
  onClearComments,
  onSendBatchComments,
}: CodeWorkbenchOverlayProps) {
  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId],
  );

  const [expandedGapsByTab, setExpandedGapsByTab] = useState<Record<string, string[]>>({});
  const [activeHunkCursor, setActiveHunkCursor] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatchCursor, setFindMatchCursor] = useState(0);

  const [commentDraftTarget, setCommentDraftTarget] = useState<ActiveCommentDraft | null>(null);
  const [commentDraftText, setCommentDraftText] = useState('');

  const rootRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const hunkRowRefs = useRef<Record<number, HTMLElement | null>>({});
  const searchRowRefs = useRef<Record<number, HTMLElement | null>>({});

  const expandedGapSet = useMemo(
    () => new Set(activeTab ? expandedGapsByTab[activeTab.id] ?? [] : []),
    [activeTab, expandedGapsByTab],
  );

  const hasDiff = Boolean(activeTab?.diffData);
  const effectiveViewMode: CodeTabViewMode =
    activeTab && (activeTab.viewMode === 'unified' || activeTab.viewMode === 'split') && hasDiff
      ? activeTab.viewMode
      : 'source';

  const sourceText = useMemo(() => {
    if (!activeTab) return '';
    if (activeTab.draftContent !== undefined) return activeTab.draftContent;
    if (activeTab.content !== undefined) return activeTab.content;
    if (activeTab.diffData) return activeTab.diffData.modifiedContent || activeTab.diffData.originalContent;
    return '';
  }, [activeTab]);

  const sourceLines = useMemo(() => {
    if (!sourceText) return [];
    return sourceText.split(/\r?\n/);
  }, [sourceText]);

  const sourceTokensByLine = useMemo(() => {
    if (!activeTab || effectiveViewMode !== 'source' || activeTab.isEditing) return [];
    return tokenizeCodeLines(sourceLines, activeTab.language);
  }, [activeTab, effectiveViewMode, sourceLines]);

  const parsedPatch = useMemo(() => {
    if (!activeTab?.diffData?.patch) return null;
    return parseUnifiedPatch(activeTab.diffData.patch);
  }, [activeTab?.diffData?.patch]);

  const unifiedDisplay = useMemo(() => {
    if (!parsedPatch) return null;
    return buildUnifiedDisplayRows(parsedPatch, {
      originalContent: activeTab?.diffData?.originalContent,
      modifiedContent: activeTab?.diffData?.modifiedContent,
      collapseGaps: true,
      expandedGapIds: expandedGapSet,
    });
  }, [parsedPatch, activeTab?.diffData?.originalContent, activeTab?.diffData?.modifiedContent, expandedGapSet]);

  const splitDisplay = useMemo(() => {
    if (!parsedPatch) return null;
    return buildSplitDiffRows(parsedPatch, {
      originalContent: activeTab?.diffData?.originalContent,
      modifiedContent: activeTab?.diffData?.modifiedContent,
      collapseGaps: true,
      expandedGapIds: expandedGapSet,
    });
  }, [parsedPatch, activeTab?.diffData?.originalContent, activeTab?.diffData?.modifiedContent, expandedGapSet]);

  const activeHunkIndices = useMemo(() => {
    if (effectiveViewMode === 'unified' && unifiedDisplay) {
      return unifiedDisplay.hunkIndices;
    }
    if (effectiveViewMode === 'split' && splitDisplay) {
      return splitDisplay.hunkIndices;
    }
    return [];
  }, [effectiveViewMode, unifiedDisplay, splitDisplay]);

  // Reset per-tab cursors and auto-scroll to first hunk in diff modes
  useEffect(() => {
    setCommentDraftTarget(null);
    setCommentDraftText('');
    setActiveHunkCursor(0);
    setFindMatchCursor(0);
    hunkRowRefs.current = {};
    searchRowRefs.current = {};
  }, [activeTab?.id, effectiveViewMode]);

  useEffect(() => {
    if (
      (effectiveViewMode === 'unified' || effectiveViewMode === 'split') &&
      activeHunkIndices.length > 0 &&
      !activeTab?.loading
    ) {
      const timer = setTimeout(() => {
        const firstIdx = activeHunkIndices[0]!;
        const el = hunkRowRefs.current[firstIdx];
        if (el) {
          el.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
      }, 60);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [activeTab?.id, activeTab?.loading, effectiveViewMode, activeHunkIndices]);

  // Compute search matching line keys (row index)
  const searchNeedle = findOpen ? findQuery.trim() : '';
  const searchMatchingIndices = useMemo(() => {
    if (!searchNeedle) return [];
    const lower = searchNeedle.toLowerCase();
    const hits: number[] = [];
    if (effectiveViewMode === 'source') {
      sourceLines.forEach((line, idx) => {
        if (line.toLowerCase().includes(lower)) hits.push(idx);
      });
    } else if (effectiveViewMode === 'unified' && unifiedDisplay) {
      unifiedDisplay.items.forEach((item, idx) => {
        if (item.kind === 'diff' && item.row.content.toLowerCase().includes(lower)) {
          hits.push(idx);
        }
      });
    } else if (effectiveViewMode === 'split' && splitDisplay) {
      splitDisplay.rows.forEach((row, idx) => {
        if (
          row.kind === 'pair' &&
          ((row.left?.content ?? '').toLowerCase().includes(lower) ||
            (row.right?.content ?? '').toLowerCase().includes(lower))
        ) {
          hits.push(idx);
        }
      });
    }
    return hits;
  }, [effectiveViewMode, searchNeedle, sourceLines, unifiedDisplay, splitDisplay]);

  // Keyboard shortcuts (Ctrl+F, Ctrl+S, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setFindOpen(true);
        setTimeout(() => findInputRef.current?.focus(), 0);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (activeTab && !activeTab.readOnly && activeTab.relPath && activeTab.isEditing) {
          e.preventDefault();
          void onSaveFile(activeTab.id);
        }
        return;
      }
      if (e.key === 'Escape') {
        if (commentDraftTarget) {
          e.preventDefault();
          setCommentDraftTarget(null);
          setCommentDraftText('');
        } else if (findOpen) {
          e.preventDefault();
          setFindOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, commentDraftTarget, findOpen, onSaveFile]);

  const handleJumpHunk = (delta: number) => {
    if (activeHunkIndices.length === 0) return;
    const nextCursor =
      (activeHunkCursor + delta + activeHunkIndices.length) % activeHunkIndices.length;
    setActiveHunkCursor(nextCursor);
    const targetRowIndex = activeHunkIndices[nextCursor]!;
    const el = hunkRowRefs.current[targetRowIndex];
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };

  const handleJumpSearch = (delta: number) => {
    if (searchMatchingIndices.length === 0) return;
    const nextCursor =
      (findMatchCursor + delta + searchMatchingIndices.length) % searchMatchingIndices.length;
    setFindMatchCursor(nextCursor);
    const targetRowIdx = searchMatchingIndices[nextCursor]!;
    const el = searchRowRefs.current[targetRowIdx];
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };

  const handleExpandGap = (tabId: string, gapId: string) => {
    setExpandedGapsByTab((prev) => {
      const curr = prev[tabId] ?? [];
      if (curr.includes(gapId)) return prev;
      return { ...prev, [tabId]: [...curr, gapId] };
    });
  };

  const activeFilePathLabel =
    activeTab?.relPath ?? activeTab?.diffContext?.filePath ?? activeTab?.title ?? '';

  const commentsForActiveFile = useMemo(() => {
    if (!activeTab) return new Map<string, InlineReviewComment[]>();
    const map = new Map<string, InlineReviewComment[]>();
    for (const c of comments) {
      if (c.filePath !== activeFilePathLabel && c.tabId !== activeTab.id) continue;
      const key = `${c.side ?? 'any'}:${c.line}`;
      const list = map.get(key) ?? [];
      list.push(c);
      map.set(key, list);
    }
    return map;
  }, [activeFilePathLabel, activeTab, comments]);

  const submitCommentDraft = () => {
    if (!activeTab || !commentDraftTarget || !commentDraftText.trim()) return;
    onAddComment({
      tabId: activeTab.id,
      filePath: activeFilePathLabel,
      line: commentDraftTarget.line,
      side: commentDraftTarget.side,
      codeLine: commentDraftTarget.codeLine,
      comment: commentDraftText.trim(),
    });
    setCommentDraftTarget(null);
    setCommentDraftText('');
  };

  const renderCommentThreadNodes = (
    items: InlineReviewComment[],
    activeDraft: ActiveCommentDraft | null,
  ) => (
    <div className="cw-inline-review-wrap">
      {items.map((c) => (
        <div key={c.id} className="cw-review-card">
          <div className="cw-review-card-head">
            <span className="mono cw-review-loc">
              L{c.line}
              {c.side ? ` (${c.side === 'old' ? '原文件' : '新文件'})` : ''}
            </span>
            <button
              type="button"
              className="ghost-btn"
              title="删除批注"
              onClick={() => onDeleteComment(c.id)}
            >
              <Trash2 size={11} />
            </button>
          </div>
          <div className="cw-review-card-body">{c.comment}</div>
        </div>
      ))}

      {activeDraft && (
        <div className="cw-review-composer">
          <div className="cw-review-composer-head">
            <span className="mono">
              批注 {activeFilePathLabel}:{activeDraft.line}
              {activeDraft.side ? ` (${activeDraft.side === 'old' ? '旧' : '新'})` : ''}
            </span>
          </div>
          <textarea
            autoFocus
            rows={2}
            className="textarea"
            value={commentDraftText}
            onChange={(e) => setCommentDraftText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                submitCommentDraft();
              }
            }}
            placeholder="输入审查意见（例如：请检查此处 32B 对齐或 PipeBarrier 同步）..."
          />
          <div className="cw-review-composer-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setCommentDraftTarget(null);
                setCommentDraftText('');
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!commentDraftText.trim()}
              onClick={submitCommentDraft}
            >
              添加批注
            </button>
          </div>
        </div>
      )}
    </div>
  );

  const renderSplitRowComments = (left?: SplitDiffCell, right?: SplitDiffCell) => {
    const matchedComments: InlineReviewComment[] = [];
    const seenIds = new Set<string>();
    const collect = (line: number | undefined, side: 'old' | 'new') => {
      if (line === undefined) return;
      for (const c of commentsForActiveFile.get(`${side}:${line}`) ?? []) {
        if (!seenIds.has(c.id)) {
          seenIds.add(c.id);
          matchedComments.push(c);
        }
      }
      if (side === 'new') {
        for (const c of commentsForActiveFile.get(`any:${line}`) ?? []) {
          if (!seenIds.has(c.id)) {
            seenIds.add(c.id);
            matchedComments.push(c);
          }
        }
      }
    };
    if (left && left.kind !== 'empty') collect(left.lineNo, 'old');
    if (right && right.kind !== 'empty') collect(right.lineNo, 'new');

    const isComposingLeft =
      left &&
      left.kind !== 'empty' &&
      left.lineNo !== undefined &&
      commentDraftTarget?.line === left.lineNo &&
      commentDraftTarget?.side === 'old';
    const isComposingRight =
      right &&
      right.kind !== 'empty' &&
      right.lineNo !== undefined &&
      commentDraftTarget?.line === right.lineNo &&
      commentDraftTarget?.side === 'new';

    if (matchedComments.length === 0 && !isComposingLeft && !isComposingRight) {
      return null;
    }

    const activeDraft = isComposingLeft || isComposingRight ? commentDraftTarget : null;
    return (
      <tr className="cw-inline-review-tr">
        <td colSpan={4} className="cw-inline-review-td">
          {renderCommentThreadNodes(matchedComments, activeDraft)}
        </td>
      </tr>
    );
  };

  const renderInlineCommentBox = (
    line: number,
    side: 'old' | 'new' | undefined,
    colSpan?: number,
  ) => {
    const specificKey = `${side ?? 'any'}:${line}`;
    const anyKey = `any:${line}`;
    const existing = [
      ...(commentsForActiveFile.get(specificKey) ?? []),
      ...(side ? commentsForActiveFile.get(anyKey) ?? [] : []),
    ];
    const isComposingHere =
      commentDraftTarget?.line === line && commentDraftTarget?.side === side;

    if (existing.length === 0 && !isComposingHere) {
      return null;
    }

    const inner = renderCommentThreadNodes(existing, isComposingHere ? commentDraftTarget : null);

    if (colSpan !== undefined) {
      return (
        <tr className="cw-inline-review-tr">
          <td colSpan={colSpan} className="cw-inline-review-td">
            {inner}
          </td>
        </tr>
      );
    }
    return inner;
  };

  if (!activeTab) {
    return null;
  }

  const isDirty =
    activeTab.draftContent !== undefined &&
    activeTab.content !== undefined &&
    activeTab.draftContent !== activeTab.content;

  const canEdit =
    !activeTab.readOnly &&
    Boolean(activeTab.relPath) &&
    !activeTab.isBinary &&
    !activeTab.truncated &&
    !activeTab.loading;

  const matchingSet = new Set(searchMatchingIndices);
  const activeSearchRowIdx =
    searchMatchingIndices.length > 0 ? searchMatchingIndices[findMatchCursor] : undefined;

  return (
    <div className="cw-overlay" ref={rootRef}>
      {/* Top Multi-Tab Strip + Maximize / Close Controls */}
      <div className="cw-tabs-header">
        <div className="cw-tab-strip" role="tablist" aria-label="已打开文件标签">
          {tabs.map((tab) => {
            const active = tab.id === activeTab.id;
            const tabDirty =
              tab.draftContent !== undefined &&
              tab.content !== undefined &&
              tab.draftContent !== tab.content;
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={active}
                tabIndex={0}
                className={`cw-tab ${active ? 'active' : ''}`}
                onClick={() => onSelectTab(tab.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectTab(tab.id);
                  }
                }}
                title={tab.relPath ?? tab.diffContext?.filePath ?? tab.title}
              >
                {tab.diffContext ? (
                  <GitCompare size={12} className="cw-tab-icon diff" />
                ) : (
                  <FileCode size={12} className="cw-tab-icon" />
                )}
                <span className="cw-tab-title mono">{tab.title}</span>
                {tabDirty && <span className="cw-dirty-dot" title="未保存修改" />}
                <button
                  type="button"
                  className="cw-tab-close"
                  aria-label={`关闭 ${tab.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>

        <div className="cw-header-actions">
          <button
            type="button"
            className={`cw-header-btn icon-only ${isMaximized ? 'active' : ''}`}
            onClick={onToggleMaximize}
            title={isMaximized ? '还原分屏（与对话同屏并排）' : '最大化代码区（宽屏查看 Split Diff）'}
            aria-label={isMaximized ? '还原分屏' : '最大化代码区'}
          >
            {isMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>

          <button
            type="button"
            className="cw-header-btn icon-only"
            onClick={onCloseOverlay}
            title="关闭代码区（保留已打开标签页供随时呼出）"
            aria-label="关闭代码区"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* File Toolbar */}
      <div className="cw-toolbar">
        <div className="cw-toolbar-left">
          <span className="cw-breadcrumb mono" title={activeFilePathLabel}>
            {activeFilePathLabel}
          </span>

          {activeTab.readOnly ? (
            <span className="badge tone-slate" title="只读路径">
              <Lock size={10} />
              <span>{activeTab.readOnlyLabel ?? '只读'}</span>
            </span>
          ) : (
            <span className="badge tone-emerald">可编辑</span>
          )}

          {activeTab.lineCount !== undefined && (
            <span className="cw-meta-info mono">
              {activeTab.lineCount} 行
              {activeTab.totalBytes !== undefined ? ` · ${formatBytes(activeTab.totalBytes)}` : ''}
            </span>
          )}

          {activeTab.truncated && (
            <span className="badge tone-amber">文件过大，已截断前 512KB</span>
          )}
        </div>

        <div className="cw-toolbar-right">
          {/* Source / Unified / Split segmented switch */}
          <div className="cw-mode-seg" role="group" aria-label="代码视图模式">
            <button
              type="button"
              className={`cw-mode-btn ${effectiveViewMode === 'source' ? 'active' : ''}`}
              onClick={() => onChangeViewMode(activeTab.id, 'source')}
            >
              源码
            </button>
            <button
              type="button"
              disabled={!hasDiff}
              className={`cw-mode-btn ${effectiveViewMode === 'unified' ? 'active' : ''}`}
              onClick={() => onChangeViewMode(activeTab.id, 'unified')}
              title={hasDiff ? 'Unified Diff' : '当前文件无 Diff 上下文'}
            >
              Unified
            </button>
            <button
              type="button"
              disabled={!hasDiff}
              className={`cw-mode-btn ${effectiveViewMode === 'split' ? 'active' : ''}`}
              onClick={() => onChangeViewMode(activeTab.id, 'split')}
              title={hasDiff ? 'Split 分栏 Diff' : '当前文件无 Diff 上下文'}
            >
              Split 分栏
            </button>
          </div>

          {(effectiveViewMode === 'unified' || effectiveViewMode === 'split') &&
            activeHunkIndices.length > 0 && (
              <div className="cw-hunk-nav">
                <button
                  type="button"
                  className="ghost-btn"
                  title="上一处变更 Hunk"
                  onClick={() => handleJumpHunk(-1)}
                >
                  <ArrowUp size={12} />
                </button>
                <span className="mono cw-hunk-counter">
                  {activeHunkCursor + 1}/{activeHunkIndices.length}
                </span>
                <button
                  type="button"
                  className="ghost-btn"
                  title="下一处变更 Hunk"
                  onClick={() => handleJumpHunk(1)}
                >
                  <ArrowDown size={12} />
                </button>
              </div>
            )}

          <button
            type="button"
            className={`ghost-btn ${findOpen ? 'active' : ''}`}
            title="页内搜索 (Ctrl+F)"
            onClick={() => {
              setFindOpen((prev) => {
                const next = !prev;
                if (next) setTimeout(() => findInputRef.current?.focus(), 0);
                return next;
              });
            }}
          >
            <Search size={12} />
          </button>

          {canEdit && effectiveViewMode === 'source' && (
            <>
              <button
                type="button"
                className={`btn btn-sm ${activeTab.isEditing ? 'active' : ''}`}
                onClick={() => onToggleEdit(activeTab.id, !activeTab.isEditing)}
              >
                {activeTab.isEditing ? (
                  <>
                    <Eye size={12} />
                    预览
                  </>
                ) : (
                  <>
                    <Edit3 size={12} />
                    编辑
                  </>
                )}
              </button>

              {(activeTab.isEditing || isDirty) && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!isDirty || activeTab.saving}
                  onClick={() => void onSaveFile(activeTab.id)}
                  title="保存修改 (Ctrl+S)"
                >
                  <Save size={12} />
                  {activeTab.saving ? '保存中...' : '保存'}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Inline Search Strip */}
      {findOpen && (
        <div className="cw-find-bar">
          <Search size={12} className="text-muted" />
          <input
            ref={findInputRef}
            className="cw-find-input"
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindMatchCursor(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleJumpSearch(e.shiftKey ? -1 : 1);
              }
            }}
            placeholder="页内查找代码关键词..."
            aria-label="页内查找代码关键词"
          />
          <span className="mono cw-find-count">
            {searchNeedle
              ? searchMatchingIndices.length > 0
                ? `${findMatchCursor + 1} / ${searchMatchingIndices.length}`
                : '0 结果'
              : ''}
          </span>
          <button
            type="button"
            className="ghost-btn"
            disabled={searchMatchingIndices.length === 0}
            onClick={() => handleJumpSearch(-1)}
            title="上一个匹配"
          >
            <ArrowUp size={12} />
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={searchMatchingIndices.length === 0}
            onClick={() => handleJumpSearch(1)}
            title="下一个匹配"
          >
            <ArrowDown size={12} />
          </button>
          <button
            type="button"
            className="ghost-btn"
            onClick={() => setFindOpen(false)}
            aria-label="关闭搜索"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Main Code / Diff Content Viewport */}
      <div className="cw-viewport" ref={scrollContainerRef}>
        {activeTab.loading ? (
          <div className="cw-center-state">正在加载文件内容...</div>
        ) : activeTab.error ? (
          <div className="cw-center-state error">{activeTab.error}</div>
        ) : activeTab.isBinary || activeTab.diffData?.isBinary ? (
          <div className="cw-center-state">
            二进制文件（{formatBytes(activeTab.totalBytes)}），不支持文本预览。
          </div>
        ) : effectiveViewMode === 'source' ? (
          activeTab.isEditing ? (
            <textarea
              className="cw-editor-textarea mono"
              value={activeTab.draftContent ?? activeTab.content ?? ''}
              onChange={(e) => onChangeDraft(activeTab.id, e.target.value)}
              spellCheck={false}
              aria-label="源码编辑器"
            />
          ) : sourceLines.length === 0 ? (
            <div className="cw-center-state">空文件</div>
          ) : (
            <div className="cw-code-table mono">
              {sourceLines.map((line, idx) => {
                const lineNo = idx + 1;
                const tokens = sourceTokensByLine[idx] ?? tokenizeCodeLine(line, activeTab.language);
                const isMatch = matchingSet.has(idx);
                const isActiveMatch = activeSearchRowIdx === idx;
                return (
                  <Fragment key={lineNo}>
                    <div
                      ref={(el) => {
                        if (isMatch) searchRowRefs.current[idx] = el;
                      }}
                      className={`cw-code-row ${isMatch ? 'search-hit' : ''} ${isActiveMatch ? 'search-active' : ''}`}
                    >
                      <div className="cw-gutter">
                        <button
                          type="button"
                          className="cw-add-comment-btn"
                          title={`在第 ${lineNo} 行添加批注`}
                          aria-label={`在第 ${lineNo} 行添加批注`}
                          onClick={() => {
                            setCommentDraftTarget({ line: lineNo, codeLine: line });
                            setCommentDraftText('');
                          }}
                        >
                          +
                        </button>
                        <span className="cw-lineno">{lineNo}</span>
                      </div>
                      <div className="cw-code-cell">
                        {renderSyntaxAndDiffLine(line, tokens, undefined, undefined, searchNeedle)}
                      </div>
                    </div>
                    {renderInlineCommentBox(lineNo, undefined)}
                  </Fragment>
                );
              })}
            </div>
          )
        ) : effectiveViewMode === 'unified' ? (
          !parsedPatch || parsedPatch.rows.length === 0 ? (
            <div className="cw-center-state">该文件在此对比区间无代码变更</div>
          ) : (
            <table className="cw-diff-table mono">
              <tbody>
                {(unifiedDisplay?.items ?? []).map((item, idx) => {
                  if (item.kind === 'collapsed') {
                    return (
                      <tr key={item.gapId} className="cw-collapsed-row">
                        <td colSpan={3} className="cw-collapsed-cell">
                          <button
                            type="button"
                            className="cw-expand-gap-btn"
                            onClick={() => handleExpandGap(activeTab.id, item.gapId)}
                          >
                            <ChevronDown size={12} />
                            <span>展开 {item.collapsedCount} 行未变更上下文</span>
                          </button>
                        </td>
                      </tr>
                    );
                  }

                  const row = item.row;
                  if (row.kind === 'hunk') {
                    return (
                      <tr
                        key={`u-hunk-${idx}`}
                        ref={(el) => {
                          hunkRowRefs.current[idx] = el;
                        }}
                        className="cw-diff-hunk-row"
                      >
                        <td className="cw-diff-lno">...</td>
                        <td className="cw-diff-lno">...</td>
                        <td className="cw-diff-hunk-cell">{row.content}</td>
                      </tr>
                    );
                  }

                  const tokens = tokenizeCodeLine(row.content, activeTab.language);
                  const diffKind =
                    row.kind === 'add' ? 'add' : row.kind === 'del' ? 'del' : undefined;
                  const targetLine = row.newLineNo ?? row.oldLineNo;
                  const targetSide: 'old' | 'new' | undefined =
                    row.kind === 'del' ? 'old' : row.kind === 'add' ? 'new' : undefined;
                  const isMatch = matchingSet.has(idx);
                  const isActiveMatch = activeSearchRowIdx === idx;

                  return (
                    <Fragment key={`u-${idx}`}>
                      <tr
                        ref={(el) => {
                          if (isMatch) searchRowRefs.current[idx] = el;
                        }}
                        className={`cw-diff-row kind-${row.kind} ${isMatch ? 'search-hit' : ''} ${isActiveMatch ? 'search-active' : ''}`}
                      >
                        <td className="cw-diff-lno">{row.oldLineNo ?? ''}</td>
                        <td className="cw-diff-lno cw-diff-lno-action">
                          {targetLine !== undefined && (
                            <button
                              type="button"
                              className="cw-add-comment-btn"
                              title={`在第 ${targetLine} 行添加批注`}
                              onClick={() => {
                                setCommentDraftTarget({
                                  line: targetLine,
                                  side: targetSide,
                                  codeLine: row.content,
                                });
                                setCommentDraftText('');
                              }}
                            >
                              +
                            </button>
                          )}
                          <span>{row.newLineNo ?? ''}</span>
                        </td>
                        <td className="cw-diff-code-cell">
                          <span className="cw-diff-prefix">
                            {row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}
                          </span>
                          {renderSyntaxAndDiffLine(
                            row.content,
                            tokens,
                            row.inlineSpans,
                            diffKind,
                            searchNeedle,
                          )}
                        </td>
                      </tr>
                      {targetLine !== undefined && renderInlineCommentBox(targetLine, targetSide, 3)}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )
        ) : !splitDisplay || splitDisplay.rows.length === 0 ? (
          <div className="cw-center-state">该文件在此对比区间无代码变更</div>
        ) : (
          <table className="cw-split-table mono">
            <tbody>
              {splitDisplay.rows.map((row, idx) => {
                if (row.kind === 'collapsed') {
                  return (
                    <tr key={row.gapId ?? `s-gap-${idx}`} className="cw-collapsed-row">
                      <td colSpan={4} className="cw-collapsed-cell">
                        <button
                          type="button"
                          className="cw-expand-gap-btn"
                          onClick={() => row.gapId && handleExpandGap(activeTab.id, row.gapId)}
                        >
                          <ChevronDown size={12} />
                          <span>展开 {row.collapsedCount} 行未变更上下文</span>
                        </button>
                      </td>
                    </tr>
                  );
                }

                if (row.kind === 'hunk') {
                  return (
                    <tr
                      key={`s-hunk-${idx}`}
                      ref={(el) => {
                        hunkRowRefs.current[idx] = el;
                      }}
                      className="cw-diff-hunk-row"
                    >
                      <td colSpan={4} className="cw-diff-hunk-cell">
                        {row.hunkHeader}
                      </td>
                    </tr>
                  );
                }

                const left = row.left;
                const right = row.right;
                const isMatch = matchingSet.has(idx);
                const isActiveMatch = activeSearchRowIdx === idx;

                return (
                  <Fragment key={`s-${idx}`}>
                    <tr
                      ref={(el) => {
                        if (isMatch) searchRowRefs.current[idx] = el;
                      }}
                      className={`cw-split-row ${isMatch ? 'search-hit' : ''} ${isActiveMatch ? 'search-active' : ''}`}
                    >
                      {renderSplitCell(left, 'old', activeTab.language, searchNeedle, (line, side, codeLine) => {
                        setCommentDraftTarget({ line, side, codeLine });
                        setCommentDraftText('');
                      })}
                      {renderSplitCell(right, 'new', activeTab.language, searchNeedle, (line, side, codeLine) => {
                        setCommentDraftTarget({ line, side, codeLine });
                        setCommentDraftText('');
                      })}
                    </tr>
                    {renderSplitRowComments(left, right)}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Orca-style Bottom Batch Review Comments Bar */}
      {comments.length > 0 && (
        <div className="cw-review-bar">
          <div className="cw-review-bar-info">
            <MessageSquarePlus size={14} />
            <span>
              已标注 <strong>{comments.length}</strong> 条行级批注
            </span>
            <span className="text-muted">
              ({new Set(comments.map((c) => c.filePath)).size} 个文件)
            </span>
          </div>

          <div className="cw-review-bar-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={sendingReviews}
              onClick={onClearComments}
            >
              清空
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={sendingReviews}
              onClick={() => void onSendBatchComments()}
            >
              <Send size={12} />
              {sendingReviews ? '发送中...' : '批量发给执行 Agent'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function renderSplitCell(
  cell: SplitDiffCell | undefined,
  side: 'old' | 'new',
  language: CodeLanguage,
  searchNeedle: string,
  onTriggerComment: (line: number, side: 'old' | 'new', codeLine: string) => void,
) {
  if (!cell || cell.kind === 'empty') {
    return (
      <>
        <td className="cw-split-lno empty" />
        <td className="cw-split-code empty" />
      </>
    );
  }
  const tokens = tokenizeCodeLine(cell.content, language);
  const diffKind = cell.kind === 'add' ? 'add' : cell.kind === 'del' ? 'del' : undefined;
  return (
    <>
      <td className={`cw-split-lno kind-${cell.kind}`}>
        {cell.lineNo !== undefined && (
          <button
            type="button"
            className="cw-add-comment-btn"
            title={`在第 ${cell.lineNo} 行添加批注`}
            onClick={() => onTriggerComment(cell.lineNo!, side, cell.content)}
          >
            +
          </button>
        )}
        <span>{cell.lineNo ?? ''}</span>
      </td>
      <td className={`cw-split-code kind-${cell.kind}`}>
        {renderSyntaxAndDiffLine(cell.content, tokens, cell.inlineSpans, diffKind, searchNeedle)}
      </td>
    </>
  );
}
