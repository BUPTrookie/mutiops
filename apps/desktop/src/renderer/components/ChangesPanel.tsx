import { FileCode, Lock, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  TaskFsSearchFileEntry,
  TaskFsSearchFilesParams,
  TaskFsSearchFilesResult,
} from '../lib/rpc-client';

export interface ChangesPanelProps {
  taskId?: string;
  activeFilePath?: string;
  refreshToken?: number;
  onSearchFiles: (params: TaskFsSearchFilesParams) => Promise<TaskFsSearchFilesResult>;
  onOpenFile: (relPath: string) => void;
}

type ChangeFilter = 'all' | 'editable' | 'frozen';

const FILTER_LABELS: Record<ChangeFilter, string> = {
  all: '全部文件',
  editable: '可编辑产物',
  frozen: '冻结 / 交付',
};

const CATEGORY_LABELS: Record<TaskFsSearchFileEntry['category'], string> = {
  frozen: 'frozen',
  stage2: 'stage2',
  delivery: 'delivery',
  meta: 'meta',
  other: 'other',
};

function splitPathParts(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf('/');
  if (idx < 0) return { name: filePath, dir: '' };
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx) };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ChangesPanel({
  taskId,
  activeFilePath,
  refreshToken = 0,
  onSearchFiles,
  onOpenFile,
}: ChangesPanelProps) {
  const [filter, setFilter] = useState<ChangeFilter>('all');
  const [files, setFiles] = useState<TaskFsSearchFileEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchChanges = useCallback(async () => {
    if (!taskId) {
      setFiles([]);
      setTruncated(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await onSearchFiles({
        taskId,
        query: '',
        scope: 'all',
        limit: 1000,
      });
      setFiles(res.files);
      setTruncated(res.truncated);
    } catch (err) {
      setFiles([]);
      setTruncated(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onSearchFiles, taskId]);

  useEffect(() => {
    void fetchChanges();
  }, [fetchChanges, refreshToken]);

  const visibleFiles = useMemo(() => {
    if (filter === 'editable') return files.filter((file) => !file.readOnly);
    if (filter === 'frozen') {
      return files.filter(
        (file) => file.category === 'frozen' || file.category === 'delivery',
      );
    }
    return files;
  }, [files, filter]);

  const editableCount = useMemo(
    () => files.filter((file) => !file.readOnly).length,
    [files],
  );

  if (!taskId) {
    return (
      <div className="drawer-empty">
        选择左侧任务后，可浏览该任务的工作区产物与冻结文件。
      </div>
    );
  }

  return (
    <div className="chg-root">
      <div className="chg-controls">
        <div className="chg-mode-row">
          <div className="chg-mode-pills" role="tablist" aria-label="文件类别筛选">
            {(Object.keys(FILTER_LABELS) as ChangeFilter[]).map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={filter === item}
                className={`chg-mode-pill ${filter === item ? 'active' : ''}`}
                onClick={() => setFilter(item)}
              >
                {FILTER_LABELS[item]}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="ghost-btn"
            title="刷新工作区文件列表"
            aria-label="刷新工作区文件列表"
            onClick={() => void fetchChanges()}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      <div className="chg-summary-bar">
        <span className="text-secondary">
          {loading
            ? '正在扫描工作区...'
            : `${visibleFiles.length} 个文件 · ${editableCount} 个可编辑`}
        </span>
        {truncated && <span className="mono chg-bin-tag">已截断</span>}
      </div>

      <div className="chg-list-scroll">
        {error ? (
          <div className="fe-empty-note" style={{ color: '#b91c1c' }}>
            {error}
          </div>
        ) : visibleFiles.length === 0 && !loading ? (
          <div className="fe-empty-note">
            {filter === 'all' ? '当前工作区暂无文件产物' : '该筛选条件下暂无文件'}
          </div>
        ) : (
          visibleFiles.map((file) => {
            const { name, dir } = splitPathParts(file.relPath);
            const active = activeFilePath === file.relPath;
            return (
              <button
                key={file.relPath}
                type="button"
                className={`chg-file-row ${active ? 'active' : ''}`}
                onClick={() => onOpenFile(file.relPath)}
                title={file.relPath}
              >
                <span className={`chg-status-badge status-${file.category}`}>
                  {CATEGORY_LABELS[file.category]}
                </span>
                {file.readOnly ? (
                  <Lock size={12} className="chg-file-icon" />
                ) : (
                  <FileCode size={12} className="chg-file-icon" />
                )}
                <span className="chg-file-meta">
                  <span className="chg-file-name mono">{name}</span>
                  {dir && <span className="chg-file-dir mono">{dir}</span>}
                </span>
                <span className="chg-file-counts mono">{formatBytes(file.sizeBytes)}</span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
