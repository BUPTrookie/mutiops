import { Cpu, FolderTree, GitCompare, PanelLeftClose, PanelLeftOpen, Plug, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatLatencyUs, formatTokenCount, TASK_STATE_META } from '../lib/formatters';
import type {
  ConnectionState,
  SystemHealthResult,
  SystemInfoResult,
  TaskGetResult,
} from '../lib/rpc-client';
import type { RightDrawerTab } from './RightWorkbenchDrawer';

export interface TopBarProps {
  daemonUrl: string;
  connectionState: ConnectionState;
  systemHealth?: SystemHealthResult;
  systemInfo?: SystemInfoResult;
  selectedTask?: TaskGetResult | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  drawerOpen: boolean;
  drawerTab: RightDrawerTab;
  onToggleDrawer: () => void;
  onSelectDrawerTab: (tab: RightDrawerTab) => void;
  onChangeDaemonUrl: (url: string) => void;
  onRefresh: () => void;
}

const CONNECTION_SHORT: Record<ConnectionState, string> = {
  connected: '已连接',
  connecting: '连接中',
  reconnecting: '重连中',
  disconnected: '未连接',
};

export function TopBar({
  daemonUrl,
  connectionState,
  systemHealth,
  systemInfo,
  selectedTask,
  sidebarOpen,
  onToggleSidebar,
  drawerOpen,
  drawerTab,
  onToggleDrawer,
  onSelectDrawerTab,
  onChangeDaemonUrl,
  onRefresh,
}: TopBarProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [draftUrl, setDraftUrl] = useState(daemonUrl);
  const popoverWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDraftUrl(daemonUrl);
  }, [daemonUrl]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (popoverWrapRef.current && !popoverWrapRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen]);

  const npuPool = systemInfo?.npuPool;
  const totalNpu = npuPool?.totalDevices ?? 0;
  const busyNpu = npuPool?.activeLeases.length ?? 0;
  const freeNpu = npuPool?.freeDeviceIds.length ?? 0;
  const firstNpuId = npuPool?.activeLeases[0]?.deviceId ?? npuPool?.freeDeviceIds[0];

  const npuTag = npuPool
    ? totalNpu > 0
      ? `NPU ${firstNpuId ?? 0}`
      : 'No NPU'
    : undefined;

  const stateMeta = selectedTask ? TASK_STATE_META[selectedTask.checkpoint.state] : undefined;
  const bestLatency = selectedTask?.checkpoint.bestCandidate?.metrics.medianLatencyUs;
  const coreSummary = bestLatency !== undefined ? formatLatencyUs(bestLatency) : undefined;
  const tokenUsage = selectedTask?.tokenUsage;
  const tokenSummary = tokenUsage
    ? `${formatTokenCount(tokenUsage.totalTokens)} tokens`
    : undefined;
  const tokenTitle = tokenUsage
    ? `Token 消耗：输入 ${tokenUsage.inputTokens.toLocaleString()} · 输出 ${tokenUsage.outputTokens.toLocaleString()} · 缓存 ${tokenUsage.cachedTokens.toLocaleString()}`
    : undefined;

  const toolchainLabel =
    systemHealth?.toolchainMode === 'ssh-cann'
      ? 'SSH A5 CANN'
      : systemHealth?.toolchainMode === 'real-cann'
        ? 'Real CANN'
        : 'Mock Toolchain';

  return (
    <header className="topbar">
      {/* Left: Minimal Brand + Sidebar Toggle */}
      <div className="topbar-brand">
        <button
          type="button"
          className="topbar-icon-btn"
          onClick={onToggleSidebar}
          aria-pressed={sidebarOpen}
          title={sidebarOpen ? '折叠任务列表' : '展开任务列表'}
          aria-label={sidebarOpen ? '折叠任务列表' : '展开任务列表'}
        >
          {sidebarOpen ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
        </button>
        <div className="brand-mark">
          <Cpu size={14} />
        </div>
        <span className="brand-title">MultiOps</span>
      </div>

      {/* Center: Selected Operator + Single Status Pill + Single Core Metric */}
      <div className="topbar-center">
        {selectedTask && stateMeta && (
          <>
            <span className="topbar-op-name">{selectedTask.meta.operatorName}</span>
            <span className={`status-pill tone-${stateMeta.tone}`}>
              <span className={`status-dot ${selectedTask.isActive ? 'live' : ''}`} />
              <span>{stateMeta.concise}</span>
            </span>
            {coreSummary && <span className="topbar-metric mono">{coreSummary}</span>}
            {tokenSummary && (
              <span className="topbar-metric mono" title={tokenTitle}>
                {tokenSummary}
              </span>
            )}
          </>
        )}
      </div>

      {/* Right: Connection Pill + Minimal Files / Changes Toggle Buttons */}
      <div className="topbar-actions" ref={popoverWrapRef}>
        <button
          type="button"
          className={`conn-pill ${popoverOpen ? 'active' : ''}`}
          onClick={() => setPopoverOpen((v) => !v)}
          aria-expanded={popoverOpen}
          title="连接配置与运行环境"
        >
          <span className={`conn-dot ${connectionState}`} />
          <span>
            {CONNECTION_SHORT[connectionState]}
            {npuTag ? ` · ${npuTag}` : ''}
          </span>
        </button>

        <div className="topbar-drawer-group" role="group" aria-label="右侧文件与变更面板开关">
          <button
            type="button"
            className={`topbar-drawer-tab ${drawerOpen && drawerTab === 'files' ? 'active' : ''}`}
            aria-pressed={drawerOpen && drawerTab === 'files'}
            onClick={() => {
              if (drawerOpen && drawerTab === 'files') onToggleDrawer();
              else onSelectDrawerTab('files');
            }}
            title="文件管理器"
          >
            <FolderTree size={12} />
            <span>文件</span>
          </button>
          <button
            type="button"
            className={`topbar-drawer-tab ${drawerOpen && drawerTab === 'changes' ? 'active' : ''}`}
            aria-pressed={drawerOpen && drawerTab === 'changes'}
            onClick={() => {
              if (drawerOpen && drawerTab === 'changes') onToggleDrawer();
              else onSelectDrawerTab('changes');
            }}
            title="变更列表"
          >
            <GitCompare size={12} />
            <span>变更</span>
          </button>
        </div>

        {popoverOpen && (
          <div className="env-popover" role="dialog" aria-label="连接与运行环境">
            <div className="env-popover-section">
              <div className="env-popover-label">Daemon 地址</div>
              <form
                className="env-url-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  onChangeDaemonUrl(draftUrl);
                  setPopoverOpen(false);
                }}
              >
                <input
                  aria-label="Daemon 连接地址"
                  className="input mono"
                  value={draftUrl}
                  onChange={(e) => setDraftUrl(e.target.value)}
                  placeholder="http://127.0.0.1:4210"
                />
                <button type="submit" className="btn btn-primary btn-sm">
                  <Plug size={12} />
                  连接
                </button>
              </form>
            </div>

            <div className="env-popover-grid">
              <div className="env-kv">
                <span className="text-muted">工具链</span>
                <span className="mono">{toolchainLabel}</span>
              </div>
              <div className="env-kv">
                <span className="text-muted">运行模式</span>
                <span className="mono">
                  {systemHealth?.status === 'shutting_down'
                    ? 'STOPPING'
                    : systemHealth?.ok
                      ? 'LIVE'
                      : 'OFFLINE'}
                </span>
              </div>
              <div className="env-kv">
                <span className="text-muted">NPU 卡槽</span>
                <span className="mono">
                  {busyNpu}/{totalNpu} 占用 · {freeNpu} 空闲
                </span>
              </div>
              <div className="env-kv">
                <span className="text-muted">活跃任务</span>
                <span className="mono">{systemHealth?.activeTaskCount ?? 0}</span>
              </div>
            </div>

            <div className="env-popover-footer">
              <span className="mono text-muted" style={{ fontSize: 11 }}>
                v{systemHealth?.version ?? '0.1.0'}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  onRefresh();
                }}
              >
                <RefreshCw size={12} />
                刷新状态
              </button>
            </div>
          </div>
        )}
      </div>
    </header>
  );
}
