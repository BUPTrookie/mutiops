import fs from 'node:fs/promises';
import path from 'node:path';
import type { TaskCheckpoint, WorkflowEventEnvelope, OutboxEntry } from '@multiops/contracts';
import { projectLatestOutboxEntries } from './state-machine.js';

export interface TaskJournalResult {
  journalPath: string;
  written: boolean;
}

function payloadOf(entry: WorkflowEventEnvelope): Record<string, unknown> {
  return typeof entry.payload === 'object' && entry.payload !== null
    ? (entry.payload as Record<string, unknown>)
    : {};
}

/**
 * Project a deterministic, human-readable journal from persisted workflow facts.
 * It is never included in retrieval, prompts, candidates or the delivery bundle.
 */
export async function projectTaskJournal(input: {
  taskDir: string;
  taskId: string;
  operatorName: string;
  events: readonly WorkflowEventEnvelope[];
  outbox: readonly OutboxEntry[];
  checkpoint: TaskCheckpoint;
}): Promise<TaskJournalResult> {
  const journalPath = path.join(input.taskDir, `journal-${input.taskId}.md`);
  const lines: string[] = [
    `# Task Journal: ${input.taskId}`,
    '',
    `- Operator: ${input.operatorName}`,
    `- Final state: ${input.checkpoint.state}`,
    `- Stage revision: ${input.checkpoint.stageRevision}`,
    `- Rework attempt: ${input.checkpoint.reworkAttempt}`,
    `- Evals used: ${input.checkpoint.budgetUsage.evalsUsed}`,
    '',
  ];

  const rounds: string[] = [];
  const gates: string[] = [];
  const candidates = new Map<string, string>();
  const seenGates = new Set<string>();

  for (const event of input.events) {
    const payload = payloadOf(event);
    if (event.type === 'stage2.domain') {
      const kind = typeof payload['kind'] === 'string' ? payload['kind'] : 'event';
      const branchId =
        typeof payload['branchId'] === 'string' ? ` branch=${payload['branchId']}` : '';
      rounds.push(`- rev ${event.stageRevision}: ${kind}${branchId}`);
      if (kind === 'candidate.committed') {
        const candidateId =
          typeof payload['candidateId'] === 'string' ? payload['candidateId'] : 'unknown';
        const ref = typeof payload['candidateRef'] === 'string' ? payload['candidateRef'] : '';
        candidates.set(candidateId, ref);
      }
    } else if (event.type === 'stage3.gate_result') {
      const passed = payload['passed'] === true ? 'pass' : 'fail';
      const candidateRef =
        typeof payload['candidateRef'] === 'string' ? payload['candidateRef'] : 'unknown';
      const key = `rev${event.stageRevision}:${candidateRef}:${passed}`;
      if (!seenGates.has(key)) {
        seenGates.add(key);
        const failedGates = Array.isArray(payload['failedGates'])
          ? ` failedGates=${(payload['failedGates'] as unknown[]).join(',')}`
          : '';
        gates.push(`- rev ${event.stageRevision}: ${passed} candidate=${candidateRef}${failedGates}`);
      }
    } else if (event.type === 'budget.updated') {
      const used = payload['usedEvals'];
      if (typeof used === 'number') {
        gates.push(`- rev ${event.stageRevision}: budget used=${used}`);
      }
    }
  }

  const latestOutbox = projectLatestOutboxEntries(input.outbox);
  lines.push('## Rounds', '', ...(rounds.length > 0 ? rounds : ['- (no rounds recorded)']), '');
  lines.push('## Candidates', '');
  if (candidates.size === 0) {
    const best = input.checkpoint.bestCandidate;
    lines.push(best !== undefined ? `- ${best.candidateId}: ${best.candidateRef}` : '- (no candidate)');
  } else {
    for (const [candidateId, ref] of [...candidates].sort()) {
      lines.push(`- ${candidateId}: ${ref || '(ref missing)'}`);
    }
  }
  lines.push('', '## Gates & budget', '', ...(gates.length > 0 ? gates : ['- (no gate event)']), '');

  const evalRows = latestOutbox.filter((entry) => entry.actionType === 'eval.execute');
  lines.push('## Eval ledger', '');
  if (evalRows.length === 0) {
    lines.push('- (no eval.execute record)');
  } else {
    for (const entry of evalRows.sort((a, b) => a.entryId.localeCompare(b.entryId))) {
      const payload = entry.payload as { kind?: string; operationId?: string };
      lines.push(
        `- ${payload.operationId ?? entry.entryId} kind=${payload.kind ?? '?'} status=${entry.status}`,
      );
    }
  }
  lines.push('');

  await fs.mkdir(input.taskDir, { recursive: true });
  await fs.writeFile(journalPath, `${lines.join('\n').trimEnd()}\n`, 'utf8');
  return { journalPath, written: true };
}
