import { Plus } from 'lucide-react';
import { formatLatencyUs, formatStrategyShort, TASK_STATE_META } from '../lib/formatters';
import type { TaskSummary } from '../lib/rpc-client';

export interface TaskSidebarProps {
  tasks: TaskSummary[];
  selectedTaskId?: string;
  onSelectTask: (taskId: string) => void;
  onOpenCreateModal: () => void;
}

export function TaskSidebar({
  tasks,
  selectedTaskId,
  onSelectTask,
  onOpenCreateModal,
}: TaskSidebarProps) {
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

      <div className="sidebar-list">
        {tasks.length === 0 ? (
          <div className="sidebar-empty">暂无任务</div>
        ) : (
          tasks.map((task) => {
            const stateMeta = TASK_STATE_META[task.state];
            const selected = task.taskId === selectedTaskId;
            const secondMetric = task.bestCandidate
              ? formatLatencyUs(task.bestCandidate.metrics.medianLatencyUs)
              : stateMeta.concise;
            return (
              <button
                key={task.taskId}
                type="button"
                className={`task-row ${selected ? 'selected' : ''}`}
                onClick={() => onSelectTask(task.taskId)}
              >
                <div className="task-row-top">
                  <span className="task-row-title">{task.operatorName}</span>
                  <span
                    className={`task-row-dot tone-${stateMeta.tone} ${task.isActive ? 'live' : ''}`}
                    title={stateMeta.label}
                  />
                </div>
                <div className="task-row-sub">
                  <span>{formatStrategyShort(task.stage2StrategyId)}</span>
                  <span className="mono">{secondMetric}</span>
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
