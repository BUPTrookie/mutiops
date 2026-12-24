import { ChevronDown, ChevronRight, Folder, FolderOpen, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { ProjectMember } from '@multiops/contracts';
import { TASK_STATE_META } from '../lib/formatters';
import {
  formatMemberState,
  groupTasksByProject,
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
  meshBusy?: boolean;
}

function AgentRow({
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
      className={`orca-agent-row ${selected ? 'selected' : ''}`}
      onClick={onSelect}
      title={member.statusLine || meta.label}
    >
      <span
        className={`orca-agent-dot tone-${meta.tone} ${meta.live ? 'live' : ''}`}
        title={meta.label}
        aria-label={meta.label}
      />
      <span className="orca-agent-name">{member.agentId}</span>
      {member.unreadCount > 0 && (
        <span className="mesh-unread-badge" title={`${member.unreadCount} 条未读`}>
          {member.unreadCount}
        </span>
      )}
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
  meshBusy = false,
}: TaskSidebarProps) {
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set());
  const [collapsedTasks, setCollapsedTasks] = useState<Set<string>>(() => new Set());
  const groups = groupTasksByProject(tasks);
  const activeAgentId =
    meshView?.kind === 'member' ? meshView.agentId : 'coordinator';

  const toggleProject = (projectKey: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectKey)) next.delete(projectKey);
      else next.add(projectKey);
      return next;
    });
  };

  const toggleTask = (taskId: string) => {
    setCollapsedTasks((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const selectTask = (taskId: string) => {
    setCollapsedTasks((prev) => {
      if (!prev.has(taskId)) return prev;
      const next = new Set(prev);
      next.delete(taskId);
      return next;
    });
    onSelectTask(taskId);
  };

  return (
    <aside className="sidebar">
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

      <div className="sidebar-list orca-tree">
        {groups.length === 0 ? (
          <div className="sidebar-empty">暂无任务</div>
        ) : (
          groups.map((group) => {
            const projectCollapsed = collapsedProjects.has(group.projectKey);
            return (
              <div key={group.projectKey} className="orca-project">
                <button
                  type="button"
                  className="orca-project-row"
                  onClick={() => toggleProject(group.projectKey)}
                  aria-expanded={!projectCollapsed}
                  title={group.workspaceDir ?? group.projectName}
                >
                  {projectCollapsed ? (
                    <ChevronRight size={13} className="orca-chevron" />
                  ) : (
                    <ChevronDown size={13} className="orca-chevron" />
                  )}
                  {projectCollapsed ? <Folder size={14} /> : <FolderOpen size={14} />}
                  <span className="orca-project-name">{group.projectName}</span>
                  <span className="orca-project-count">{group.tasks.length}</span>
                </button>

                {!projectCollapsed && (
                  <div className="orca-project-tasks">
                    {group.tasks.map((task) => {
                      const stateMeta = TASK_STATE_META[task.state] ?? {
                        short: '—',
                        concise: task.state,
                        label: task.state,
                        tone: 'slate' as const,
                      };
                      const selected = task.taskId === selectedTaskId;
                      const showAgents =
                        selected &&
                        meshSelected &&
                        Boolean(meshSnapshot && onSelectMeshView) &&
                        !collapsedTasks.has(task.taskId);
                      return (
                        <div key={task.taskId} className="orca-task-node">
                          <div
                            role="button"
                            tabIndex={0}
                            className={`task-row orca-task-row ${selected ? 'selected' : ''}`}
                            onClick={() => selectTask(task.taskId)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                selectTask(task.taskId);
                              }
                            }}
                          >
                            <button
                              type="button"
                              className="orca-task-toggle"
                              aria-label="折叠 Agent 列表"
                              aria-expanded={showAgents}
                              onClick={(event) => {
                                event.stopPropagation();
                                if (!selected) selectTask(task.taskId);
                                else toggleTask(task.taskId);
                              }}
                            >
                              {showAgents ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                            </button>
                            <span className="task-row-title orca-task-name">
                              {task.operatorName}
                            </span>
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

                          {showAgents && meshSnapshot && onSelectMeshView && (
                            <div className="orca-agent-list" aria-label="Agent 列表">
                              {meshSnapshot.members.map((member) => (
                                <AgentRow
                                  key={member.agentId}
                                  member={member}
                                  selected={activeAgentId === member.agentId}
                                  onSelect={() =>
                                    onSelectMeshView({ kind: 'member', agentId: member.agentId })
                                  }
                                />
                              ))}
                              {onOpenSpawnModal && (
                                <button
                                  type="button"
                                  className="orca-add-member"
                                  onClick={onOpenSpawnModal}
                                  disabled={meshBusy}
                                >
                                  <Plus size={11} />
                                  <span>添加成员</span>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
