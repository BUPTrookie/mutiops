import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TaskCheckpoint } from '@multiops/contracts';
import { makeWritableRecursive } from '@multiops/workspace-manager';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createScriptedTestHarnessRegistry } from './helpers/scripted-harness-stub.js';
import { MultiOpsDaemonServer, RPC_METHODS } from '../src/index.js';

const tempDirs: string[] = [];
const servers: MultiOpsDaemonServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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
  timeoutMs = 6_000,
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

describe('coordinator briefings stay off the RPC critical path', () => {
  it('task.interrupt returns promptly even when briefing generation is slow', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-brief-'));
    tempDirs.push(homeDir);
    const server = new MultiOpsDaemonServer({
      config: { homeDir, port: 0 },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    servers.push(server);

    const original = server.coordinatorReporter.handleLifecycleTransition.bind(
      server.coordinatorReporter,
    );
    const spy = vi
      .spyOn(server.coordinatorReporter, 'handleLifecycleTransition')
      .mockImplementation(async (taskId, toState, payload, opts) => {
        if (toState === 'S4_INTERRUPTED') {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
        return original(taskId, toState, payload, opts);
      });

    await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-slow-briefing',
      operatorName: 'VectorAdd',
      requirementPrompt: 'Interrupt must not wait for coordinator briefing generation',
    });

    const startedAt = Date.now();
    const res = (await server.invokeMethod(RPC_METHODS.TASK_INTERRUPT, {
      taskId: 'task-slow-briefing',
      reason: 'Quick interrupt check',
    })) as { checkpoint: TaskCheckpoint };
    const elapsedMs = Date.now() - startedAt;

    expect(res.checkpoint.state).toBe('S4_INTERRUPTED');
    expect(res.checkpoint.interruptedFromState).toBe('S1_SPEC_DESIGNING');
    expect(elapsedMs).toBeLessThan(1_500);

    const briefing = await waitFor(async () => {
      const listed = (await server.invokeMethod(RPC_METHODS.COORDINATOR_LIST_BRIEFINGS, {
        taskId: 'task-slow-briefing',
      })) as { briefings: Array<{ kind: string; triggerState: string }> };
      return listed.briefings.find(
        (b) => b.kind === 'anomaly_alert' && b.triggerState === 'S4_INTERRUPTED',
      );
    });
    expect(spy).toHaveBeenCalled();
    expect(briefing).toBeDefined();
  }, 30_000);

  it('task.stage1.run responds without waiting for the draft-ready briefing', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-brief-s1-'));
    tempDirs.push(homeDir);
    const server = new MultiOpsDaemonServer({
      config: { homeDir, port: 0 },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    servers.push(server);

    const original = server.coordinatorReporter.handleStage1DraftReady.bind(
      server.coordinatorReporter,
    );
    const spy = vi
      .spyOn(server.coordinatorReporter, 'handleStage1DraftReady')
      .mockImplementation(async (taskId, opts) => {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return original(taskId, opts);
      });

    await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-slow-draft-briefing',
      operatorName: 'VectorAdd',
      requirementPrompt: 'Stage 1 RPC must not wait for the draft-ready briefing',
    });

    const startedAt = Date.now();
    await server.invokeMethod(RPC_METHODS.TASK_STAGE1_RUN, {
      taskId: 'task-slow-draft-briefing',
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1_500);

    const briefing = await waitFor(async () => {
      const listed = (await server.invokeMethod(RPC_METHODS.COORDINATOR_LIST_BRIEFINGS, {
        taskId: 'task-slow-draft-briefing',
      })) as { briefings: Array<{ triggerState: string }> };
      return listed.briefings.find((b) => b.triggerState === 'S1_SPEC_DESIGNING');
    });
    expect(spy).toHaveBeenCalled();
    expect(briefing).toBeDefined();
  }, 30_000);
});
