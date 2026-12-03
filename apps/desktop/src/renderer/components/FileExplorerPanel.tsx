import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  File,
  FileCode,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
  Lock,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { copyToClipboard } from '../lib/desktop-bridge';
import type {
  TaskFsDirEntry,
  TaskFsListDirResult,
  TaskFsSearchFileEntry,
  TaskFsSearchFilesParams,
  TaskFsSearchFilesResult,
  TaskFsSearchScope,
} from '../lib/rpc-client';

export interface FileExplorerPanelProps {
  taskId?: string;
  activeFilePath?: string;
  refreshToken?: number;
  onListDir: (taskId: string, relPath: string) => Promise<TaskFsListDirResult>;
  onSearchFiles: (params: TaskFsSearchFilesParams) => Promise<TaskFsSearchFilesResult>;
  onOpenFile: (relPath: string) => void;
}

const SCOPE_CHIPS: Array<{ scope: TaskFsSearchScope; label: string }> = [
  { scope: 'all', label: '全部' },
  { scope: 'frozen', label: '规格 frozen' },
  { scope: 'stage2', label: '分支源码' },
  { scope: 'delivery', label: '交付包' },
];

const LOW_PRIORITY_ROOT_DIRS = new Set(['repo.git', 'dispatches', '.git']);

function sortRootEntries(entries: TaskFsDirEntry[], isRoot: boolean): TaskFsDirEntry[] {
  if (!isRoot) return entries;
  return [...entries].sort((a, b) => {
    const aLow = LOW_PRIORITY_ROOT_DIRS.has(a.name);
    const bLow = LOW_PRIORITY_ROOT_DIRS.has(b.name);
    if (aLow !== bLow) return aLow ? 1 : -1;
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function FileTypeIcon({ name, kind, expanded }: { name: string; kind: 'dir' | 'file'; expanded?: boolean }) {
  if (kind === 'dir') {
    return expanded ? (
      <FolderOpen size={13} className="fe-icon dir" />
    ) : (
      <Folder size={13} className="fe-icon dir" />
    );
  }
  const lower = name.toLowerCase();
  if (
    lower.endsWith('.cpp') ||
    lower.endsWith('.cc') ||
    lower.endsWith('.c') ||
    lower.endsWith('.h') ||
    lower.endsWith('.hpp') ||
    lower.endsWith('.cu') ||
    lower.endsWith('.py') ||
    lower.endsWith('.sh') ||
    lower === 'cmakelists.txt' ||
    lower.endsWith('.cmake')
  ) {
    return <FileCode size={13} className="fe-icon code" />;
  }
  if (lower.endsWith('.json') || lower.endsWith('.jsonl')) {
    return <FileJson size={13} className="fe-icon json" />;
  }
  if (lower.endsWith('.md') || lower.endsWith('.txt') || lower.endsWith('.log')) {
    return <FileText size={13} className="fe-icon doc" />;
  }
  return <File size={13} className="fe-icon" />;
}

function formatFileSize(bytes?: number): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
}

export function FileExplorerPanel({
  taskId,
  activeFilePath,
  refreshToken = 0,
  onListDir,
  onSearchFiles,
  onOpenFile,
}: FileExplorerPanelProps) {
  const [scope, setScope] = useState<TaskFsSearchScope>('all');
  const [query, setQuery] = useState('');
  const [entriesByDir, setEntriesByDir] = useState<Record<string, TaskFsDirEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(['']));
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [rootPath, setRootPath] = useState('');
  const [treeError, setTreeError] = useState<string | null>(null);

  const [searchResults, setSearchResults] = useState<TaskFsSearchFileEntry[] | null>(null);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searching, setSearching] = useState(false);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadDir = useCallback(
    async (relPath: string, currentTaskId: string): Promise<TaskFsDirEntry[] | null> => {
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(relPath);
        return next;
      });
      try {
        const res = await onListDir(currentTaskId, relPath);
        setEntriesByDir((prev) => ({
          ...prev,
          [res.relPath]: sortRootEntries(res.entries, res.relPath === ''),
        }));
        return res.entries;
      } catch {
        return null;
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(relPath);
          return next;
        });
      }
    },
    [onListDir],
  );

  const refreshTree = useCallback(async () => {
    if (!taskId) {
      setEntriesByDir({});
      setTreeError(null);
      return;
    }
    setTreeError(null);
    let targetRoot = '';
    if (scope === 'frozen') targetRoot = 'frozen';
    else if (scope === 'delivery') targetRoot = 'delivery';
    else if (scope === 'stage2') targetRoot = 'stage2/branches';

    let entries = await loadDir(targetRoot, taskId);
    if (entries === null && scope === 'stage2') {
      targetRoot = 'stage2';
      entries = await loadDir(targetRoot, taskId);
    }

    if (entries === null) {
      setRootPath(targetRoot);
      setEntriesByDir((prev) => ({ ...prev, [targetRoot]: [] }));
      if (scope !== 'all') {
        setTreeError(`暂无 ${targetRoot} 目录`);
      } else {
        setTreeError('无法加载任务文件目录');
      }
      return;
    }

    setRootPath(targetRoot);
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      next.add(targetRoot);
      return next;
    });

    // Refresh any already-expanded subdirectories in this scope
    const subDirs = Array.from(expandedDirs).filter(
      (dir) => dir !== targetRoot && (targetRoot === '' || dir.startsWith(`${targetRoot}/`)),
    );
    await Promise.all(subDirs.map((dir) => loadDir(dir, taskId)));
  }, [expandedDirs, loadDir, scope, taskId]);

  // Reset and load root when taskId, scope, or refreshToken changes
  useEffect(() => {
    setEntriesByDir({});
    setExpandedDirs(new Set());
    void refreshTree();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, scope, refreshToken]);

  // Debounced search
  useEffect(() => {
    const trimmed = query.trim();
    if (!taskId || !trimmed) {
      setSearchResults(null);
      setSearchTruncated(false);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void onSearchFiles({
        taskId,
        query: trimmed,
        scope,
        limit: 150,
      })
        .then((res) => {
          if (cancelled) return;
          setSearchResults(res.files);
          setSearchTruncated(res.truncated);
        })
        .catch(() => {
          if (cancelled) return;
          setSearchResults([]);
          setSearchTruncated(false);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [onSearchFiles, query, scope, taskId, refreshToken]);

  const handleToggleDir = (relPath: string) => {
    if (!taskId) return;
    const isExpanded = expandedDirs.has(relPath);
    if (isExpanded) {
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        next.delete(relPath);
        return next;
      });
      return;
    }
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      next.add(relPath);
      return next;
    });
    if (!entriesByDir[relPath]) {
      void loadDir(relPath, taskId);
    }
  };

  const handleCopyPath = async (relPath: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    e?.preventDefault();
    await copyToClipboard(relPath);
    setCopiedPath(relPath);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedPath(null), 1500);
  };

  const rootEntries = useMemo(
    () => entriesByDir[rootPath] ?? [],
    [entriesByDir, rootPath],
  );

  const renderTreeNodes = (entries: TaskFsDirEntry[], depth: number): React.ReactNode => {
    return entries.map((entry) => {
      const isDir = entry.kind === 'dir';
      const isExpanded = isDir && expandedDirs.has(entry.relPath);
      const isLoading = isDir && loadingDirs.has(entry.relPath);
      const isActive = !isDir && activeFilePath === entry.relPath;
      const isLowPriority = rootPath === '' && depth === 0 && LOW_PRIORITY_ROOT_DIRS.has(entry.name);
      const children = isDir ? entriesByDir[entry.relPath] : undefined;
      const showReadOnlyLock = entry.category === 'frozen' || entry.category === 'delivery';

      return (
        <div key={entry.relPath}>
          <div
            className={`fe-row ${isActive ? 'active' : ''} ${isLowPriority ? 'dimmed' : ''}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            role="button"
            tabIndex={0}
            title={`${entry.relPath}${entry.readOnly ? ' (只读)' : ''}`}
            onClick={() => {
              if (isDir) {
                handleToggleDir(entry.relPath);
              } else {
                onOpenFile(entry.relPath);
              }
            }}
            onContextMenu={(e) => {
              void handleCopyPath(entry.relPath, e);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (isDir) handleToggleDir(entry.relPath);
                else onOpenFile(entry.relPath);
              }
            }}
          >
            <span className="fe-chevron">
              {isDir ? (
                isExpanded ? (
                  <ChevronDown size={12} />
                ) : (
                  <ChevronRight size={12} />
                )
              ) : null}
            </span>

            <FileTypeIcon name={entry.name} kind={entry.kind} expanded={isExpanded} />

            <span className="fe-name mono">{entry.name}</span>

            {showReadOnlyLock && (
              <span className="fe-lock" title="只读目录">
                <Lock size={10} />
              </span>
            )}

            {!isDir && entry.sizeBytes !== undefined && (
              <span className="fe-size mono">{formatFileSize(entry.sizeBytes)}</span>
            )}

            <button
              type="button"
              className="fe-copy-btn"
              title="复制相对路径"
              aria-label={`复制路径 ${entry.relPath}`}
              onClick={(e) => void handleCopyPath(entry.relPath, e)}
            >
              {copiedPath === entry.relPath ? <Check size={11} /> : <Copy size={11} />}
            </button>
          </div>

          {isDir && isExpanded && (
            <div className="fe-children">
              {isLoading && !children ? (
                <div className="fe-loading" style={{ paddingLeft: 26 + depth * 14 }}>
                  加载中...
                </div>
              ) : children && children.length > 0 ? (
                renderTreeNodes(children, depth + 1)
              ) : children ? (
                <div className="fe-loading" style={{ paddingLeft: 26 + depth * 14 }}>
                  空目录
                </div>
              ) : null}
            </div>
          )}
        </div>
      );
    });
  };

  if (!taskId) {
    return (
      <div className="drawer-empty">
        选择左侧任务后，可浏览规格契约、分支源码与交付产物。
      </div>
    );
  }

  return (
    <div className="fe-root">
      <div className="fe-toolbar">
        <div className="fe-search-box">
          <Search size={12} className="fe-search-icon" />
          <input
            className="fe-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="过滤文件名或路径..."
            aria-label="搜索任务文件"
          />
          {query && (
            <button
              type="button"
              className="fe-clear-btn"
              onClick={() => setQuery('')}
              aria-label="清空搜索"
            >
              <X size={11} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="ghost-btn"
          title="刷新目录树"
          aria-label="刷新目录树"
          onClick={() => void refreshTree()}
        >
          <RefreshCw size={12} />
        </button>
      </div>

      <div className="fe-scope-chips" role="tablist" aria-label="目录范围过滤">
        {SCOPE_CHIPS.map((item) => (
          <button
            key={item.scope}
            type="button"
            role="tab"
            aria-selected={scope === item.scope}
            className={`fe-scope-chip ${scope === item.scope ? 'active' : ''}`}
            onClick={() => setScope(item.scope)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {copiedPath && (
        <div className="fe-toast mono">
          已复制: {copiedPath}
        </div>
      )}

      <div className="fe-tree-scroll">
        {query.trim() ? (
          searching ? (
            <div className="fe-empty-note">正在搜索...</div>
          ) : !searchResults || searchResults.length === 0 ? (
            <div className="fe-empty-note">未找到匹配文件 “{query.trim()}”</div>
          ) : (
            <div className="fe-search-results">
              {searchResults.map((file) => {
                const isActive = activeFilePath === file.relPath;
                const showLock = file.category === 'frozen' || file.category === 'delivery';
                return (
                  <div
                    key={file.relPath}
                    className={`fe-row fe-search-row ${isActive ? 'active' : ''}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenFile(file.relPath)}
                    onContextMenu={(e) => void handleCopyPath(file.relPath, e)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onOpenFile(file.relPath);
                      }
                    }}
                  >
                    <FileTypeIcon name={file.name} kind="file" />
                    <div className="fe-search-meta">
                      <span className="fe-name mono">{file.name}</span>
                      <span className="fe-relpath mono">{file.relPath}</span>
                    </div>
                    {showLock && (
                      <span className="fe-lock" title="只读">
                        <Lock size={10} />
                      </span>
                    )}
                    <button
                      type="button"
                      className="fe-copy-btn"
                      title="复制相对路径"
                      onClick={(e) => void handleCopyPath(file.relPath, e)}
                    >
                      {copiedPath === file.relPath ? <Check size={11} /> : <Copy size={11} />}
                    </button>
                  </div>
                );
              })}
              {searchTruncated && (
                <div className="fe-empty-note">仅显示前 150 条匹配结果，请缩小关键词范围</div>
              )}
            </div>
          )
        ) : treeError ? (
          <div className="fe-empty-note">{treeError}</div>
        ) : rootEntries.length === 0 ? (
          <div className="fe-empty-note">
            {loadingDirs.has(rootPath) ? '加载目录中...' : '当前目录暂无文件'}
          </div>
        ) : (
          renderTreeNodes(rootEntries, 0)
        )}
      </div>
    </div>
  );
}
