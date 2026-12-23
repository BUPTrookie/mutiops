import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SshRemoteCannToolchainRunner } from '@multiops/ascend-toolchain';
import type { CoordinatorBriefing, TaskMeta, WorkflowEventEnvelope } from '@multiops/contracts';
import type { Stage2StrategyPlugin } from '@multiops/stage2-spi';
import type { TaskAwareHarnessRegistry } from '@multiops/workflow-engine';
import { createDefaultStage2Registry } from '@multiops/stage2-strategies';
import { makeWritableRecursive, readJsonFile, Stage2GitWorkspace } from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createScriptedTestHarnessRegistry } from './helpers/scripted-harness-stub.js';
import WebSocket from 'ws';
import {
  JSON_RPC_ERROR_CODES,
  buildEnvironmentFingerprint,
  createToolchainPortFromConfig,
  getDefaultDaemonConfig,
  getStage2FileDiff,
  loadDaemonConfig,
  MultiOpsDaemonServer,
  NOTIFICATION_METHODS,
  PathContainmentError,
  resolveContainedTaskPath,
  RPC_METHODS,
  runBenchmarkSuite,
  runCli,
  saveDaemonConfig,
  startDaemonServer,
  type BenchmarkReport,
  type DaemonNotification,
  type SessionTranscriptEntry,
} from '../src/index.js';

interface WsRpcClient {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  notifications: DaemonNotification[];
  waitForNotification(
    predicate: (n: DaemonNotification) => boolean,
    timeoutMs?: number,
  ): Promise<DaemonNotification>;
  close(): Promise<void>;
}

async function connectWsRpcClient(wsUrl: string): Promise<WsRpcClient> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  const notifications: DaemonNotification[] = [];
  const waiters: Array<{
    predicate: (n: DaemonNotification) => boolean;
    resolve: (n: DaemonNotification) => void;
  }> = [];

  ws.on('message', (data) => {
    const raw = JSON.parse(typeof data === 'string' ? data : data.toString('utf8')) as Record<
      string,
      unknown
    >;
    if ('id' in raw && raw.id !== undefined && raw.id !== null) {
      const id = raw.id as number;
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        if ('error' in raw && raw.error) {
          const errObj = raw.error as { code?: number; message?: string };
          entry.reject(new Error(`RPC error (${errObj.code}): ${errObj.message}`));
        } else {
          entry.resolve(raw.result);
        }
      }
      return;
    }

    if ('method' in raw && typeof raw.method === 'string') {
      const notif = raw as unknown as DaemonNotification;
      notifications.push(notif);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]!;
        if (w.predicate(notif)) {
          waiters.splice(i, 1);
          w.resolve(notif);
        }
      }
    }
  });

  return {
    notifications,
    call<T = unknown>(method: string, params?: unknown): Promise<T> {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: resolve as (val: unknown) => void,
          reject,
        });
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        );
      });
    },
    waitForNotification(
      predicate: (n: DaemonNotification) => boolean,
      timeoutMs = 15_000,
    ): Promise<DaemonNotification> {
      const existing = notifications.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise<DaemonNotification>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS notification`));
        }, timeoutMs);
        const wrappedResolve = (n: DaemonNotification) => {
          clearTimeout(timer);
          resolve(n);
        };
        waiters.push({ predicate, resolve: wrappedResolve });
      });
    },
    async close(): Promise<void> {
      if (ws.readyState === WebSocket.CLOSED) {
        return;
      }
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
}

async function waitForBriefings(
  client: WsRpcClient,
  taskId: string,
  predicate: (briefings: CoordinatorBriefing[]) => boolean,
  timeoutMs = 5_000,
): Promise<CoordinatorBriefing[]> {
  const deadline = Date.now() + timeoutMs;
  let latest: CoordinatorBriefing[] = [];
  while (Date.now() < deadline) {
    const res = await client.call<{ briefings: CoordinatorBriefing[] }>(
      RPC_METHODS.COORDINATOR_LIST_BRIEFINGS,
      { taskId },
    );
    latest = res.briefings;
    if (predicate(latest)) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return latest;
}

interface TaskListEntry {
  taskId: string;
  state: string;
  isActive: boolean;
}

/**
 * `state.transitioned` is appended to `events.jsonl` and published on the WS before
 * `checkpoint.json` (the materialized projection `task.list` reads) is flushed, so a single
 * read right after the notification can legitimately still show the previous state under
 * parallel test load. Poll the list with a bound instead of asserting one snapshot.
 */
async function waitForTaskState(
  client: WsRpcClient,
  taskId: string,
  expectedState: string,
  timeoutMs = 5_000,
): Promise<TaskListEntry[]> {
  const deadline = Date.now() + timeoutMs;
  let latest: TaskListEntry[] = [];
  for (;;) {
    const res = await client.call<{ tasks: TaskListEntry[] }>(RPC_METHODS.TASK_LIST);
    latest = res.tasks;
    if (latest.some((task) => task.taskId === taskId && task.state === expectedState)) {
      return latest;
    }
    if (Date.now() >= deadline) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function unlockFrozenDirsUnder(homeDir: string): Promise<void> {
  const tasksDir = path.join(homeDir, 'tasks');
  try {
    const entries = await fs.readdir(tasksDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await makeWritableRecursive(path.join(tasksDir, entry.name, 'frozen')).catch(() => undefined);
      }
    }
  } catch {
    // Ignore if tasks dir doesn't exist
  }
}

describe('@multiops/daemon E2E HTTP + WS + Benchmark', () => {
  const cleanupDirs: string[] = [];
  const serversToClose: MultiOpsDaemonServer[] = [];

  afterEach(async () => {
    for (const srv of serversToClose.splice(0)) {
      await srv.close().catch(() => undefined);
    }
    for (const dir of cleanupDirs.splice(0)) {
      await unlockFrozenDirsUnder(dir);
      await unlockFrozenDirsUnder(path.join(dir, '.multiops'));
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('persists and loads ~/.multiops/config.json with custom profiles', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-cfg-'));
    cleanupDirs.push(tmpRoot);

    const homeDir = path.join(tmpRoot, '.multiops');
    const savedPath = await saveDaemonConfig({
      homeDir,
      host: '127.0.0.1',
      port: 4321,
      toolchainMode: 'mock',
      npuDeviceIds: [0, 1],
      customProfiles: [
        {
          profileId: 'my-custom-acp',
          displayName: 'My Custom ACP CLI',
          protocolDriver: 'acp',
          executable: 'my-agent',
          fixedArgs: ['--acp'],
          blockedArgs: ['--acp'],
        },
      ],
    });

    expect(savedPath).toBe(path.join(homeDir, 'config.json'));
    const loaded = await loadDaemonConfig(homeDir);
    expect(loaded.port).toBe(4321);
    expect(loaded.npuDeviceIds).toEqual([0, 1]);
    expect(loaded).not.toHaveProperty('demoMode');
    expect(loaded.customProfiles).toHaveLength(1);
    expect(loaded.customProfiles[0]!.profileId).toBe('my-custom-acp');
  });

  it('keeps a task in task.list when a checkpoint read fails transiently', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-list-'));
    cleanupDirs.push(tmpRoot);

    const { server } = await startDaemonServer({
      config: {
        homeDir: path.join(tmpRoot, '.multiops'),
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      },
    });
    serversToClose.push(server);

    await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-list-transient',
      operatorName: 'RmsNorm',
      requirementPrompt: 'Checkpoint read collides once with an atomic rewrite.',
    });

    // Simulate the Windows atomic-rename/read collision (`EBUSY`) on the first projection read.
    const store = server.workspaceManager;
    const originalLoadCheckpoint = store.loadCheckpoint.bind(store);
    let injected = 0;
    store.loadCheckpoint = async (taskId: string) => {
      if (taskId === 'task-list-transient' && injected === 0) {
        injected += 1;
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return originalLoadCheckpoint(taskId);
    };

    try {
      const listed = await server.invokeMethod<{ tasks: TaskListEntry[] }>(RPC_METHODS.TASK_LIST);
      // Without the bounded read retry the row would silently disappear from `task.list`.
      expect(injected).toBe(1);
      expect(listed.tasks.find((task) => task.taskId === 'task-list-transient')?.state).toBe(
        'S1_SPEC_DESIGNING',
      );
    } finally {
      store.loadCheckpoint = originalLoadCheckpoint;
    }
  });

  it('serves HTTP /health & /rpc and drives full Stage 1 -> 2 -> 3 lifecycle over real WS with branches, diff, delivery export, RAG writeback, and session handoff', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-e2e-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');
    const exportDir = path.join(tmpRoot, 'exported-delivery');

    const { server, address } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
        customProfiles: [
          {
            profileId: 'custom-team-cli',
            displayName: 'Team Custom CLI',
            protocolDriver: 'jsonl-cli',
            executable: 'team-agent',
            fixedArgs: ['--jsonl'],
            blockedArgs: ['--jsonl'],
          },
        ],
      },
      harnessRegistry: createScriptedTestHarnessRegistry({
        customProfiles: [
          {
            profileId: 'custom-team-cli',
            displayName: 'Team Custom CLI',
            protocolDriver: 'jsonl-cli',
            executable: 'team-agent',
            fixedArgs: ['--jsonl'],
            blockedArgs: ['--jsonl'],
          },
        ],
      }),
    });
    serversToClose.push(server);

    // 1. Verify GET /health
    const healthRes = await fetch(`${address.httpUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      status: string;
      toolchainMode: string;
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.status).toBe('ready');
    expect(healthJson).not.toHaveProperty('demoMode');
    expect(healthJson.toolchainMode).toBe('mock');

    // 2. Verify POST /rpc (system.info returns 16 built-in presets + custom profile, strategies, NPU pool)
    const infoRpcRes = await fetch(`${address.httpUrl}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: RPC_METHODS.SYSTEM_INFO,
      }),
    });
    expect(infoRpcRes.status).toBe(200);
    const infoBody = (await infoRpcRes.json()) as {
      result: {
        npuPool: { totalDevices: number; freeDeviceIds: number[] };
        stage2Strategies: Array<{ id: string; execution?: { parallelBranches: boolean } }>;
        harnessPresets: Array<{ profileId: string }>;
        ragStats: { enabled: boolean; collections: Record<string, number> };
        stageSkills: Array<{ id: string; stages: string[] }>;
      };
    };
    expect(infoBody.result).not.toHaveProperty('demoMode');
    expect(infoBody.result.npuPool.totalDevices).toBe(1);
    expect(infoBody.result.npuPool.freeDeviceIds).toEqual([0]);
    expect(infoBody.result.stage2Strategies.map((s) => s.id)).toEqual([
      'leader-subagent-dual-loop',
      'forge-ascend-loop',
    ]);
    // 16 built-in presets + 1 custom profile = 17
    expect(infoBody.result.harnessPresets.length).toBeGreaterThanOrEqual(17);
    expect(infoBody.result.harnessPresets.some((p) => p.profileId === 'custom-team-cli')).toBe(
      true,
    );
    expect(infoBody.result.ragStats.collections['cann_static_specs']).toBeGreaterThan(0);
    expect(
      infoBody.result.stage2Strategies.find((s) => s.id === 'forge-ascend-loop')?.execution
        ?.parallelBranches,
    ).toBe(false);
    expect(infoBody.result.stageSkills.map((s) => s.id)).toEqual(
      expect.arrayContaining([
        'ascend-stage1-spec',
        'ascend-stage2-kernel',
        'ascend-stage3-audit',
      ]),
    );

    // 3. Connect real WebSocket client
    const client = await connectWsRpcClient(address.wsUrl);
    try {
      const liveSkillDir = path.join(homeDir, 'skills', 'stage1', 'live-skill');
      await fs.mkdir(liveSkillDir, { recursive: true });
      await fs.writeFile(
        path.join(liveSkillDir, 'SKILL.md'),
        '---\nname: live-skill\ndescription: Hot-added skill\n---\n\n# live\n',
        'utf8',
      );
      const refreshedInfo = await client.call<{
        stageSkills: Array<{ id: string }>;
      }>(RPC_METHODS.SYSTEM_INFO);
      expect(refreshedInfo.stageSkills.map((s) => s.id)).toContain('live-skill');

      // Create task
      const created = await client.call<{
        taskId: string;
        checkpoint: { state: string; lastSeq: number };
      }>(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-ws-rmsnorm',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Implement FP16 RmsNorm with non-divisible tail handling.',
        stagnationWindowW: 2,
      });
      expect(created.taskId).toBe('task-ws-rmsnorm');
      expect(created.checkpoint.state).toBe('S1_SPEC_DESIGNING');

      const defaultMeta = await client.call<{
        meta: { config: { enableStageSkills?: boolean } };
      }>(RPC_METHODS.TASK_GET, { taskId: 'task-ws-rmsnorm' });
      expect(defaultMeta.meta.config.enableStageSkills).toBe(true);

      await expect(
        client.call(RPC_METHODS.TASK_CREATE, {
          taskId: 'task-ws-wrong-option',
          operatorName: 'RmsNorm',
          requirementPrompt: 'Invalid option probe.',
          strategyOptions: { wrongOpt: true },
        }),
      ).rejects.toBeTruthy();

      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-ws-nested-options',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Nested option materialization probe.',
        strategyOptions: {
          enableRag: false,
          enableOuterLoop: false,
          stagnationWindowW: 9,
        },
      });
      const nestedMeta = await client.call<{
        meta: {
          config: {
            enableRag: boolean;
            enableOuterLoop: boolean;
            stagnationWindowW: number;
            strategyOptions?: Record<string, unknown>;
          };
        };
      }>(RPC_METHODS.TASK_GET, { taskId: 'task-ws-nested-options' });
      expect(nestedMeta.meta.config.enableRag).toBe(false);
      expect(nestedMeta.meta.config.enableOuterLoop).toBe(false);
      expect(nestedMeta.meta.config.stagnationWindowW).toBe(9);
      expect(nestedMeta.meta.config.strategyOptions).toMatchObject({
        enableRag: false,
        enableOuterLoop: false,
        stagnationWindowW: 9,
      });

      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-ws-skills-off',
        operatorName: 'VectorAdd',
        requirementPrompt: 'Add vectors without stage skills.',
        enableStageSkills: false,
        stageSkills: { stage1: [] },
        skillLibraryDir: path.join(tmpRoot, 'task-skills'),
      });
      const offMeta = await client.call<{
        meta: {
          config: {
            enableStageSkills?: boolean;
            stageSkills?: { stage1?: string[] };
            skillLibraryDir?: string;
          };
        };
      }>(RPC_METHODS.TASK_GET, { taskId: 'task-ws-skills-off' });
      expect(offMeta.meta.config.enableStageSkills).toBe(false);
      expect(offMeta.meta.config.stageSkills?.stage1).toEqual([]);
      expect(offMeta.meta.config.skillLibraryDir).toBe(path.join(tmpRoot, 'task-skills'));

      // Subscribe from afterSeq=0 -> receives historical task.created and all live events
      const subAck = await client.call<{ subscribed: boolean }>(RPC_METHODS.SUBSCRIBE_TASK, {
        taskId: 'task-ws-rmsnorm',
        afterSeq: 0,
      });
      expect(subAck.subscribed).toBe(true);

      await client.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
          n.params.envelope.type === 'task.created',
      );

      // Run Stage 1 & revise once & freeze
      const stage1Res = await client.call<{
        draft: {
          specContract: { operatorName: string };
          testCases: { cases: Array<{ category: string }> };
        };
      }>(RPC_METHODS.TASK_STAGE1_RUN, {
        taskId: 'task-ws-rmsnorm',
      });
      expect(stage1Res.draft.specContract.operatorName).toBe('RmsNorm');
      expect(stage1Res.draft.testCases.cases.some((c) => c.category === 'tail')).toBe(true);

      const revisedRes = await client.call<{
        draft: { rationale: string };
      }>(RPC_METHODS.TASK_STAGE1_REVISE, {
        taskId: 'task-ws-rmsnorm',
        feedback: 'Ensure tail_33x4099 covers 32B unaligned tail.',
      });
      expect(revisedRes.draft.rationale).toContain('32B unaligned tail');

      const freezeRes = await client.call<{
        manifestSha256: string;
        checkpoint: { state: string };
      }>(RPC_METHODS.TASK_STAGE1_FREEZE, {
        taskId: 'task-ws-rmsnorm',
      });
      expect(freezeRes.checkpoint.state).toBe('S2_SPEC_FROZEN');
      expect(freezeRes.manifestSha256.length).toBe(64);

      // Start asynchronous Stage 2 -> Stage 3 execution
      const runRes = await client.call<{ started: boolean; state: string }>(RPC_METHODS.TASK_RUN, {
        taskId: 'task-ws-rmsnorm',
      });
      expect(runRes.started).toBe(true);

      // Wait for real-time S7_DELIVERED transition notification over WS
      await client.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
          n.params.envelope.type === 'state.transitioned' &&
          (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
        20_000,
      );

      // Verify monotonic gap-free WS event sequence matches task.events
      const wsEvents: WorkflowEventEnvelope[] = client.notifications
        .filter((n) => n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW)
        .map((n) => n.params.envelope);
      for (let i = 1; i < wsEvents.length; i += 1) {
        expect(wsEvents[i]!.seq).toBeGreaterThan(wsEvents[i - 1]!.seq);
      }

      const polledEvents = await client.call<{
        events: WorkflowEventEnvelope[];
        lastSeq: number;
      }>(RPC_METHODS.TASK_EVENTS, {
        taskId: 'task-ws-rmsnorm',
        afterSeq: 0,
      });
      expect(polledEvents.events.length).toBe(wsEvents.length);

      // Verify task.list reaches the notified state (the checkpoint projection lags the event
      // by one atomic write, so poll instead of asserting the first snapshot).
      const taskList = await waitForTaskState(client, 'task-ws-rmsnorm', 'S7_DELIVERED');
      const listed = taskList.find((task) => task.taskId === 'task-ws-rmsnorm');
      expect(listed?.state).toBe('S7_DELIVERED');

      const taskGet = await client.call<{
        checkpoint: { state: string; bestCandidate?: { branchId: string } };
        stage1Draft?: unknown;
        frozenSpec?: unknown;
        deliveryReport?: { semanticAudit: { verdict: string } };
      }>(RPC_METHODS.TASK_GET, { taskId: 'task-ws-rmsnorm' });
      expect(taskGet.checkpoint.state).toBe('S7_DELIVERED');
      expect(taskGet.checkpoint.bestCandidate?.branchId).toBe('arch-1');
      expect(taskGet.stage1Draft).toBeDefined();
      expect(taskGet.frozenSpec).toBeDefined();
      expect(taskGet.deliveryReport?.semanticAudit.verdict).toBe('pass');

      // 4. Verify Stage 2 branches & diff & strategy state
      const branchesRes = await client.call<{
        branches: Array<{
          branchId: string;
          candidates: Array<{ candidateId: string; candidateRef: string }>;
        }>;
      }>(RPC_METHODS.TASK_STAGE2_BRANCHES, { taskId: 'task-ws-rmsnorm' });
      const arch0 = branchesRes.branches.find((b) => b.branchId === 'arch-0');
      const arch1 = branchesRes.branches.find((b) => b.branchId === 'arch-1');
      expect(arch0).toBeDefined();
      expect(arch1).toBeDefined();
      expect(arch0!.candidates.length).toBeGreaterThanOrEqual(1);
      expect(arch1!.candidates.length).toBeGreaterThanOrEqual(1);

      const diffRes = await client.call<{
        patch: string;
        filesChanged: string[];
        insertions: number;
      }>(RPC_METHODS.TASK_STAGE2_DIFF, {
        taskId: 'task-ws-rmsnorm',
        baseRef: arch0!.candidates[0]!.candidateRef,
        targetRef: arch1!.candidates[arch1!.candidates.length - 1]!.candidateRef,
      });
      expect(diffRes.patch).toContain('OPT: ARCH_REFACTOR');
      expect(diffRes.patch).toContain('OPT: TILING_ALIGN');
      expect(diffRes.insertions).toBeGreaterThan(0);

      const stateRes = await client.call<{
        strategyState?: { activeBranchId?: string };
        trajectoryEvents: WorkflowEventEnvelope[];
      }>(RPC_METHODS.TASK_STAGE2_STATE, { taskId: 'task-ws-rmsnorm' });
      expect(stateRes.strategyState?.activeBranchId).toBe('arch-1');
      expect(stateRes.trajectoryEvents.length).toBeGreaterThan(0);

      // 5. Verify delivery inspect & export
      const inspectRes = await client.call<{
        exists: boolean;
        report?: { roofline: { speedup: number }; accuracy: { passed: boolean } };
        files: Array<{ relPath: string }>;
      }>(RPC_METHODS.TASK_DELIVERY_INSPECT, { taskId: 'task-ws-rmsnorm' });
      expect(inspectRes.exists).toBe(true);
      expect(inspectRes.report?.accuracy.passed).toBe(true);
      expect(inspectRes.report?.roofline.speedup).toBeGreaterThanOrEqual(1);
      expect(inspectRes.files.some((f) => f.relPath === 'verification_report.json')).toBe(true);
      expect(inspectRes.files.some((f) => f.relPath.includes('.git'))).toBe(false);

      const exportRes = await client.call<{
        exportedDir: string;
        fileCount: number;
        files: string[];
      }>(RPC_METHODS.TASK_DELIVERY_EXPORT, {
        taskId: 'task-ws-rmsnorm',
        targetDir: exportDir,
      });
      expect(exportRes.fileCount).toBe(inspectRes.files.length);
      const exportedReport = await readJsonFile<{ operatorName: string }>(
        path.join(exportDir, 'verification_report.json'),
      );
      expect(exportedReport.operatorName).toBe('RmsNorm');

      // 6. Verify RAG query hits written-back refactor experience and anti-pattern
      const ragRefactorRes = await client.call<{
        refactorCases: Array<{ id: string; operatorCategory: string; refactorAction: string; taskId?: string }>;
      }>(RPC_METHODS.RAG_QUERY, {
        kind: 'refactor_cases',
        queryText: 'RmsNorm outer-loop arch-1 refactor',
        operatorCategory: 'normalization',
        topK: 5,
      });
      expect(ragRefactorRes.refactorCases.length).toBeGreaterThan(0);
      expect(
        ragRefactorRes.refactorCases.some((c) => c.taskId === 'task-ws-rmsnorm'),
      ).toBe(true);

      const ragAntiRes = await client.call<{
        snippets: Array<{ id: string; collection: string; content: string }>;
      }>(RPC_METHODS.RAG_QUERY, {
        kind: 'anti_patterns',
        queryText: 'double-golden non_divisible_tail',
        topK: 5,
      });
      expect(ragAntiRes.snippets.length).toBeGreaterThan(0);

      // 7. Verify Coordinator Agent milestone briefings, on-demand Q&A, and coordinator session tracking
      const briefings = await waitForBriefings(
        client,
        'task-ws-rmsnorm',
        (list) =>
          list.length >= 4 &&
          list.some((b) => b.triggerState === 'S1_SPEC_DESIGNING') &&
          list.some((b) => b.triggerState === 'S2_SPEC_FROZEN') &&
          list.some(
            (b) => b.triggerState === 'S3_SELF_ITERATING' && b.kind === 'milestone_report',
          ) &&
          list.some((b) => b.triggerState === 'S7_DELIVERED'),
      );
      expect(briefings.length).toBeGreaterThanOrEqual(4);
      expect(briefings.some((b) => b.triggerState === 'S1_SPEC_DESIGNING')).toBe(true);
      expect(briefings.some((b) => b.triggerState === 'S2_SPEC_FROZEN')).toBe(true);
      expect(
        briefings.some(
          (b) => b.triggerState === 'S3_SELF_ITERATING' && b.kind === 'milestone_report',
        ),
      ).toBe(true);
      expect(briefings.some((b) => b.triggerState === 'S7_DELIVERED')).toBe(true);
      expect(briefings.every((b) => b.generatedBy === 'coordinator_harness')).toBe(true);

      const coordNotifs = client.notifications.filter(
        (n) => n.method === NOTIFICATION_METHODS.COORDINATOR_BRIEFING,
      );
      expect(coordNotifs.length).toBeGreaterThanOrEqual(briefings.length);

      const qaRes = await client.call<{
        briefing: CoordinatorBriefing;
      }>(RPC_METHODS.COORDINATOR_REQUEST_BRIEFING, {
        taskId: 'task-ws-rmsnorm',
        question: '目前性能瓶颈和最终提速多少？',
      });
      expect(qaRes.briefing.kind).toBe('user_qa_reply');
      expect(qaRes.briefing.userQuestion).toBe('目前性能瓶颈和最终提速多少？');
      expect(qaRes.briefing.generatedBy).toBe('coordinator_harness');
      expect(qaRes.briefing.summaryMarkdown).toMatch(/加速|提速|x/);

      const afterQaBriefings = await client.call<{
        briefings: CoordinatorBriefing[];
      }>(RPC_METHODS.COORDINATOR_LIST_BRIEFINGS, { taskId: 'task-ws-rmsnorm' });
      expect(afterQaBriefings.briefings.length).toBe(briefings.length + 1);
      expect(
        afterQaBriefings.briefings.some((b) => b.briefingId === qaRes.briefing.briefingId),
      ).toBe(true);

      const qaEvents = await client.call<{
        events: WorkflowEventEnvelope[];
      }>(RPC_METHODS.TASK_EVENTS, { taskId: 'task-ws-rmsnorm', afterSeq: 0 });
      expect(
        qaEvents.events.some(
          (e) =>
            e.type === 'coordinator.briefing' &&
            (e.payload as CoordinatorBriefing).briefingId === qaRes.briefing.briefingId,
        ),
      ).toBe(true);

      // 8. Verify session.list -> session.handoffToUser -> session.reclaimFromUser
      const sessListRes = await client.call<{
        sessions: Array<{
          dispatchId: string;
          role: string;
          presetId: string;
          providerSessionId?: string;
          nativeResumeCommand?: string;
          ownershipState: string;
        }>;
      }>(RPC_METHODS.SESSION_LIST, { taskId: 'task-ws-rmsnorm' });

      const coordinatorSession = sessListRes.sessions.find((s) => s.role === 'coordinator');
      expect(coordinatorSession).toBeDefined();
      expect(coordinatorSession!.presetId).toBe('claude-code');
      expect(coordinatorSession!.providerSessionId).toMatch(/^sess_coord_/);
      expect(coordinatorSession!.nativeResumeCommand).toContain('--resume');

      const qoderSession = sessListRes.sessions.find(
        (s) => s.presetId === 'qoder' && Boolean(s.nativeResumeCommand),
      );
      expect(qoderSession).toBeDefined();
      expect(qoderSession!.providerSessionId).toMatch(/^sess_qoder_/);
      expect(qoderSession!.nativeResumeCommand).toContain('--resume');
      expect(qoderSession!.ownershipState).toBe('managed_idle');

      const handoffRes = await client.call<{
        session: { ownershipState: string };
        nativeResumeCommand?: string;
        workingDirectory: string;
      }>(RPC_METHODS.SESSION_HANDOFF_TO_USER, {
        dispatchId: qoderSession!.dispatchId,
      });
      expect(handoffRes.session.ownershipState).toBe('handed_off_to_user');
      expect(handoffRes.nativeResumeCommand).toBe(qoderSession!.nativeResumeCommand);
      expect(handoffRes.workingDirectory).toContain('task-ws-rmsnorm');

      const reclaimRes = await client.call<{
        session: { ownershipState: string };
      }>(RPC_METHODS.SESSION_RECLAIM_FROM_USER, {
        dispatchId: qoderSession!.dispatchId,
      });
      expect(reclaimRes.session.ownershipState).toBe('managed_idle');

      // Unsubscribe cleanly
      const unsubRes = await client.call<{ unsubscribed: boolean }>(
        RPC_METHODS.UNSUBSCRIBE_TASK,
        { taskId: 'task-ws-rmsnorm' },
      );
      expect(unsubRes.unsubscribed).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('supports human.respondAssistance for blocked Stage 2 strategies and live steering over WS', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-hitl-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');

    const strategyRegistry = createDefaultStage2Registry();
    const hitlPlugin: Stage2StrategyPlugin = {
      id: 'hitl-test-strategy',
      displayName: 'HITL Test Strategy',
      version: '0.1.0',
      capabilities: {
        supportsReworkResume: false,
        supportsMultiBranch: false,
        supportsLiveSteering: true,
        supportsCheckpointResume: false,
        supportsRagToggle: false,
        supportsOuterLoopToggle: false,
      },
      async onHumanSteering() {
        // Accepted
      },
      async execute(ctx) {
        const branch = await ctx.workspace.createBranch('arch-0');
        await ctx.toolchain.initOperatorProject(branch.branchId);
        const resp = await ctx.state.requestHumanAssistance({
          requestId: `req-${ctx.taskId}-r${ctx.stageRevision}-1`,
          branchId: branch.branchId,
          reason: 'Clarify tail padding policy before kernel build',
          suggestedActions: ['Zero-pad tail', 'Use masked vector store'],
        });
        if (resp.decision === 'abort') {
          return {
            kind: 'blocked_needs_human',
            reason: 'Aborted by human',
            suggestedActions: [],
          };
        }
        await ctx.toolchain.build(branch.branchId);
        await ctx.toolchain.verifyAccuracyAndMemory(branch.branchId);
        const prof = await ctx.toolchain.benchmarkAndProfile(branch.branchId);
        const snap = await ctx.workspace.commitCandidate(branch.branchId, {
          summary: `Resolved with instruction: ${resp.instruction ?? resp.decision}`,
          metrics: {
            accuracyPassed: true,
            sanitizerZeroError: true,
            medianLatencyUs: prof.medianLatencyUs,
            speedupVsBase: prof.speedupVsBase,
            gainVsFirst: prof.gainVsFirst,
            etaHw: prof.etaHw,
          },
        });
        return {
          kind: 'candidate_ready',
          candidateId: snap.candidateId,
          branchId: snap.branchId,
          candidateRef: snap.candidateRef,
          metricsSummary: snap.metrics!,
        };
      },
    };
    strategyRegistry.register(hitlPlugin);

    const { server, address } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
      },
      harnessRegistry: createScriptedTestHarnessRegistry(),
      strategyRegistry,
    });
    serversToClose.push(server);

    const client = await connectWsRpcClient(address.wsUrl);
    try {
      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-hitl',
        operatorName: 'Softmax',
        requirementPrompt: 'Implement Softmax with HITL check',
        stage2StrategyId: 'hitl-test-strategy',
      });
      await client.call(RPC_METHODS.SUBSCRIBE_TASK, { taskId: 'task-hitl', afterSeq: 0 });
      await client.call(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-hitl' });
      await client.call(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId: 'task-hitl' });

      await client.call(RPC_METHODS.TASK_RUN, { taskId: 'task-hitl' });

      const assistNotif = await client.waitForNotification(
        (n) => n.method === NOTIFICATION_METHODS.EVENT_ASSISTANCE_REQUESTED,
      );
      expect(assistNotif.method).toBe(NOTIFICATION_METHODS.EVENT_ASSISTANCE_REQUESTED);
      const reqPayload = (
        assistNotif as Extract<
          DaemonNotification,
          { method: typeof NOTIFICATION_METHODS.EVENT_ASSISTANCE_REQUESTED }
        >
      ).params;
      expect(reqPayload.taskId).toBe('task-hitl');

      const steerRes = await client.call<{ delivered: boolean }>(RPC_METHODS.TASK_STEER, {
        taskId: 'task-hitl',
        instruction: 'Use masked vector store for non-divisible tail',
      });
      expect(steerRes.delivered).toBe(true);

      const respondRes = await client.call<{ accepted: boolean }>(
        RPC_METHODS.HUMAN_RESPOND_ASSISTANCE,
        {
          requestId: reqPayload.requestId,
          decision: 'override_instruction',
          instruction: 'Use masked vector store',
        },
      );
      expect(respondRes.accepted).toBe(true);

      await client.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
          n.params.envelope.type === 'state.transitioned' &&
          (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
      );
    } finally {
      await client.close();
    }
  });

  it('runs batch benchmark suite comparing enableOuterLoop=true vs enableOuterLoop=false and writes JSON + Markdown reports (plus CLI)', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-bench-'));
    cleanupDirs.push(tmpRoot);

    const suitePath = path.join(tmpRoot, 'suite.json');
    await fs.writeFile(
      suitePath,
      JSON.stringify(
        {
          suiteName: 'NPUKernelBench-Mini',
          tasks: [
            { operatorName: 'RmsNorm' },
            { operatorName: 'MatMul' },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const dualOutJson = path.join(tmpRoot, 'reports', 'dual-loop.json');
    const noOuterOutJson = path.join(tmpRoot, 'reports', 'no-outer-loop.json');

    const dualReport = await runBenchmarkSuite({
      suitePath,
      outPath: dualOutJson,
      homeDir: path.join(tmpRoot, 'home-dual'),
      strategyId: 'leader-subagent-dual-loop',
      enableOuterLoop: true,
      enableRag: true,
      harnessRegistry: createScriptedTestHarnessRegistry(),
      stagnationWindowW: 2,
    });

    const noOuterReport = await runBenchmarkSuite({
      suitePath,
      outPath: noOuterOutJson,
      homeDir: path.join(tmpRoot, 'home-no-outer'),
      strategyId: 'leader-subagent-dual-loop',
      enableOuterLoop: false,
      enableRag: true,
      harnessRegistry: createScriptedTestHarnessRegistry(),
      stagnationWindowW: 2,
    });

    expect(dualReport.aggregate.totalTasks).toBe(2);
    expect(dualReport.aggregate.deliveredCount).toBe(2);
    expect(dualReport.aggregate.deliveryRate).toBe(1);
    expect(dualReport.aggregate.meanSpeedup).toBeGreaterThanOrEqual(1);
    expect(noOuterReport.aggregate.meanSpeedup).toBeGreaterThanOrEqual(1);
    expect(dualReport.aggregate.meanEtaHw).toBeGreaterThan(
      noOuterReport.aggregate.meanEtaHw ?? 0,
    );

    expect(noOuterReport.aggregate.deliveredCount).toBe(2);
    expect(dualReport.jsonReportPath).toBe(dualOutJson);
    expect(dualReport.markdownReportPath).toBe(path.join(tmpRoot, 'reports', 'dual-loop.md'));

    const parsedJson = await readJsonFile<BenchmarkReport>(dualOutJson);
    expect(parsedJson.results).toHaveLength(2);
    const mdContent = await fs.readFile(dualReport.markdownReportPath!, 'utf8');
    expect(mdContent).toContain('# MultiOps Benchmark Report — NPUKernelBench-Mini');
    expect(mdContent).toContain('RmsNorm');
    expect(mdContent).toContain('MatMul');

    // CLI must reject the removed --demo flag before running any benchmark task.
    const cliOutJson = path.join(tmpRoot, 'reports', 'cli-baseline.json');
    await expect(
      runCli([
        'benchmark',
        '--suite',
        suitePath,
        '--out',
        cliOutJson,
        '--demo',
      ]),
    ).rejects.toThrow(/--demo/);
  }, 60_000);

  it('emits anomaly_alert briefings on Stage 3 rework and falls back deterministically when coordinator harness is unbound', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-coord-fallback-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');

    const { server, address } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
      },
      harnessRegistry: createScriptedTestHarnessRegistry({ simulateStage3Rework: true }),
    });
    serversToClose.push(server);

    const client = await connectWsRpcClient(address.wsUrl);
    try {
      // Omit `coordinator` roleBinding to exercise deterministic_fallback without blocking workflow
      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-coord-fallback',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Implement RmsNorm with Stage 3 rework and fallback coordinator reporting.',
        stagnationWindowW: 2,
        roleBindings: [
          {
            role: 'stage1_design',
            instanceId: 'claude-stage1',
            presetId: 'claude-code',
          },
          {
            role: 'stage2_leader',
            instanceId: 'leader-direct-api',
            presetId: 'direct-llm-api',
          },
          {
            role: 'stage2_subagent',
            instanceId: 'qoder-subagent',
            presetId: 'qoder',
          },
          {
            role: 'stage3_verify',
            instanceId: 'workbuddy-verifier',
            presetId: 'workbuddy',
          },
        ],
      });

      await client.call(RPC_METHODS.SUBSCRIBE_TASK, { taskId: 'task-coord-fallback', afterSeq: 0 });
      await client.call(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-coord-fallback' });
      await client.call(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId: 'task-coord-fallback' });
      await client.call(RPC_METHODS.TASK_RUN, { taskId: 'task-coord-fallback' });

      await client.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
          n.params.envelope.type === 'state.transitioned' &&
          (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
        20_000,
      );

      const fallbackBriefings = await waitForBriefings(
        client,
        'task-coord-fallback',
        (list) => list.length >= 4 && list.some((b) => b.triggerState === 'S7_DELIVERED'),
      );

      expect(fallbackBriefings.length).toBeGreaterThanOrEqual(4);
      expect(fallbackBriefings.every((b) => b.generatedBy === 'deterministic_fallback')).toBe(true);

      const reworkAlert = fallbackBriefings.find(
        (b) => b.kind === 'anomaly_alert' && b.triggerState === 'S5_REJECTED_REWORK',
      );
      expect(reworkAlert).toBeDefined();
      expect(reworkAlert!.risksOrBlockers.length).toBeGreaterThan(0);

      const qaRes = await client.call<{
        briefing: CoordinatorBriefing;
      }>(RPC_METHODS.COORDINATOR_REQUEST_BRIEFING, {
        taskId: 'task-coord-fallback',
        question: '目前性能瓶颈和最终提速多少？',
      });
      expect(qaRes.briefing.generatedBy).toBe('deterministic_fallback');
      expect(qaRes.briefing.kind).toBe('user_qa_reply');
      expect(qaRes.briefing.summaryMarkdown).toContain('RmsNorm');

      // Also verify S4_INTERRUPTED generates an anomaly_alert briefing
      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-coord-interrupt',
        operatorName: 'Softmax',
        requirementPrompt: 'Implement Softmax and test interrupt briefing.',
      });
      await client.call(RPC_METHODS.TASK_INTERRUPT, {
        taskId: 'task-coord-interrupt',
        reason: 'Manual verification pause',
      });
      const interruptBriefings = await waitForBriefings(
        client,
        'task-coord-interrupt',
        (list) =>
          list.some((b) => b.kind === 'anomaly_alert' && b.triggerState === 'S4_INTERRUPTED'),
      );
      const intAlert = interruptBriefings.find(
        (b) => b.kind === 'anomaly_alert' && b.triggerState === 'S4_INTERRUPTED',
      );
      expect(intAlert).toBeDefined();
      expect(intAlert!.risksOrBlockers.some((r) => r.includes('Manual verification pause'))).toBe(
        true,
      );
    } finally {
      await client.close();
    }
  });

  it('supports ssh-cann toolchainMode configuration and instantiates SshRemoteCannToolchainRunner', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-ssh-'));
    cleanupDirs.push(homeDir);
    const server = new MultiOpsDaemonServer({
      config: {
        homeDir,
        port: 0,
        toolchainMode: 'ssh-cann',
        npuDeviceIds: [0],
        sshCannOptions: {
          sshTarget: 'user@ascend-host.example',
          npuArch: 'dav-3510',
          socVersion: 'Ascend950DT_9582',
        },
      },
    });
    serversToClose.push(server);

    expect(server.config.toolchainMode).toBe('ssh-cann');
    expect(server.toolchainPort).toBeInstanceOf(SshRemoteCannToolchainRunner);
    const sshRunner = server.toolchainPort as SshRemoteCannToolchainRunner;
    expect(sshRunner.sshTarget).toBe('user@ascend-host.example');
    expect(sshRunner.npuArch).toBe('dav-3510');
    expect(sshRunner.socVersion).toBe('Ascend950DT_9582');
    expect(sshRunner.defaultDeviceId).toBe('0');

    const address = await server.start({ host: '127.0.0.1', port: 0 });
    const healthRes = await fetch(`${address.httpUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { toolchainMode: string; mcpRelayUrl?: string };
    expect(healthJson.toolchainMode).toBe('ssh-cann');
    expect(healthJson.mcpRelayUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('uses the real DynamicTaskHarnessRegistry by default when no harness registry is injected', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-real-registry-'));
    cleanupDirs.push(tmpRoot);
    const server = new MultiOpsDaemonServer({
      config: {
        homeDir: path.join(tmpRoot, '.multiops'),
        port: 0,
      },
    });
    serversToClose.push(server);

    const dynamic = (server as unknown as { dynamicHarnessRegistry?: unknown }).dynamicHarnessRegistry;
    expect(dynamic).toBeDefined();
    expect(dynamic).toBe(server.harnessRegistry);
    expect(typeof (server.harnessRegistry as TaskAwareHarnessRegistry).resolveForTaskRole).toBe(
      'function',
    );
    expect(server.config).not.toHaveProperty('demoMode');
  });

  it('eliminates instanceId collisions for multi-task 5-role heterogeneous routing across live and scripted registries', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-routing-'));
    cleanupDirs.push(tmpRoot);

    const sharedIds = {
      coordinator: 'coordinator-main',
      stage1_design: 'claude-stage1',
      stage2_leader: 'leader-direct-api',
      stage2_subagent: 'qoder-subagent',
      stage3_verify: 'workbuddy-verifier',
    } as const;

    const taskABindings = [
      { role: 'coordinator' as const, instanceId: sharedIds.coordinator, presetId: 'claude-code', model: 'claude-sonnet-4-5' },
      { role: 'stage1_design' as const, instanceId: sharedIds.stage1_design, presetId: 'codex-exec', model: 'o3-mini' },
      { role: 'stage2_leader' as const, instanceId: sharedIds.stage2_leader, presetId: 'qoder', model: 'qwen3-coder-plus' },
      { role: 'stage2_subagent' as const, instanceId: sharedIds.stage2_subagent, presetId: 'workbuddy', model: 'deepseek-r1' },
      { role: 'stage3_verify' as const, instanceId: sharedIds.stage3_verify, presetId: 'opencode', model: 'gpt-4o' },
    ];

    const taskBBindings = [
      { role: 'coordinator' as const, instanceId: sharedIds.coordinator, presetId: 'opencode', model: 'gpt-4.1' },
      { role: 'stage1_design' as const, instanceId: sharedIds.stage1_design, presetId: 'workbuddy', model: 'deepseek-v3' },
      { role: 'stage2_leader' as const, instanceId: sharedIds.stage2_leader, presetId: 'claude-code', model: 'claude-opus-4' },
      { role: 'stage2_subagent' as const, instanceId: sharedIds.stage2_subagent, presetId: 'codex-exec', model: 'codex-mini' },
      { role: 'stage3_verify' as const, instanceId: sharedIds.stage3_verify, presetId: 'qoder', model: 'qwen3-max' },
    ];

    // 1. Live mode DynamicTaskHarnessRegistry isolation test
    const liveServer = new MultiOpsDaemonServer({
      config: {
        homeDir: path.join(tmpRoot, 'live-home'),
        port: 0,
      },
    });
    serversToClose.push(liveServer);

    const createdA = await liveServer.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-live-a',
      operatorName: 'RmsNorm',
      requirementPrompt: 'Live routing task A',
      roleBindings: taskABindings,
    }) as { meta: TaskMeta };

    const createdB = await liveServer.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-live-b',
      operatorName: 'Softmax',
      requirementPrompt: 'Live routing task B',
      roleBindings: taskBBindings,
    }) as { meta: TaskMeta };

    const liveAware = liveServer.harnessRegistry as TaskAwareHarnessRegistry;
    expect(typeof liveAware.resolveForTaskRole).toBe('function');

    const expectedLive = [
      { role: 'coordinator', aPreset: 'claude-code', aDriver: 'stream-json', aModel: 'claude-sonnet-4-5', bPreset: 'opencode', bDriver: 'acp', bModel: 'gpt-4.1' },
      { role: 'stage1_design', aPreset: 'codex-exec', aDriver: 'jsonl-cli', aModel: 'o3-mini', bPreset: 'workbuddy', bDriver: 'acp', bModel: 'deepseek-v3' },
      { role: 'stage2_leader', aPreset: 'qoder', aDriver: 'acp', aModel: 'qwen3-coder-plus', bPreset: 'claude-code', bDriver: 'stream-json', bModel: 'claude-opus-4' },
      { role: 'stage2_subagent', aPreset: 'workbuddy', aDriver: 'acp', aModel: 'deepseek-r1', bPreset: 'codex-exec', bDriver: 'jsonl-cli', bModel: 'codex-mini' },
      { role: 'stage3_verify', aPreset: 'opencode', aDriver: 'acp', aModel: 'gpt-4o', bPreset: 'qoder', bDriver: 'acp', bModel: 'qwen3-max' },
    ] as const;

    for (const item of expectedLive) {
      const instA = liveAware.resolveForTaskRole!(createdA.meta, item.role);
      const instB = liveAware.resolveForTaskRole!(createdB.meta, item.role);
      expect(instA.instanceId).toBe(sharedIds[item.role]);
      expect(instB.instanceId).toBe(sharedIds[item.role]);
      expect(instA.presetId).toBe(item.aPreset);
      expect(instA.protocolDriver).toBe(item.aDriver);
      expect(instA.profile?.protocolOptions?.['model']).toBe(item.aModel);
      expect(instB.presetId).toBe(item.bPreset);
      expect(instB.protocolDriver).toBe(item.bDriver);
      expect(instB.profile?.protocolOptions?.['model']).toBe(item.bModel);
    }

    // 2. Scripted registry full E2E execution for 2 tasks sharing identical default instanceIds
    const { server: scriptedServer, address } = await startDaemonServer({
      config: {
        homeDir: path.join(tmpRoot, 'scripted-home'),
        host: '127.0.0.1',
        port: 0,
      },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    serversToClose.push(scriptedServer);

    const client = await connectWsRpcClient(address.wsUrl);
    try {
      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-scripted-a',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Scripted heterogeneous task A',
        stagnationWindowW: 2,
        roleBindings: taskABindings,
      });
      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-scripted-b',
        operatorName: 'Softmax',
        requirementPrompt: 'Scripted heterogeneous task B',
        stagnationWindowW: 2,
        roleBindings: taskBBindings,
      });

      await client.call(RPC_METHODS.SUBSCRIBE_TASK, { taskId: 'task-scripted-a', afterSeq: 0 });
      await client.call(RPC_METHODS.SUBSCRIBE_TASK, { taskId: 'task-scripted-b', afterSeq: 0 });

      await client.call(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-scripted-a' });
      await client.call(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-scripted-b' });
      await client.call(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId: 'task-scripted-a' });
      await client.call(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId: 'task-scripted-b' });

      await client.call(RPC_METHODS.TASK_RUN, { taskId: 'task-scripted-a' });
      await client.call(RPC_METHODS.TASK_RUN, { taskId: 'task-scripted-b' });

      await Promise.all([
        client.waitForNotification(
          (n) =>
            n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
            n.params.taskId === 'task-scripted-a' &&
            n.params.envelope.type === 'state.transitioned' &&
            (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
          20_000,
        ),
        client.waitForNotification(
          (n) =>
            n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
            n.params.taskId === 'task-scripted-b' &&
            n.params.envelope.type === 'state.transitioned' &&
            (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
          20_000,
        ),
      ]);

      const sessA = await client.call<{
        sessions: Array<{ role: string; instanceId: string; presetId: string; protocolDriver: string }>;
      }>(RPC_METHODS.SESSION_LIST, { taskId: 'task-scripted-a' });
      const sessB = await client.call<{
        sessions: Array<{ role: string; instanceId: string; presetId: string; protocolDriver: string }>;
      }>(RPC_METHODS.SESSION_LIST, { taskId: 'task-scripted-b' });

      for (const item of expectedLive) {
        const recA = sessA.sessions.find((s) => s.role === item.role);
        const recB = sessB.sessions.find((s) => s.role === item.role);
        expect(recA).toBeDefined();
        expect(recB).toBeDefined();
        expect(recA!.instanceId).toBe(sharedIds[item.role]);
        expect(recB!.instanceId).toBe(sharedIds[item.role]);
        expect(recA!.presetId).toBe(item.aPreset);
        expect(recA!.protocolDriver).toBe(item.aDriver);
        expect(recB!.presetId).toBe(item.bPreset);
        expect(recB!.protocolDriver).toBe(item.bDriver);
      }
    } finally {
      await client.close();
    }
  });

  it('streams event.session_stream, persists transcripts across restart, supports in-page session.sendMessage follow-up, and backfills legacy tasks', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-transcript-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');

    // Create a legacy task directory without sessions.json to verify gentle backfill on startup
    const legacyTaskDir = path.join(homeDir, 'tasks', 'task-legacy-rmsnorm');
    await fs.mkdir(legacyTaskDir, { recursive: true });
    await fs.writeFile(
      path.join(legacyTaskDir, 'task.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        taskId: 'task-legacy-rmsnorm',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Legacy RmsNorm task',
        config: {
          stage2StrategyId: 'leader-subagent-dual-loop',
          roleBindings: [
            { role: 'coordinator', instanceId: 'codex-coord', presetId: 'codex-exec', protocolDriver: 'jsonl-cli' },
            { role: 'stage1_design', instanceId: 'codex-s1', presetId: 'codex-exec', protocolDriver: 'jsonl-cli' },
          ],
          budgetLimit: { maxEvals: 16, maxWallClockMs: 60000, maxBranchesK: 2 },
          deliveryMode: { kind: 'budget_optimal' },
          enableRag: true,
          enableOuterLoop: true,
          stagnationWindowW: 2,
        },
        environment: {
          osPlatform: 'win32',
          arch: 'x64',
          nodeVersion: process.version,
          cannVersion: '9.3.0',
          npuDeviceName: 'Ascend950DT',
          pPeakOpsPerSec: 1e14,
          bPeakBytesPerSec: 1e12,
          isMockToolchain: true,
        },
        createdAt: '2026-11-29T10:00:00.000Z',
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(legacyTaskDir, 'events.jsonl'),
      [
        JSON.stringify({
          seq: 1,
          timestamp: '2026-11-29T10:00:01.000Z',
          taskId: 'task-legacy-rmsnorm',
          stageRevision: 0,
          type: 'agent.event',
          payload: {
            role: 'stage1_design',
            event: { type: 'session.started', providerSessionId: 'legacy-prov-s1' },
          },
        }),
        JSON.stringify({
          seq: 2,
          timestamp: '2026-11-29T10:00:02.000Z',
          taskId: 'task-legacy-rmsnorm',
          stageRevision: 0,
          type: 'agent.event',
          payload: {
            role: 'stage1_design',
            event: { type: 'text.delta', text: 'Legacy Stage 1 specification generated.' },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const { server: server1, address: addr1 } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
      },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    serversToClose.push(server1);

    const client1 = await connectWsRpcClient(addr1.wsUrl);
    let targetDispatchId: string;
    let initialEntryCount: number;

    try {
      // Verify legacy backfill worked cleanly without errors
      const legacySess = await client1.call<{ sessions: Array<{ dispatchId: string; role: string }> }>(
        RPC_METHODS.SESSION_LIST,
        { taskId: 'task-legacy-rmsnorm' },
      );
      expect(legacySess.sessions.length).toBeGreaterThanOrEqual(1);
      const legacyTranscript = await client1.call<{ entries: SessionTranscriptEntry[] }>(
        RPC_METHODS.SESSION_GET_TRANSCRIPT,
        { taskId: 'task-legacy-rmsnorm', dispatchId: legacySess.sessions[0]!.dispatchId },
      );
      expect(legacyTranscript.entries.some((e) => e.content?.includes('Legacy Stage 1'))).toBe(true);

      // Run a new task and observe live event.session_stream notifications
      await client1.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-stream-ops',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Verify real-time session stream and in-page takeover.',
        stagnationWindowW: 2,
      });
      await client1.call(RPC_METHODS.SUBSCRIBE_TASK, { taskId: 'task-stream-ops', afterSeq: 0 });
      await client1.call(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-stream-ops' });
      await client1.call(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId: 'task-stream-ops' });
      await client1.call(RPC_METHODS.TASK_RUN, { taskId: 'task-stream-ops' });

      await client1.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
          n.params.taskId === 'task-stream-ops' &&
          n.params.envelope.type === 'state.transitioned' &&
          (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
        20_000,
      );

      const streamNotifs = client1.notifications.filter(
        (n) =>
          n.method === NOTIFICATION_METHODS.SESSION_STREAM &&
          n.params.taskId === 'task-stream-ops',
      );
      expect(streamNotifs.length).toBeGreaterThan(5);
      expect(
        streamNotifs.some(
          (n) => n.method === NOTIFICATION_METHODS.SESSION_STREAM && n.params.entry.kind === 'user_message',
        ),
      ).toBe(true);
      expect(
        streamNotifs.some(
          (n) => n.method === NOTIFICATION_METHODS.SESSION_STREAM && n.params.entry.kind === 'thinking',
        ),
      ).toBe(true);
      expect(
        streamNotifs.some(
          (n) => n.method === NOTIFICATION_METHODS.SESSION_STREAM && n.params.entry.kind === 'tool_started',
        ),
      ).toBe(true);
      expect(
        streamNotifs.some(
          (n) => n.method === NOTIFICATION_METHODS.SESSION_STREAM && n.params.entry.kind === 'assistant_text',
        ),
      ).toBe(true);

      const sessRes = await client1.call<{
        sessions: Array<{ dispatchId: string; role: string; presetId: string; ownershipState: string }>;
      }>(RPC_METHODS.SESSION_LIST, { taskId: 'task-stream-ops' });
      const subagentSess = sessRes.sessions.find((s) => s.role === 'stage2_subagent');
      expect(subagentSess).toBeDefined();
      targetDispatchId = subagentSess!.dispatchId;

      const beforeTranscript = await client1.call<{
        session: { dispatchId: string };
        entries: SessionTranscriptEntry[];
      }>(RPC_METHODS.SESSION_GET_TRANSCRIPT, {
        taskId: 'task-stream-ops',
        dispatchId: targetDispatchId,
      });
      expect(beforeTranscript.entries.length).toBeGreaterThanOrEqual(4);
      initialEntryCount = beforeTranscript.entries.length;
    } finally {
      await client1.close();
    }

    // Restart daemon on the SAME homeDir and verify sessions + transcripts survive restart
    await server1.close();

    const { server: server2, address: addr2 } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
      },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    serversToClose.push(server2);

    const client2 = await connectWsRpcClient(addr2.wsUrl);
    try {
      const restoredSessions = await client2.call<{
        sessions: Array<{ dispatchId: string; ownershipState: string; providerSessionId?: string }>;
      }>(RPC_METHODS.SESSION_LIST, { taskId: 'task-stream-ops' });
      const restoredSub = restoredSessions.sessions.find((s) => s.dispatchId === targetDispatchId);
      expect(restoredSub).toBeDefined();
      expect(restoredSub!.ownershipState).toBe('managed_idle');

      const restoredTranscript = await client2.call<{
        entries: SessionTranscriptEntry[];
      }>(RPC_METHODS.SESSION_GET_TRANSCRIPT, {
        taskId: 'task-stream-ops',
        dispatchId: targetDispatchId,
      });
      expect(restoredTranscript.entries.length).toBe(initialEntryCount);

      // Hand off to user, then test session.sendMessage auto-reclaim + resumed_turn follow-up
      await client2.call(RPC_METHODS.SESSION_HANDOFF_TO_USER, { dispatchId: targetDispatchId });

      const followupMsg = '请解释为什么 arch-1 采用 32B 对齐 Tiling？';
      const sendRes = await client2.call<{
        accepted: boolean;
        mode: string;
        session: { dispatchId: string; ownershipState: string };
      }>(RPC_METHODS.SESSION_SEND_MESSAGE, {
        taskId: 'task-stream-ops',
        dispatchId: targetDispatchId,
        message: followupMsg,
      });
      expect(sendRes.accepted).toBe(true);
      expect(sendRes.mode).toBe('resumed_turn');

      await client2.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.SESSION_STREAM &&
          n.params.dispatchId === targetDispatchId &&
          n.params.entry.kind === 'assistant_text' &&
          (n.params.entry.content ?? '').includes(followupMsg),
        10_000,
      );

      const afterTranscript = await client2.call<{
        entries: SessionTranscriptEntry[];
      }>(RPC_METHODS.SESSION_GET_TRANSCRIPT, {
        taskId: 'task-stream-ops',
        dispatchId: targetDispatchId,
        afterIndex: initialEntryCount,
      });
      expect(afterTranscript.entries.some((e) => e.kind === 'user_message' && e.content === followupMsg)).toBe(
        true,
      );
      expect(afterTranscript.entries.some((e) => e.kind === 'thinking')).toBe(true);
      expect(afterTranscript.entries.some((e) => e.kind === 'tool_started')).toBe(true);
      expect(afterTranscript.entries.some((e) => e.kind === 'assistant_text')).toBe(true);
    } finally {
      await client2.close();
    }
  });

  it('supports session.abort on a running session and records an aborted status entry', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-abort-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');

    const { server, address } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
      },
      harnessRegistry: createScriptedTestHarnessRegistry({ stepDelayMs: 1200 }),
    });
    serversToClose.push(server);

    const client = await connectWsRpcClient(address.wsUrl);
    try {
      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-abort-test',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Test session.abort on slow turn',
      });

      // Trigger Stage 1 in the background without awaiting completion
      const stage1Promise = client
        .call(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-abort-test' })
        .catch(() => undefined);

      const startedNotif = await client.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.EVENT_SESSION &&
          n.params.action === 'registered' &&
          n.params.session.taskId === 'task-abort-test',
        10_000,
      );
      const dispatchId = (
        startedNotif as Extract<
          DaemonNotification,
          { method: typeof NOTIFICATION_METHODS.EVENT_SESSION }
        >
      ).params.session.dispatchId;

      const abortRes = await client.call<{
        aborted: boolean;
        dispatchId: string;
        session: { ownershipState: string };
      }>(RPC_METHODS.SESSION_ABORT, {
        dispatchId,
        reason: 'User cancelled slow Stage 1 turn',
      });
      expect(abortRes.aborted).toBe(true);
      expect(abortRes.dispatchId).toBe(dispatchId);
      expect(abortRes.session.ownershipState).toBe('managed_idle');

      await stage1Promise;

      const transcript = await client.call<{ entries: SessionTranscriptEntry[] }>(
        RPC_METHODS.SESSION_GET_TRANSCRIPT,
        { taskId: 'task-abort-test', dispatchId },
      );
      expect(
        transcript.entries.some(
          (e) =>
            e.kind === 'status' &&
            (e.content ?? '').includes('User cancelled slow Stage 1 turn'),
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('enforces task path containment and symlink escape checks in resolveContainedTaskPath', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-taskfs-contain-'));
    cleanupDirs.push(tmpRoot);
    const taskDir = path.join(tmpRoot, 'task-dir');
    const outsideDir = path.join(tmpRoot, 'outside-dir');
    await fs.mkdir(path.join(taskDir, 'stage2', 'branches', 'arch-0'), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');

    // Valid contained paths
    const validPath = await resolveContainedTaskPath(taskDir, 'stage2/branches/arch-0/kernel.cpp');
    expect(path.basename(validPath)).toBe('kernel.cpp');

    // Reject null byte, absolute paths, and .. traversal
    await expect(resolveContainedTaskPath(taskDir, 'frozen/bad\0.txt')).rejects.toBeInstanceOf(
      PathContainmentError,
    );
    await expect(resolveContainedTaskPath(taskDir, '/etc/passwd')).rejects.toBeInstanceOf(
      PathContainmentError,
    );
    await expect(resolveContainedTaskPath(taskDir, 'C:\\Windows\\win.ini')).rejects.toBeInstanceOf(
      PathContainmentError,
    );
    await expect(resolveContainedTaskPath(taskDir, '../outside-dir/secret.txt')).rejects.toBeInstanceOf(
      PathContainmentError,
    );
    await expect(
      resolveContainedTaskPath(taskDir, 'stage2/branches/../../../outside-dir/secret.txt'),
    ).rejects.toBeInstanceOf(PathContainmentError);

    // Symlink escape check (skip gracefully only if OS denies unprivileged symlink creation)
    const symlinkPath = path.join(taskDir, 'stage2', 'escape-link');
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideDir, symlinkPath, 'dir');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await expect(
        resolveContainedTaskPath(taskDir, 'stage2/escape-link/secret.txt'),
      ).rejects.toBeInstanceOf(PathContainmentError);
      await expect(
        resolveContainedTaskPath(taskDir, 'stage2/escape-link/nonexistent/new.txt'),
      ).rejects.toBeInstanceOf(PathContainmentError);
    }
  });

  it('supports task.fs.{listDir,searchFiles,readFile,writeFile} and task.stage2.fileDiff (refs & worktree) over WS', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-fs-diff-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');

    const { server, address } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    serversToClose.push(server);

    const client = await connectWsRpcClient(address.wsUrl);
    try {
      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-fs-ide',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Verify sandboxed filesystem and Stage 2 fileDiff RPCs.',
      });
      await client.call(RPC_METHODS.SUBSCRIBE_TASK, {
        taskId: 'task-fs-ide',
        afterSeq: 0,
      });
      await client.call(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-fs-ide' });
      await client.call(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId: 'task-fs-ide' });
      await client.call(RPC_METHODS.TASK_RUN, { taskId: 'task-fs-ide' });

      await client.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
          n.params.envelope.type === 'state.transitioned' &&
          (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
        20_000,
      );

      // 1. task.fs.listDir: directories first, lexicographical order, frozen/delivery readOnly
      const rootDirRes = await client.call<{
        taskId: string;
        relPath: string;
        entries: Array<{
          name: string;
          relPath: string;
          kind: 'dir' | 'file';
          readOnly: boolean;
          category: string;
        }>;
      }>(RPC_METHODS.TASK_FS_LIST_DIR, {
        taskId: 'task-fs-ide',
        relPath: '',
      });
      expect(rootDirRes.relPath).toBe('');
      const firstFileIdx = rootDirRes.entries.findIndex((e) => e.kind === 'file');
      const lastDirIdx = rootDirRes.entries.map((e) => e.kind).lastIndexOf('dir');
      expect(lastDirIdx).toBeGreaterThanOrEqual(0);
      expect(firstFileIdx).toBeGreaterThan(lastDirIdx);

      const frozenEntry = rootDirRes.entries.find((e) => e.name === 'frozen');
      const deliveryEntry = rootDirRes.entries.find((e) => e.name === 'delivery');
      const taskJsonEntry = rootDirRes.entries.find((e) => e.name === 'task.json');
      expect(frozenEntry?.readOnly).toBe(true);
      expect(frozenEntry?.category).toBe('frozen');
      expect(deliveryEntry?.readOnly).toBe(true);
      expect(deliveryEntry?.category).toBe('delivery');
      expect(taskJsonEntry?.readOnly).toBe(true);
      expect(taskJsonEntry?.category).toBe('meta');

      // Path traversal rejection over RPC
      await expect(
        client.call(RPC_METHODS.TASK_FS_LIST_DIR, {
          taskId: 'task-fs-ide',
          relPath: '../outside',
        }),
      ).rejects.toThrow(new RegExp(`RPC error \\(${JSON_RPC_ERROR_CODES.FORBIDDEN}\\)`));

      // Place ignored build dir + binary file + large file inside arch-0 for search/read tests
      const arch0Dir = path.join(homeDir, 'tasks', 'task-fs-ide', 'stage2', 'branches', 'arch-0');
      await fs.mkdir(path.join(arch0Dir, 'build'), { recursive: true });
      await fs.writeFile(path.join(arch0Dir, 'build', 'ignored_kernel.cpp'), '// ignored', 'utf8');
      await fs.writeFile(
        path.join(arch0Dir, 'artifact.o'),
        Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x03]),
      );
      const largeContent = 'A'.repeat(2048);
      await fs.writeFile(path.join(arch0Dir, 'large_trace.txt'), largeContent, 'utf8');

      // 2. task.fs.searchFiles: scope filtering + skip dirs
      const searchFrozen = await client.call<{
        files: Array<{ relPath: string; category: string; readOnly: boolean }>;
      }>(RPC_METHODS.TASK_FS_SEARCH_FILES, {
        taskId: 'task-fs-ide',
        query: 'spec_contract',
        scope: 'frozen',
      });
      expect(searchFrozen.files.some((f) => f.relPath === 'frozen/spec_contract.json')).toBe(true);
      expect(searchFrozen.files.every((f) => f.category === 'frozen' && f.readOnly)).toBe(true);

      const searchStage2 = await client.call<{
        files: Array<{ relPath: string; name: string; readOnly: boolean; category: string }>;
      }>(RPC_METHODS.TASK_FS_SEARCH_FILES, {
        taskId: 'task-fs-ide',
        query: 'kernel',
        scope: 'stage2',
      });
      expect(
        searchStage2.files.some(
          (f) => f.relPath.startsWith('stage2/branches/arch-0/') && !f.readOnly,
        ),
      ).toBe(true);
      expect(searchStage2.files.some((f) => f.relPath.includes('/build/'))).toBe(false);
      expect(searchStage2.files.some((f) => f.relPath.includes('repo.git'))).toBe(false);

      // Find the actual kernel file inside arch-0
      const arch0KernelRel = searchStage2.files.find(
        (f) => f.relPath.startsWith('stage2/branches/arch-0/') && f.name.endsWith('.cpp'),
      )!.relPath;

      // 3. task.fs.readFile: text, binary \0 rejection, and maxBytes truncation
      const readCpp = await client.call<{
        relPath: string;
        content: string;
        isBinary: boolean;
        truncated: boolean;
        totalBytes: number;
        lineCount: number;
        readOnly: boolean;
        language: string;
      }>(RPC_METHODS.TASK_FS_READ_FILE, {
        taskId: 'task-fs-ide',
        relPath: arch0KernelRel,
      });
      expect(readCpp.isBinary).toBe(false);
      expect(readCpp.truncated).toBe(false);
      expect(readCpp.readOnly).toBe(false);
      expect(readCpp.language).toBe('cpp');
      expect(readCpp.lineCount).toBeGreaterThan(0);

      const readBinary = await client.call<{
        isBinary: boolean;
        content: string;
        totalBytes: number;
        truncated: boolean;
      }>(RPC_METHODS.TASK_FS_READ_FILE, {
        taskId: 'task-fs-ide',
        relPath: 'stage2/branches/arch-0/artifact.o',
      });
      expect(readBinary.isBinary).toBe(true);
      expect(readBinary.content).toBe('');
      expect(readBinary.totalBytes).toBe(8);
      expect(readBinary.truncated).toBe(false);

      const readTruncated = await client.call<{
        isBinary: boolean;
        truncated: boolean;
        totalBytes: number;
        content: string;
      }>(RPC_METHODS.TASK_FS_READ_FILE, {
        taskId: 'task-fs-ide',
        relPath: 'stage2/branches/arch-0/large_trace.txt',
        maxBytes: 512,
      });
      expect(readTruncated.isBinary).toBe(false);
      expect(readTruncated.truncated).toBe(true);
      expect(readTruncated.totalBytes).toBe(2048);
      expect(Buffer.byteLength(readTruncated.content, 'utf8')).toBe(512);

      // 4. task.fs.writeFile: allow stage2/branches/<branchId>/..., reject frozen/delivery/meta/repo.git
      await expect(
        client.call(RPC_METHODS.TASK_FS_WRITE_FILE, {
          taskId: 'task-fs-ide',
          relPath: 'frozen/spec_contract.json',
          content: '{"tampered":true}',
        }),
      ).rejects.toThrow(new RegExp(`RPC error \\(${JSON_RPC_ERROR_CODES.FORBIDDEN}\\)`));

      await expect(
        client.call(RPC_METHODS.TASK_FS_WRITE_FILE, {
          taskId: 'task-fs-ide',
          relPath: 'delivery/verification_report.json',
          content: '{}',
        }),
      ).rejects.toThrow(new RegExp(`RPC error \\(${JSON_RPC_ERROR_CODES.FORBIDDEN}\\)`));

      await expect(
        client.call(RPC_METHODS.TASK_FS_WRITE_FILE, {
          taskId: 'task-fs-ide',
          relPath: 'task.json',
          content: '{}',
        }),
      ).rejects.toThrow(new RegExp(`RPC error \\(${JSON_RPC_ERROR_CODES.FORBIDDEN}\\)`));

      await expect(
        client.call(RPC_METHODS.TASK_FS_WRITE_FILE, {
          taskId: 'task-fs-ide',
          relPath: 'stage2/repo.git/HEAD',
          content: 'ref: refs/heads/evil\n',
        }),
      ).rejects.toThrow(new RegExp(`RPC error \\(${JSON_RPC_ERROR_CODES.FORBIDDEN}\\)`));

      const updatedKernel = `${readCpp.content}\n// USER_EDIT: vector tile tweak\n`;
      const writeKernelRes = await client.call<{
        relPath: string;
        sizeBytes: number;
        lineCount: number;
      }>(RPC_METHODS.TASK_FS_WRITE_FILE, {
        taskId: 'task-fs-ide',
        relPath: arch0KernelRel,
        content: updatedKernel,
      });
      expect(writeKernelRes.relPath).toBe(arch0KernelRel);
      expect(writeKernelRes.sizeBytes).toBe(Buffer.byteLength(updatedKernel, 'utf8'));

      const newHelperRel = 'stage2/branches/arch-0/op_kernel/custom_helper.h';
      await client.call(RPC_METHODS.TASK_FS_WRITE_FILE, {
        taskId: 'task-fs-ide',
        relPath: newHelperRel,
        content: '#pragma once\ninline int custom_align(int n) { return (n + 31) & ~31; }\n',
      });

      // 5. task.stage2.fileDiff: Dual Ref mode + Worktree mode
      const branchesRes = await client.call<{
        branches: Array<{
          branchId: string;
          candidates: Array<{ candidateRef: string }>;
        }>;
      }>(RPC_METHODS.TASK_STAGE2_BRANCHES, { taskId: 'task-fs-ide' });
      const arch0 = branchesRes.branches.find((b) => b.branchId === 'arch-0')!;
      const arch1 = branchesRes.branches.find((b) => b.branchId === 'arch-1')!;
      const kernelInWorktree = arch0KernelRel.replace('stage2/branches/arch-0/', '');

      const refsDiffRes = await client.call<{
        mode: 'refs' | 'worktree';
        files: Array<{
          path: string;
          status: string;
          insertions: number;
          deletions: number;
          isBinary: boolean;
        }>;
        fileDiff?: {
          path: string;
          patch: string;
          originalContent: string;
          modifiedContent: string;
          isBinary: boolean;
          truncated: boolean;
        };
      }>(RPC_METHODS.TASK_STAGE2_FILE_DIFF, {
        taskId: 'task-fs-ide',
        branchId: 'arch-1',
        baseRef: arch0.candidates[0]!.candidateRef,
        targetRef: arch1.candidates[arch1.candidates.length - 1]!.candidateRef,
        filePath: kernelInWorktree,
      });
      expect(refsDiffRes.mode).toBe('refs');
      const refKernelEntry = refsDiffRes.files.find((f) => f.path === kernelInWorktree);
      expect(refKernelEntry).toBeDefined();
      expect(refKernelEntry!.insertions).toBeGreaterThan(0);
      expect(refsDiffRes.fileDiff?.path).toBe(kernelInWorktree);
      expect(refsDiffRes.fileDiff?.patch).toContain('OPT: TILING_ALIGN');
      expect(refsDiffRes.fileDiff?.modifiedContent).toContain('OPT: TILING_ALIGN');
      expect(refsDiffRes.fileDiff?.originalContent).not.toBe(refsDiffRes.fileDiff?.modifiedContent);
      expect(refsDiffRes.fileDiff?.isBinary).toBe(false);
      expect(refsDiffRes.fileDiff?.truncated).toBe(false);

      // Worktree mode reflects dirty edits and untracked files made via task.fs.writeFile
      const worktreeModifiedRes = await client.call<{
        mode: 'refs' | 'worktree';
        baseRef: string;
        files: Array<{ path: string; status: string; insertions: number; isBinary: boolean }>;
        fileDiff?: {
          path: string;
          patch: string;
          originalContent: string;
          modifiedContent: string;
          isBinary: boolean;
          truncated: boolean;
        };
      }>(RPC_METHODS.TASK_STAGE2_FILE_DIFF, {
        taskId: 'task-fs-ide',
        branchId: 'arch-0',
        filePath: kernelInWorktree,
      });
      expect(worktreeModifiedRes.mode).toBe('worktree');
      expect(worktreeModifiedRes.baseRef).toBe('HEAD');
      expect(
        worktreeModifiedRes.files.some((f) => f.path === kernelInWorktree && f.status === 'M'),
      ).toBe(true);
      expect(
        worktreeModifiedRes.files.some(
          (f) => f.path === 'op_kernel/custom_helper.h' && f.status === 'A',
        ),
      ).toBe(true);
      expect(
        worktreeModifiedRes.files.some((f) => f.path === 'artifact.o' && f.isBinary),
      ).toBe(true);
      expect(worktreeModifiedRes.fileDiff?.modifiedContent).toContain(
        '// USER_EDIT: vector tile tweak',
      );
      expect(worktreeModifiedRes.fileDiff?.originalContent).not.toContain(
        '// USER_EDIT: vector tile tweak',
      );
      expect(worktreeModifiedRes.fileDiff?.patch).toContain('+// USER_EDIT: vector tile tweak');

      // Worktree single-file diff for newly created untracked file
      const worktreeAddedRes = await client.call<{
        fileDiff?: {
          path: string;
          patch: string;
          originalContent: string;
          modifiedContent: string;
          isBinary: boolean;
        };
      }>(RPC_METHODS.TASK_STAGE2_FILE_DIFF, {
        taskId: 'task-fs-ide',
        branchId: 'arch-0',
        filePath: 'op_kernel/custom_helper.h',
      });
      expect(worktreeAddedRes.fileDiff?.originalContent).toBe('');
      expect(worktreeAddedRes.fileDiff?.modifiedContent).toContain('custom_align');
      expect(worktreeAddedRes.fileDiff?.patch).toContain('+inline int custom_align');
      expect(worktreeAddedRes.fileDiff?.isBinary).toBe(false);
    } finally {
      await client.close();
    }
  });

  it('runs forge-ascend-loop end-to-end (S1 -> freeze -> S2 -> S3 S7_DELIVERED) and exposes publicSnapshot via task.stage2.state', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-forge-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');

    const { server, address } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
      },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    serversToClose.push(server);

    const client = await connectWsRpcClient(address.wsUrl);
    try {
      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-forge-e2e',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Implement FP16 RmsNorm with Forge-Ascend M0/M1 DAG optimization.',
        stage2StrategyId: 'forge-ascend-loop',
        stagnationWindowW: 2,
        enableMultiFidelity: true,
        enableFailureTriage: true,
        enableM0AuditOnGreen: true,
      });
      await client.call(RPC_METHODS.SUBSCRIBE_TASK, {
        taskId: 'task-forge-e2e',
        afterSeq: 0,
      });
      await client.call(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-forge-e2e' });
      await client.call(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId: 'task-forge-e2e' });
      await client.call(RPC_METHODS.TASK_RUN, { taskId: 'task-forge-e2e' });

      await client.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
          n.params.envelope.type === 'state.transitioned' &&
          (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
        60_000,
      );

      const stateRes = await client.call<{
        taskId: string;
        publicSnapshot?: {
          dagNodes?: Array<{ id: string; milestoneType?: string }>;
          rungStats?: Record<string, number>;
        };
      }>(RPC_METHODS.TASK_STAGE2_STATE, { taskId: 'task-forge-e2e' });

      expect(stateRes.taskId).toBe('task-forge-e2e');
      expect(stateRes.publicSnapshot).toBeDefined();
      expect(stateRes.publicSnapshot?.dagNodes?.length ?? 0).toBeGreaterThan(0);
      expect(stateRes.publicSnapshot?.dagNodes?.some((n) => n.milestoneType === 'M0')).toBe(true);
      expect(stateRes.publicSnapshot?.rungStats).toBeDefined();
      expect(stateRes.publicSnapshot?.rungStats?.rung3Passed ?? 0).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  }, 90_000);

  it('task.stage2.state gracefully normalizes legacy strategy_state.json without publicSnapshot', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-legacy-state-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');

    const { server, address } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
      },
    });
    serversToClose.push(server);

    const client = await connectWsRpcClient(address.wsUrl);
    try {
      const taskId = 'task-legacy-state';
      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId,
        operatorName: 'RmsNorm',
        requirementPrompt: 'Legacy strategy state compatibility probe.',
      });

      // Simulate a pre-publicSnapshot strategy_state.json written by an older daemon.
      const stage2Dir = path.join(homeDir, 'tasks', taskId, 'stage2');
      await fs.mkdir(stage2Dir, { recursive: true });
      await fs.writeFile(
        path.join(stage2Dir, 'strategy_state.json'),
        JSON.stringify(
          {
            stageRevision: 1,
            currentRound: 2,
            activeBranchId: 'arch-0',
            initializedBranches: ['arch-0'],
            branchBestRefs: { 'arch-0': 'cand-legacy-1' },
            branchBestRecords: {
              'arch-0': {
                candidateId: 'cand-legacy-1',
                branchId: 'arch-0',
                candidateRef: 'cand-legacy-1',
                summary: 'Legacy candidate',
                metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 12.5 },
              },
            },
            decisions: [
              {
                id: 'D0.1',
                phase: 'M0',
                action: 'Legacy M0 baseline kernel',
                purpose: 'Legacy baseline',
                status: 'kept',
                dependsOn: [],
              },
            ],
            rungStats: {
              rung0Attempted: 1,
              rung0Passed: 1,
              rung1Passed: 1,
              rung2Passed: 1,
              rung3Passed: 1,
              earlyPrunedCount: 0,
            },
            deadEndDirections: [],
            triageHistory: [],
          },
          null,
          2,
        ),
        'utf8',
      );

      const stateRes = await client.call<{
        taskId: string;
        strategyState?: unknown;
        publicSnapshot?: {
          branches?: Array<{ branchId: string }>;
          dagNodes?: Array<{ id: string; milestoneType?: string }>;
          rungStats?: Record<string, number>;
        };
        trajectoryEvents: unknown[];
      }>(RPC_METHODS.TASK_STAGE2_STATE, { taskId });

      expect(stateRes.taskId).toBe(taskId);
      expect(stateRes.strategyState).toBeDefined();
      expect(stateRes.publicSnapshot).toBeDefined();
      expect(stateRes.publicSnapshot?.dagNodes?.[0]?.id).toBe('D0.1');
      expect(stateRes.publicSnapshot?.dagNodes?.[0]?.milestoneType).toBe('M0');
      expect(stateRes.publicSnapshot?.branches?.[0]?.branchId).toBe('arch-0');
      expect(stateRes.publicSnapshot?.rungStats?.rung3Passed).toBe(1);
      expect(Array.isArray(stateRes.trajectoryEvents)).toBe(true);
    } finally {
      await client.close();
    }
  });
});


describe('daemon environment fingerprint peaks', () => {
  it('uses Ascend910B peaks for an ssh-cann Ascend910B3 target and preserves cannVersion', () => {
    const config = getDefaultDaemonConfig({
      toolchainMode: 'ssh-cann',
      sshCannOptions: {
        sshTarget: 'user@host',
        npuArch: 'dav-c220',
        socVersion: 'Ascend910B3',
        cannVersion: '9.2.0',
      },
    });
    const environment = buildEnvironmentFingerprint(config);
    expect(environment.npuDeviceName).toBe('Ascend910B3');
    expect(environment.cannVersion).toBe('9.2.0');
    expect(environment.pPeakOpsPerSec).toBe(3.2e14);
    expect(environment.bPeakBytesPerSec).toBe(1.6e12);
  });

  it('keeps Ascend950 peaks and default cannVersion for an A5 ssh-cann target', () => {
    const config = getDefaultDaemonConfig({
      toolchainMode: 'ssh-cann',
      sshCannOptions: {
        sshTarget: 'user@host',
        npuArch: 'dav-3510',
        socVersion: 'Ascend950DT_9582',
      },
    });
    const environment = buildEnvironmentFingerprint(config);
    expect(environment.cannVersion).toBe('9.3.0');
    expect(environment.pPeakOpsPerSec).toBe(8.0e14);
    expect(environment.bPeakBytesPerSec).toBe(3.2e12);
  });
});

describe('daemon isolation configuration passthrough (recheck #1)', () => {
  it('preserves workerIsolationCommand and legacyAbiV1 into the runner options', () => {
    const config = getDefaultDaemonConfig({
      toolchainMode: 'ssh-cann',
      sshCannOptions: {
        sshTarget: 'user@host',
        workerIsolationCommand: ['runuser', '-u', 'multiops-worker', '--'],
        legacyAbiV1: true,
      },
      cannOptions: {
        workerIsolationCommand: ['runuser', '-u', 'multiops-worker', '--'],
        legacyAbiV1: true,
      },
    });
    expect(config.sshCannOptions?.workerIsolationCommand).toEqual([
      'runuser',
      '-u',
      'multiops-worker',
      '--',
    ]);
    expect(config.sshCannOptions?.legacyAbiV1).toBe(true);
    expect(config.cannOptions?.workerIsolationCommand).toEqual([
      'runuser',
      '-u',
      'multiops-worker',
      '--',
    ]);
    const port = createToolchainPortFromConfig(config);
    expect((port as unknown as { workerIsolationCommand: string[] }).workerIsolationCommand).toEqual([
      'runuser',
      '-u',
      'multiops-worker',
      '--',
    ]);
    expect((port as unknown as { legacyAbiV1: boolean }).legacyAbiV1).toBe(true);
  });
});

const diffTempDirs: string[] = [];
afterEach(async () => {
  for (const dir of diffTempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Stage 2 diff skips loader-owned skill mounts', () => {
  it('omits mount paths from worktree listings and explicit file diffs', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-diff-'));
    diffTempDirs.push(tmpRoot);
    const taskDir = path.join(tmpRoot, 'tasks', 'task-diff');
    const repoDir = path.join(taskDir, 'stage2', 'repo.git');
    const branchesDir = path.join(taskDir, 'stage2', 'branches');
    const gitWs = new Stage2GitWorkspace(repoDir, branchesDir);
    await gitWs.initRepo();
    const branch = await gitWs.createBranch('arch-0');

    const mountRel = '.agents/skills/fixture-skill';
    await fs.mkdir(path.join(branch.worktreePath, mountRel), { recursive: true });
    await fs.writeFile(path.join(branch.worktreePath, mountRel, 'SKILL.md'), '# skill\n', 'utf8');
    await fs.writeFile(
      path.join(branch.worktreePath, '.multiops-stage-skills.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        skills: [{ id: 'fixture-skill', scope: 'stage2_shared', targetRelPath: mountRel }],
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    await fs.mkdir(path.join(branch.worktreePath, 'op_kernel'), { recursive: true });
    await fs.writeFile(
      path.join(branch.worktreePath, 'op_kernel', 'vector_add.cpp'),
      '// candidate kernel\n',
      'utf8',
    );

    const listing = await getStage2FileDiff(taskDir, { branchId: 'arch-0' });
    expect(listing.files.map((f) => f.path)).toContain('op_kernel/vector_add.cpp');
    expect(listing.files.map((f) => f.path)).not.toContain(`${mountRel}/SKILL.md`);
    expect(listing.files.map((f) => f.path)).not.toContain('.multiops-stage-skills.json');

    const explicit = await getStage2FileDiff(taskDir, {
      branchId: 'arch-0',
      filePath: `${mountRel}/SKILL.md`,
    });
    expect(explicit.fileDiff).toBeUndefined();
  });
});

describe('daemon skill library path resolution', () => {
  it('passes raw ~ and relative paths to the loader for one consistent expansion', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-skill-path-'));
    diffTempDirs.push(homeDir);
    const tildeName = `multiops-tilde-skills-${crypto.randomUUID().slice(0, 8)}`;
    const tildeServer = new MultiOpsDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
        skillLibraryDir: `~/${tildeName}`,
      },
    });
    expect(tildeServer.stageSkillLoader.sharedLibraryDir).toBe(
      path.join(os.homedir(), tildeName),
    );

    const relativeServer = new MultiOpsDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
        skillLibraryDir: 'custom-skills',
      },
    });
    expect(relativeServer.stageSkillLoader.sharedLibraryDir).toBe(
      path.join(homeDir, 'custom-skills'),
    );
  });
});
