import { FileDiff, GitBranch, GitCompare, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  Stage2BranchSummary,
  Stage2FileDiffEntry,
  TaskStage2FileDiffParams,
  TaskStage2FileDiffResult,
} from '../lib/rpc-client';

export interface OpenDiffFileRequest {
  filePath: string;
  mode: 'refs' | 'worktree';
  branchId?: string;
  baseRef: string;
  targetRef?: string;
}

export interface ChangesPanelProps {
  taskId?: string;
  branches: Stage2BranchSummary[];
  activeDiffFilePath?: string;
  refreshToken?: number;
  onGetFileDiff: (params: TaskStage2FileDiffParams) => Promise<TaskStage2FileDiffResult>;
  onOpenDiffFile: (req: OpenDiffFileRequest) => void;
}

function splitPathParts(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf('/');
  if (idx < 0) return { name: filePath, dir: '' };
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx) };
}

export function ChangesPanel({
  taskId,
  branches,
  activeDiffFilePath,
  refreshToken = 0,
  onGetFileDiff,
  onOpenDiffFile,
}: ChangesPanelProps) {
  const dedupedBranches = useMemo<Stage2BranchSummary[]>(() => {
    const map = new Map<string, Stage2BranchSummary>();
    for (const b of branches) {
      const existing = map.get(b.branchId);
      const candMap = new Map<string, Stage2BranchSummary['candidates'][number]>();
      if (existing) {
        for (const c of existing.candidates) candMap.set(c.candidateRef, c);
      }
      for (const c of b.candidates) candMap.set(c.candidateRef, c);
      map.set(b.branchId, { ...b, candidates: Array.from(candMap.values()) });
    }
    return Array.from(map.values());
  }, [branches]);

  const allCandidates = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ branchId: string; candidateId: string; candidateRef: string }> = [];
    for (const b of dedupedBranches) {
      for (const c of b.candidates) {
        if (seen.has(c.candidateRef)) continue;
        seen.add(c.candidateRef);
        list.push({ branchId: b.branchId, candidateId: c.candidateId, candidateRef: c.candidateRef });
      }
    }
    return list;
  }, [dedupedBranches]);

  const [mode, setMode] = useState<'refs' | 'worktree'>('refs');
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [targetRef, setTargetRef] = useState('');
  const [files, setFiles] = useState<Stage2FileDiffEntry[]>([]);
  const [resolvedBaseRef, setResolvedBaseRef] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sync default branch selection
  useEffect(() => {
    if (dedupedBranches.length === 0) {
      setSelectedBranchId('');
      return;
    }
    if (!selectedBranchId || !dedupedBranches.some((b) => b.branchId === selectedBranchId)) {
      setSelectedBranchId(dedupedBranches[dedupedBranches.length - 1]!.branchId);
    }
  }, [dedupedBranches, selectedBranchId]);

  // Sync default base/target refs: prefer current branch latest vs first candidate
  useEffect(() => {
    if (allCandidates.length < 2) {
      if (allCandidates.length === 1) {
        setBaseRef(allCandidates[0]!.candidateRef);
        setTargetRef(allCandidates[0]!.candidateRef);
      } else {
        setBaseRef('');
        setTargetRef('');
      }
      return;
    }

    const branchCands = dedupedBranches.find((b) => b.branchId === selectedBranchId)?.candidates ?? [];
    const pool = branchCands.length >= 2 ? branchCands : allCandidates;
    if (!baseRef || !allCandidates.some((c) => c.candidateRef === baseRef)) {
      setBaseRef(pool[0]!.candidateRef);
    }
    if (!targetRef || !allCandidates.some((c) => c.candidateRef === targetRef)) {
      setTargetRef(pool[pool.length - 1]!.candidateRef);
    }
  }, [allCandidates, baseRef, dedupedBranches, selectedBranchId, targetRef]);

  const fetchChanges = useCallback(async () => {
    if (!taskId) {
      setFiles([]);
      return;
    }
    if (mode === 'refs') {
      if (!baseRef || !targetRef) {
        setFiles([]);
        return;
      }
    } else if (!selectedBranchId) {
      setFiles([]);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const res = await onGetFileDiff(
        mode === 'refs'
          ? { taskId, baseRef, targetRef }
          : { taskId, branchId: selectedBranchId },
      );
      setFiles(res.files);
      setResolvedBaseRef(res.baseRef);
    } catch (err) {
      setFiles([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [baseRef, mode, onGetFileDiff, selectedBranchId, targetRef, taskId]);

  useEffect(() => {
    void fetchChanges();
  }, [fetchChanges, refreshToken]);

  const totals = useMemo(() => {
    let ins = 0;
    let del = 0;
    for (const f of files) {
      ins += f.insertions;
      del += f.deletions;
    }
    return { ins, del };
  }, [files]);

  if (!taskId) {
    return <div className="drawer-empty">选择左侧任务后，可审查 Stage 2 候选变更与未提交改动。</div>;
  }

  return (
    <div className="chg-root">
      <div className="chg-controls">
        <div className="chg-mode-row">
          <div className="chg-mode-pills" role="tablist" aria-label="变更对比模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'refs'}
              className={`chg-mode-pill ${mode === 'refs' ? 'active' : ''}`}
              onClick={() => setMode('refs')}
            >
              <GitCompare size={11} />
              候选对比
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'worktree'}
              className={`chg-mode-pill ${mode === 'worktree' ? 'active' : ''}`}
              onClick={() => setMode('worktree')}
            >
              <GitBranch size={11} />
              工作区未提交
            </button>
          </div>
          <button
            type="button"
            className="ghost-btn"
            title="刷新变更列表"
            aria-label="刷新变更列表"
            onClick={() => void fetchChanges()}
          >
            <RefreshCw size={12} />
          </button>
        </div>

        {dedupedBranches.length > 0 && (
          <div className="chg-select-row">
            <span className="chg-label">分支</span>
            <select
              className="select mono chg-select"
              aria-label="选择分支"
              value={selectedBranchId}
              onChange={(e) => {
                const nextBranchId = e.target.value;
                setSelectedBranchId(nextBranchId);
                if (mode === 'refs') {
                  const br = dedupedBranches.find((b) => b.branchId === nextBranchId);
                  if (br && br.candidates.length >= 2) {
                    setBaseRef(br.candidates[0]!.candidateRef);
                    setTargetRef(br.candidates[br.candidates.length - 1]!.candidateRef);
                  }
                }
              }}
            >
              {dedupedBranches.map((b) => (
                <option key={b.branchId} value={b.branchId}>
                  {b.branchId} ({b.candidates.length})
                </option>
              ))}
            </select>
          </div>
        )}

        {mode === 'refs' && (
          <div className="chg-refs-grid">
            <div>
              <span className="chg-label">Base Ref</span>
              <select
                className="select mono chg-select"
                aria-label="Base Ref"
                value={baseRef}
                onChange={(e) => setBaseRef(e.target.value)}
              >
                <option value="">选择 Base...</option>
                {allCandidates.map((c) => (
                  <option key={`base-${c.candidateRef}`} value={c.candidateRef}>
                    {c.branchId} / {c.candidateId}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <span className="chg-label">Target Ref</span>
              <select
                className="select mono chg-select"
                aria-label="Target Ref"
                value={targetRef}
                onChange={(e) => setTargetRef(e.target.value)}
              >
                <option value="">选择 Target...</option>
                {allCandidates.map((c) => (
                  <option key={`target-${c.candidateRef}`} value={c.candidateRef}>
                    {c.branchId} / {c.candidateId}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}
      </div>

      <div className="chg-summary-bar">
        <span className="text-secondary">
          {loading ? '正在计算变更...' : `${files.length} 个变更文件`}
        </span>
        {files.length > 0 && (
          <span className="mono chg-stats">
            <span className="chg-ins">+{totals.ins}</span>
            <span className="chg-del">-{totals.del}</span>
          </span>
        )}
      </div>

      <div className="chg-list-scroll">
        {error ? (
          <div className="fe-empty-note" style={{ color: '#b91c1c' }}>
            {error}
          </div>
        ) : dedupedBranches.length === 0 ? (
          <div className="fe-empty-note">尚无 Stage 2 分支或候选记录</div>
        ) : mode === 'refs' && allCandidates.length === 0 ? (
          <div className="fe-empty-note">尚无可对比的候选快照，可切换至「工作区未提交」模式</div>
        ) : files.length === 0 && !loading ? (
          <div className="fe-empty-note">
            {mode === 'worktree' ? '当前工作区干净，无未提交改动' : '所选两个 Ref 之间无文件差异'}
          </div>
        ) : (
          files.map((file) => {
            const { name, dir } = splitPathParts(file.path);
            const active = activeDiffFilePath === file.path;
            return (
              <button
                key={file.path}
                type="button"
                className={`chg-file-row ${active ? 'active' : ''}`}
                onClick={() =>
                  onOpenDiffFile({
                    filePath: file.path,
                    mode,
                    ...(mode === 'worktree' || selectedBranchId ? { branchId: selectedBranchId } : {}),
                    baseRef: mode === 'refs' ? baseRef : resolvedBaseRef || 'HEAD',
                    ...(mode === 'refs' ? { targetRef } : {}),
                  })
                }
                title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
              >
                <span className={`chg-status-badge status-${file.status}`}>{file.status}</span>
                <FileDiff size={12} className="chg-file-icon" />
                <span className="chg-file-meta">
                  <span className="chg-file-name mono">{name}</span>
                  {dir && <span className="chg-file-dir mono">{dir}</span>}
                </span>
                {file.isBinary ? (
                  <span className="chg-bin-tag mono">BIN</span>
                ) : (
                  <span className="chg-file-counts mono">
                    {file.insertions > 0 && <span className="chg-ins">+{file.insertions}</span>}
                    {file.deletions > 0 && <span className="chg-del">-{file.deletions}</span>}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
