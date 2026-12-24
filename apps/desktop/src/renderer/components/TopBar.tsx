import {
  Cpu,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Plug,
  RefreshCw,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  ConnectionState,
  SystemHealthResult,
  SystemInfoResult,
  TaskGetResult,
} from '../lib/rpc-client';

export interface TopBarProps {
  daemonUrl: string;
  connectionState: ConnectionState;
  systemHealth?: SystemHealthResult;
  systemInfo?: SystemInfoResult;
  selectedTask?: TaskGetResult | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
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
  onToggleDrawer,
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

  const toolchainLabel =
    systemHealth?.toolchainMode === 'ssh-cann'
      ? 'SSH A5 CANN'
      : systemHealth?.toolchainMode === 'real-cann'
        ? 'Real CANN'
        : 'Mock Toolchain';

  return (
    <header className="topbar">
      <div className="topbar-brand">
        <button
          type="button"
          className="topbar-icon-btn"
          onClick={onToggleSidebar}
          aria-pressed={sidebarOpen}
          title={sidebarOpen ? '折叠侧栏' : '展开侧栏'}
          aria-label={sidebarOpen ? '折叠侧栏' : '展开侧栏'}
        >
          {sidebarOpen ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
        </button>
        <div className="brand-mark">
          <Cpu size={13} />
        </div>
        <span className="brand-title">MultiOps</span>
      </div>

      <div className="topbar-center">
        {selectedTask && (
          <span className="topbar-op-name" title={selectedTask.meta.operatorName}>
            {selectedTask.meta.operatorName}
          </span>
        )}
      </div>

      <div className="topbar-actions" ref={popoverWrapRef}>
        <button
          type="button"
          className={`conn-status-btn ${connectionState} ${popoverOpen ? 'active' : ''}`}
          onClick={() => setPopoverOpen((v) => !v)}
          aria-expanded={popoverOpen}
          title={`${CONNECTION_SHORT[connectionState]}${npuTag ? ` · ${npuTag}` : ''}`}
          aria-label={`连接状态：${CONNECTION_SHORT[connectionState]}`}
        >
          <span className={`conn-dot ${connectionState}`} />
        </button>

        <button
          type="button"
          className="topbar-icon-btn"
          onClick={onToggleDrawer}
          aria-pressed={drawerOpen}
          title={drawerOpen ? '收起右侧栏' : '展开右侧栏'}
          aria-label={drawerOpen ? '收起右侧栏' : '展开右侧栏'}
        >
          {drawerOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
        </button>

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
