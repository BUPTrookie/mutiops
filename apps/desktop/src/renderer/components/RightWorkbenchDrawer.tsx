import { FolderTree, GitCompare, LayoutDashboard, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { ChangesPanel, type ChangesPanelProps } from './ChangesPanel';
import { FileExplorerPanel, type FileExplorerPanelProps } from './FileExplorerPanel';
import { OverviewPanel, type OverviewPanelProps } from './OverviewPanel';

export type RightDrawerTab = 'overview' | 'files' | 'changes';

export interface RightWorkbenchDrawerProps {
  activeTab: RightDrawerTab;
  onSelectTab: (tab: RightDrawerTab) => void;
  width: number;
  onChangeWidth: (width: number) => void;
  onCloseDrawer: () => void;
  overviewProps: OverviewPanelProps;
  fileExplorerProps: FileExplorerPanelProps;
  changesProps: ChangesPanelProps;
}

export const MIN_DRAWER_WIDTH = 240;
export const MAX_DRAWER_WIDTH = 520;
export const DEFAULT_DRAWER_WIDTH = 320;

export function RightWorkbenchDrawer({
  activeTab,
  onSelectTab,
  width,
  onChangeWidth,
  onCloseDrawer,
  overviewProps,
  fileExplorerProps,
  changesProps,
}: RightWorkbenchDrawerProps) {
  const [dragging, setDragging] = useState(false);
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const handleResizeMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragStateRef.current = { startX: e.clientX, startWidth: width };
    setDragging(true);

    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!dragStateRef.current) return;
      const delta = dragStateRef.current.startX - moveEvent.clientX;
      const next = Math.min(
        MAX_DRAWER_WIDTH,
        Math.max(MIN_DRAWER_WIDTH, dragStateRef.current.startWidth + delta),
      );
      onChangeWidth(next);
    };

    const onMouseUp = () => {
      dragStateRef.current = null;
      setDragging(false);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  return (
    <aside
      className="right-workbench-drawer"
      style={{ width }}
      aria-label="右侧概览、文件与变更管理器"
    >
      <div
        className={`drawer-resize-handle ${dragging ? 'dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整右侧栏宽度"
        onMouseDown={handleResizeMouseDown}
      />

      <div className="drawer-seg-header">
        <div className="drawer-seg-control" role="tablist" aria-label="概览、文件与变更切换">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'overview'}
            className={`drawer-seg-btn ${activeTab === 'overview' ? 'active' : ''}`}
            onClick={() => onSelectTab('overview')}
          >
            <LayoutDashboard size={12} />
            <span>概览</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'files'}
            className={`drawer-seg-btn ${activeTab === 'files' ? 'active' : ''}`}
            onClick={() => onSelectTab('files')}
          >
            <FolderTree size={12} />
            <span>文件</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'changes'}
            className={`drawer-seg-btn ${activeTab === 'changes' ? 'active' : ''}`}
            onClick={() => onSelectTab('changes')}
          >
            <GitCompare size={12} />
            <span>变更</span>
          </button>
        </div>

        <button
          type="button"
          className="drawer-close-btn"
          onClick={onCloseDrawer}
          title="收起右侧栏"
          aria-label="收起右侧栏"
        >
          <X size={14} />
        </button>
      </div>

      <div className={`drawer-tab-body drawer-tab-${activeTab}`}>
        {activeTab === 'overview' && <OverviewPanel {...overviewProps} />}
        {activeTab === 'files' && <FileExplorerPanel {...fileExplorerProps} />}
        {activeTab === 'changes' && <ChangesPanel {...changesProps} />}
      </div>
    </aside>
  );
}
