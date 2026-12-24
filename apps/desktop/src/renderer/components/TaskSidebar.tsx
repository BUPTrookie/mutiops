import { Pause, Play, Plus, Trash2 } from 'lucide-react';
import type { ProjectMember, ProjectMemberState } from '@multiops/contracts';
import { formatLatencyUs, TASK_STATE_META } from '../lib/formatters';
import {
  filterMeshMessages,
  formatMemberState,
  getPendingHumanQuestions,
  type MeshWorkbenchView,
} from '../lib/mesh-workbench';
import type { MeshSnapshotResult, TaskSummary } from '../lib/rpc-client';

export interface TaskSidebarProps {
  tasks: TaskSummary[];
  selectedTaskId?: string;
  onSelectTask: (taskId: string) => void;
  onDeleteTask?: (taskId: string) => Promise<void> | void;
  onOpenCreateModal: () => void;
  meshSelected?: boolean;
  meshSnapshot?: MeshSnapshotResult;
  meshView?: MeshWorkbenchView;
  onSelectMeshView?: (view: MeshWorkbenchView) => void;
  onOpenSpawnModal?: () => void;
  onPauseMesh?: () => Promise<void> | void;
  onResumeMesh?: () => Promise<void> | void;
  meshBusy?: boolean;
}

const MEMBER_STATE_GLYPH: Record<ProjectMemberState, string> = {
  working: '●',
  waiting: '○',
  paused: '⏸',
  stopped: '⏹',
  error: '●',
};

function MemberRow({
  member,
  selected,
  onSelect,
}: {
  member: ProjectMember;
  selected: boolean;
  onSelect: () => void;
}) {
  const meta = formatMemberState(member.state);
  return (
    <button
      type="button"
      className={`mesh-member-row ${selected ? 'selected' : ''}`}
      onClick={onSelect}
      title={member.statusLine || meta.label}
    >
      <div className="mesh-member-row-top">
        <span
          className={`mesh-member-state light tone-${meta.tone} ${meta.live ? 'live' : ''}`}
          title={meta.label}
          aria-label={meta.label}
        >
          {MEMBER_STATE_GLYPH[member.state] ?? '○'}
        </span>
        <span className="mesh-member-id">{member.agentId}</span>
        {member.unreadCount > 0 && (
          <span className="mesh-unread-badge" title={`${member.unreadCount} 条未读`}>
            {member.unreadCount}
          </span>
        )}
      </div>
      <div className="mesh-member-badges">
        <span className="mesh-member-badge mono">{member.harnessPresetId}</span>
        {member.roleProfile && (
          <span className="mesh-member-badge mono">{member.roleProfile}</span>
        )}
        {member.workspaceMode && (
          <span className="mesh-member-badge mono">{member.workspaceMode}</span>
        )}
        {member.model && <span className="mesh-member-badge mono">{member.model}</span>}
        {member.reasoningEffort && (
          <span className="mesh-member-badge mono">{member.reasoningEffort}</span>
        )}
        <span className={`mesh-member-state-text tone-${meta.tone}`}>{meta.label}</span>
      </div>
      <div className="mesh-member-status">{member.statusLine || '暂无近况'}</div>
    </button>
  );
}

export function TaskSidebar({
  tasks,
  selectedTaskId,
  onSelectTask,
  onDeleteTask,
  onOpenCreateModal,
  meshSelected = false,
  meshSnapshot,
  meshView,
  onSelectMeshView,
  onOpenSpawnModal,
  onPauseMesh,
  onResumeMesh,
  meshBusy = false,
}: TaskSidebarProps) {
  const showMeshRoster = meshSelected && Boolean(meshSnapshot && onSelectMeshView);
  const boardCount = meshSnapshot
    ? filterMeshMessages(meshSnapshot.messages, { kind: 'board' }).length
    : 0;
  const pendingQuestions = meshSnapshot ? getPendingHumanQuestions(meshSnapshot.messages) : [];
  const routerPaused = meshSnapshot?.routerState.paused ?? false;
  const activeView: MeshWorkbenchView = meshView ?? { kind: 'board' };

  return (
    <aside className={`sidebar ${showMeshRoster ? 'has-mesh' : ''}`}>
      <div className="sidebar-header">
        <button
          type="button"
          className="btn btn-primary sidebar-create-btn"
          onClick={onOpenCreateModal}
        >
          <Plus size={14} />
          <span>新建任务</span>
        </button>
      </div>

      <div className="sidebar-list">
        {tasks.length === 0 ? (
          <div className="sidebar-empty">暂无任务</div>
        ) : (
          tasks.map((task) => {
            const stateMeta = TASK_STATE_META[task.state] ?? {
              short: '—',
              concise: task.state,
              label: task.state,
              tone: 'slate' as const,
            };
            const selected = task.taskId === selectedTaskId;
            const secondMetric = task.bestCandidate
              ? formatLatencyUs(task.bestCandidate.metrics.medianLatencyUs)
              : stateMeta.concise;
            return (
              <div
                key={task.taskId}
                role="button"
                tabIndex={0}
                className={`task-row ${selected ? 'selected' : ''}`}
                onClick={() => onSelectTask(task.taskId)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelectTask(task.taskId);
                  }
                }}
              >
                <div className="task-row-top">
                  <span className="task-row-title">{task.operatorName}</span>
                  <span className="task-row-actions">
                    <span
                      className={`task-row-dot tone-${stateMeta.tone} ${task.isActive ? 'live' : ''}`}
                      title={stateMeta.label}
                    />
                    {onDeleteTask && (
                      <button
                        type="button"
                        className="task-row-delete"
                        aria-label={`删除任务 ${task.operatorName}`}
                        title="删除任务"
                        onClick={(event) => {
                          event.stopPropagation();
                          if (
                            window.confirm(
                              `确定删除任务「${task.operatorName}」吗？该操作不可恢复。`,
                            )
                          ) {
                            void Promise.resolve(onDeleteTask(task.taskId)).catch(
                              () => undefined,
                            );
                          }
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </span>
                </div>
                <div className="task-row-sub">
                  <span className="task-mode-badge mesh">Mesh</span>
                  <span className="mono">{secondMetric}</span>
                </div>
              </div>
            );
          })
        )}
      </div>

      {meshSelected && (
        <div className="sidebar-mesh" aria-label="Mesh 协作面板">
          {!meshSnapshot || !onSelectMeshView ? (
            <div className="sidebar-mesh-loading">正在加载 Mesh 协作状态…</div>
          ) : (
            <>
              <button
                type="button"
                className={`mesh-board-nav ${
                  activeView.kind === 'board' ? 'selected' : ''
                }`}
                onClick={() => onSelectMeshView({ kind: 'board' })}
              >
                <span className="mesh-board-nav-title"># 公共留言板</span>
                <span className="mesh-board-nav-meta">
                  {pendingQuestions.length > 0 && (
                    <span
                      className="mesh-pending-dot"
                      title={`@user 待人工回复 ${pendingQuestions.length} 条`}
                    >
                      @user {pendingQuestions.length}
                    </span>
                  )}
                  <span className="mesh-board-count mono">{boardCount}</span>
                </span>
              </button>

              <div className="sidebar-mesh-roster">
                {meshSnapshot.members.map((member) => (
                  <MemberRow
                    key={member.agentId}
                    member={member}
                    selected={
                      activeView.kind === 'member' && activeView.agentId === member.agentId
                    }
                    onSelect={() =>
                      onSelectMeshView({ kind: 'member', agentId: member.agentId })
                    }
                  />
                ))}
              </div>

              <div className="sidebar-mesh-actions">
                <button
                  type="button"
                  className="btn btn-sm sidebar-mesh-action"
                  onClick={onOpenSpawnModal}
                  disabled={meshBusy}
                >
                  <Plus size={12} />
                  <span>添加成员</span>
                </button>
                {routerPaused ? (
                  <button
                    type="button"
                    className="btn btn-sm sidebar-mesh-action"
                    onClick={() => {
                      void Promise.resolve(onResumeMesh?.()).catch(() => undefined);
                    }}
                    disabled={meshBusy}
                  >
                    <Play size={12} />
                    <span>恢复全部</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm sidebar-mesh-action"
                    onClick={() => {
                      void Promise.resolve(onPauseMesh?.()).catch(() => undefined);
                    }}
                    disabled={meshBusy}
                  >
                    <Pause size={12} />
                    <span>暂停全部</span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </aside>
  );
}
