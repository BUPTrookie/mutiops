import { AlertOctagon, CheckCircle2, XCircle } from 'lucide-react';
import { useState } from 'react';
import type { HumanRespondAssistanceParams, PendingAssistanceRequest } from '../lib/rpc-client';

export interface AssistanceModalProps {
  request: PendingAssistanceRequest | null;
  onRespond: (params: HumanRespondAssistanceParams) => Promise<void>;
}

export function AssistanceModal({ request, onRespond }: AssistanceModalProps) {
  const [selectedAction, setSelectedAction] = useState('');
  const [instruction, setInstruction] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (!request) return null;

  const submitDecision = async (decision: 'resume' | 'abort' | 'override_instruction') => {
    setSubmitting(true);
    try {
      await onRespond({
        requestId: request.requestId,
        decision,
        ...(selectedAction ? { selectedAction } : {}),
        ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
      });
      setInstruction('');
      setSelectedAction('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="人工阻塞介入请求">
      <div className="modal-card" style={{ width: 'min(620px, 95vw)' }}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, color: '#b45309' }}>
            <AlertOctagon size={17} />
            <span>Agent 人工阻塞介入请求</span>
          </div>
          <span className="badge tone-amber mono">{request.requestId}</span>
        </div>

        <div className="modal-body">
          <div className="mono" style={{ fontSize: 11.5, color: '#5d5d66' }}>
            Task: {request.taskId} {request.branchId ? `· Branch: ${request.branchId}` : ''}
          </div>

          <div
            style={{
              background: '#fffbeb',
              border: '1px solid #fde68a',
              color: '#92400e',
              borderRadius: 8,
              padding: 12,
              fontSize: 13,
            }}
          >
            {request.reason}
          </div>

          {request.contextSummary && (
            <div style={{ fontSize: 12, color: '#5d5d66', whiteSpace: 'pre-wrap' }}>
              {request.contextSummary}
            </div>
          )}

          {request.suggestedActions.length > 0 && (
            <div>
              <label className="form-label">建议动作（点击选用）</label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {request.suggestedActions.map((act) => (
                  <button
                    key={act}
                    type="button"
                    className={`btn btn-sm ${selectedAction === act ? 'btn-primary' : ''}`}
                    onClick={() => {
                      setSelectedAction(act);
                      if (!instruction.trim()) setInstruction(act);
                    }}
                  >
                    {act}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="form-label">补充指令 / 覆盖策略（override_instruction）</label>
            <textarea
              className="textarea"
              rows={3}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder="输入给 Agent 的具体工程指导..."
            />
          </div>
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-danger"
            disabled={submitting}
            onClick={() => void submitDecision('abort')}
          >
            <XCircle size={13} />
            中止 (Abort)
          </button>
          <button
            type="button"
            className="btn"
            disabled={submitting}
            onClick={() => void submitDecision('resume')}
          >
            直接恢复 (Resume)
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={submitting || !instruction.trim()}
            onClick={() => void submitDecision('override_instruction')}
          >
            <CheckCircle2 size={13} />
            下发覆盖指令并继续
          </button>
        </div>
      </div>
    </div>
  );
}
