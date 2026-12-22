import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeWritableRecursive } from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createScriptedTestHarnessRegistry } from './helpers/scripted-harness-stub.js';
import { MultiOpsDaemonServer, RPC_METHODS } from '../src/index.js';

const tempDirs: string[] = [];
const servers: MultiOpsDaemonServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await makeWritableRecursive(path.join(dir, 'tasks')).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs = 20_000,
  intervalMs = 50,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return undefined;
}

interface SessionRecordLike {
  dispatchId: string;
  role: string;
  ownershipState: string;
  taskId?: string;
}

interface TaskSnapshotLike {
  checkpoint: { state: string; interruptedFromState?: string };
  isActive?: boolean;
}

describe('idle session chat control commands', () => {
  it('drives Stage 1 revision and freeze through idle session messages', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-chat-stage1-'));
    tempDirs.push(homeDir);
    const server = new MultiOpsDaemonServer({
      config: {
        homeDir,
        port: 0,
        toolchainMode: 'mock',
      },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    servers.push(server);
    const taskId = 'task-chat-stage1';

    await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement RmsNorm with fp16 input.',
      budgetLimit: { maxEvals: 4, maxBranchesK: 2, maxWallClockMs: 60_000 },
    });
    await server.invokeMethod(RPC_METHODS.TASK_STAGE1_RUN, { taskId });

    const draftPath = path.join(homeDir, 'tasks', taskId, 'stage1', 'draft.json');
    const initialDraft = await fs.readFile(draftPath, 'utf8');

    const listed = (await server.invokeMethod(RPC_METHODS.SESSION_LIST, { taskId })) as {
      sessions: SessionRecordLike[];
    };
    const stage1Session = listed.sessions.find(
      (s) => s.role === 'stage1_design' && s.ownershipState === 'managed_idle',
    );
    expect(stage1Session).toBeDefined();
    const dispatchId = stage1Session!.dispatchId;

    const revise = (await server.invokeMethod(RPC_METHODS.SESSION_SEND_MESSAGE, {
      taskId,
      dispatchId,
      message: '请补充输入形状与 fp16 精度约束说明',
    })) as { accepted: boolean; mode: string };
    expect(revise.accepted).toBe(true);
    expect(revise.mode).toBe('control_command');

    const revisedDraft = await waitFor(async () => {
      const text = await fs.readFile(draftPath, 'utf8').catch(() => initialDraft);
      const snap = (await server.invokeMethod(RPC_METHODS.TASK_GET, { taskId })) as TaskSnapshotLike;
      if (text !== initialDraft && snap.isActive === false) return text;
      return undefined;
    });
    expect(revisedDraft).toBeDefined();

    const freeze = (await server.invokeMethod(RPC_METHODS.SESSION_SEND_MESSAGE, {
      taskId,
      dispatchId,
      message: '冻结规格',
    })) as { mode: string };
    expect(freeze.mode).toBe('control_command');

    const snap = (await server.invokeMethod(RPC_METHODS.TASK_GET, { taskId })) as TaskSnapshotLike;
    expect(snap.checkpoint.state).toBe('S2_SPEC_FROZEN');

    const transcript = (await server.invokeMethod(RPC_METHODS.SESSION_GET_TRANSCRIPT, {
      taskId,
      dispatchId,
    })) as {
      entries: Array<{ kind: string; content: string; meta?: Record<string, unknown> }>;
    };
    expect(
      transcript.entries.some(
        (entry) => entry.kind === 'assistant_text' && entry.meta?.controlCommand === 'stage1.revise',
      ),
    ).toBe(true);
    expect(
      transcript.entries.some(
        (entry) => entry.kind === 'assistant_text' && entry.meta?.controlCommand === 'stage1.freeze',
      ),
    ).toBe(true);
  }, 60_000);

  it('pauses an active Stage 2 workflow on session abort (Esc) and resumes from chat', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-chat-pause-'));
    tempDirs.push(homeDir);
    const server = new MultiOpsDaemonServer({
      config: {
        homeDir,
        port: 0,
        toolchainMode: 'mock',
      },
      harnessRegistry: createScriptedTestHarnessRegistry({ stepDelayMs: 80 }),
    });
    servers.push(server);
    const taskId = 'task-chat-pause';

    await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement RmsNorm and verify pause/resume.',
      budgetLimit: { maxEvals: 4, maxBranchesK: 2, maxWallClockMs: 120_000 },
    });
    await server.invokeMethod(RPC_METHODS.TASK_STAGE1_RUN, { taskId });
    await server.invokeMethod(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId });
    const started = (await server.invokeMethod(RPC_METHODS.TASK_RUN, { taskId })) as {
      started: boolean;
    };
    expect(started.started).toBe(true);

    const runningSession = await waitFor(async () => {
      const listed = (await server.invokeMethod(RPC_METHODS.SESSION_LIST, { taskId })) as {
        sessions: SessionRecordLike[];
      };
      return listed.sessions.find(
        (s) =>
          s.ownershipState === 'managed_running' &&
          (s.role === 'stage2_leader' || s.role === 'stage2_subagent'),
      );
    });
    expect(runningSession).toBeDefined();

    const aborted = (await server.invokeMethod(RPC_METHODS.SESSION_ABORT, {
      dispatchId: runningSession!.dispatchId,
      reason: 'Esc pressed',
    })) as { aborted: boolean; session: SessionRecordLike };
    expect(aborted.aborted).toBe(true);
    expect(aborted.session.ownershipState).not.toBe('managed_running');

    const paused = await waitFor(async () => {
      const snap = (await server.invokeMethod(RPC_METHODS.TASK_GET, { taskId })) as TaskSnapshotLike;
      return snap.checkpoint.state === 'S4_INTERRUPTED' && snap.isActive === false
        ? snap
        : undefined;
    });
    expect(paused).toBeDefined();

    const resumed = (await server.invokeMethod(RPC_METHODS.SESSION_SEND_MESSAGE, {
      taskId,
      dispatchId: aborted.session.dispatchId,
      message: '继续',
    })) as { accepted: boolean; mode: string };
    expect(resumed.accepted).toBe(true);
    expect(resumed.mode).toBe('control_command');

    const resumedSnapshot = await waitFor(async () => {
      const snap = (await server.invokeMethod(RPC_METHODS.TASK_GET, { taskId })) as TaskSnapshotLike;
      return snap.checkpoint.state !== 'S4_INTERRUPTED' || snap.isActive === true
        ? snap
        : undefined;
    });
    expect(resumedSnapshot).toBeDefined();

    await server.invokeMethod(RPC_METHODS.TASK_INTERRUPT, {
      taskId,
      reason: 'Cleanup test run',
    });
    await waitFor(async () => {
      const snap = (await server.invokeMethod(RPC_METHODS.TASK_GET, { taskId })) as TaskSnapshotLike;
      return snap.isActive === false ? snap : undefined;
    });
  }, 90_000);
});
