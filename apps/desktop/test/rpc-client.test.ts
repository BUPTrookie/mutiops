import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MultiOpsDaemonServer } from '@multiops/daemon';
import { makeWritableRecursive } from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createScriptedTestHarnessRegistry } from '../../daemon/test/helpers/scripted-harness-stub.js';
import WebSocket from 'ws';
import {
  MultiOpsRpcClient,
  NOTIFICATION_METHODS,
  RpcClientError,
  type DaemonNotification,
  type SessionStreamNotification,
  type WebSocketConstructor,
  type WorkflowEventEnvelope,
} from '../src/renderer/lib/rpc-client.js';

async function unlockFrozenDirsUnder(homeDir: string): Promise<void> {
  const tasksDir = path.join(homeDir, 'tasks');
  try {
    const entries = await fs.readdir(tasksDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await makeWritableRecursive(path.join(tasksDir, entry.name, 'frozen')).catch(
          () => undefined,
        );
      }
    }
  } catch {
    // Ignore when directory does not exist
  }
}

function waitForNotification(
  client: MultiOpsRpcClient,
  predicate: (notif: DaemonNotification) => boolean,
  timeoutMs = 20_000,
): Promise<DaemonNotification> {
  return new Promise<DaemonNotification>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for notification`));
    }, timeoutMs);
    const unsub = client.onNotification((notif) => {
      if (predicate(notif)) {
        clearTimeout(timer);
        unsub();
        resolve(notif);
      }
    });
  });
}

describe('@multiops/desktop MultiOpsRpcClient E2E', () => {
  const cleanupDirs: string[] = [];
  const servers: MultiOpsDaemonServer[] = [];
  const clients: MultiOpsRpcClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.disconnect();
    }
    for (const srv of servers.splice(0)) {
      await srv.close().catch(() => undefined);
    }
    for (const dir of cleanupDirs.splice(0)) {
      await unlockFrozenDirsUnder(path.join(dir, '.multiops'));
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('drives full Stage 1 -> Stage 2 -> Stage 3 -> Delivery & Session handoff over WS RPC', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-desktop-e2e-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');
    const exportDir = path.join(tmpRoot, 'exported-op');

    const server = new MultiOpsDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    servers.push(server);
    const address = await server.start({ host: '127.0.0.1', port: 0 });

    const client = new MultiOpsRpcClient({
      baseUrl: address.httpUrl,
      WebSocketCtor: WebSocket as unknown as WebSocketConstructor,
      heartbeatIntervalMs: 0,
    });
    clients.push(client);

    const receivedEvents: WorkflowEventEnvelope[] = [];
    const receivedStreams: SessionStreamNotification['params'][] = [];
    client.onNotification((notif) => {
      if (notif.method === NOTIFICATION_METHODS.EVENT_WORKFLOW) {
        receivedEvents.push(notif.params.envelope);
      } else if (notif.method === NOTIFICATION_METHODS.SESSION_STREAM) {
        receivedStreams.push(notif.params);
      }
    });

    await client.connect();
    expect(client.getConnectionState()).toBe('connected');

    // 1. systemInfo
    const sysInfo = await client.systemInfo();
    expect(sysInfo).not.toHaveProperty('demoMode');
    expect(sysInfo.harnessPresets.length).toBeGreaterThanOrEqual(16);
    expect(sysInfo.stage2Strategies.some((s) => s.id === 'leader-subagent-dual-loop')).toBe(true);
    expect(sysInfo.stageSkills.map((s) => s.id)).toEqual(
      expect.arrayContaining(['ascend-stage1-spec', 'ascend-stage2-kernel', 'ascend-stage3-audit']),
    );

    // 2. createTask
    const created = await client.createTask({
      taskId: 'task-desktop-rmsnorm',
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement FP16 RmsNorm with tail handling.',
      stagnationWindowW: 2,
    });
    expect(created.taskId).toBe('task-desktop-rmsnorm');
    expect(created.checkpoint.state).toBe('S1_SPEC_DESIGNING');
    const defaultTask = await client.getTask('task-desktop-rmsnorm');
    expect(defaultTask.meta.config.enableStageSkills).toBe(true);

    await client.createTask({
      taskId: 'task-desktop-skills-off',
      operatorName: 'VectorAdd',
      requirementPrompt: 'Add two vectors without stage skills.',
      enableStageSkills: false,
      stageSkills: { stage1: [] },
      skillLibraryDir: path.join(tmpRoot, 'task-skills'),
    });
    const offTask = await client.getTask('task-desktop-skills-off');
    expect(offTask.meta.config.enableStageSkills).toBe(false);
    expect(offTask.meta.config.stageSkills?.stage1).toEqual([]);

    // 3. subscribeTask(afterSeq: 0)
    const waitCreated = waitForNotification(
      client,
      (n) =>
        n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
        n.params.envelope.type === 'task.created',
    );
    const subAck = await client.subscribeTask(created.taskId, 0);
    expect(subAck.subscribed).toBe(true);
    await waitCreated;

    // 4. runStage1 & freezeStage1
    const stage1Res = await client.runStage1({ taskId: created.taskId });
    expect(stage1Res.draft.specContract.operatorName).toBe('RmsNorm');

    const freezeRes = await client.freezeStage1({ taskId: created.taskId });
    expect(freezeRes.checkpoint.state).toBe('S2_SPEC_FROZEN');
    expect(freezeRes.manifestSha256).toHaveLength(64);

    // 5. runTask and receive live notifications up to S7_DELIVERED
    const waitDelivered = waitForNotification(
      client,
      (n) =>
        n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
        n.params.envelope.type === 'state.transitioned' &&
        (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
      20_000,
    );
    const runRes = await client.runTask({ taskId: created.taskId });
    expect(runRes.started).toBe(true);
    await waitDelivered;

    // Verify monotonic gap-free events
    expect(receivedEvents.length).toBeGreaterThan(5);
    for (let i = 1; i < receivedEvents.length; i += 1) {
      expect(receivedEvents[i]!.seq).toBe(receivedEvents[i - 1]!.seq + 1);
    }
    expect(client.getTaskLastSeq(created.taskId)).toBe(
      receivedEvents[receivedEvents.length - 1]!.seq,
    );

    // 6. listBranches + diffCandidates
    const branchesRes = await client.listBranches(created.taskId);
    const arch0 = branchesRes.branches.find((b) => b.branchId === 'arch-0');
    const arch1 = branchesRes.branches.find((b) => b.branchId === 'arch-1');
    expect(arch0).toBeDefined();
    expect(arch1).toBeDefined();
    expect(arch0!.candidates.length).toBeGreaterThanOrEqual(1);
    expect(arch1!.candidates.length).toBeGreaterThanOrEqual(1);

    const diffRes = await client.diffCandidates(
      created.taskId,
      arch0!.candidates[0]!.candidateRef,
      arch1!.candidates[arch1!.candidates.length - 1]!.candidateRef,
    );
    expect(diffRes.insertions).toBeGreaterThan(0);
    expect(diffRes.patch.length).toBeGreaterThan(0);

    // Inspect & export delivery
    const inspectRes = await client.inspectDelivery(created.taskId);
    expect(inspectRes.exists).toBe(true);
    expect(inspectRes.report?.semanticAudit.verdict).toBe('pass');
    const exportRes = await client.exportDelivery({
      taskId: created.taskId,
      targetDir: exportDir,
      overwrite: true,
    });
    expect(exportRes.fileCount).toBeGreaterThan(0);

    // 7. listSessions + handoffSessionToUser + reclaimSessionFromUser
    const sessList = await client.listSessions(created.taskId);
    const qoderSess = sessList.sessions.find(
      (s) => s.presetId === 'qoder' && Boolean(s.nativeResumeCommand),
    );
    expect(qoderSess).toBeDefined();

    const handoff = await client.handoffSessionToUser(qoderSess!.dispatchId);
    expect(handoff.session.ownershipState).toBe('handed_off_to_user');
    expect(handoff.nativeResumeCommand).toContain('--resume');

    const reclaimed = await client.reclaimSessionFromUser(qoderSess!.dispatchId);
    expect(reclaimed.session.ownershipState).toBe('managed_idle');

    // 7b. getSessionTranscript + live event.session_stream + sendSessionMessage follow-up
    expect(receivedStreams.length).toBeGreaterThan(0);
    expect(receivedStreams.some((s) => s.entry.kind === 'assistant_text')).toBe(true);

    const transcriptRes = await client.getSessionTranscript({
      taskId: created.taskId,
      dispatchId: qoderSess!.dispatchId,
      afterIndex: 0,
    });
    expect(transcriptRes.session.dispatchId).toBe(qoderSess!.dispatchId);
    expect(transcriptRes.entries.length).toBeGreaterThanOrEqual(4);
    const initialTranscriptCount = transcriptRes.entries.length;

    const followupText = '请总结本轮 UB 双缓冲与 32B 尾块对齐策略';
    const waitFollowupAssistant = waitForNotification(
      client,
      (n) =>
        n.method === NOTIFICATION_METHODS.SESSION_STREAM &&
        n.params.dispatchId === qoderSess!.dispatchId &&
        n.params.entry.kind === 'assistant_text' &&
        (n.params.entry.content ?? '').includes(followupText),
      15_000,
    );
    const sendMsgRes = await client.sendSessionMessage({
      taskId: created.taskId,
      dispatchId: qoderSess!.dispatchId,
      message: followupText,
    });
    expect(sendMsgRes.accepted).toBe(true);
    expect(sendMsgRes.mode).toBe('resumed_turn');
    await waitFollowupAssistant;

    const deltaTranscript = await client.getSessionTranscript({
      taskId: created.taskId,
      dispatchId: qoderSess!.dispatchId,
      afterIndex: initialTranscriptCount,
    });
    expect(
      deltaTranscript.entries.some(
        (e) => e.kind === 'user_message' && e.content === followupText,
      ),
    ).toBe(true);
    expect(deltaTranscript.entries.some((e) => e.kind === 'assistant_text')).toBe(true);

    // 8. Coordinator briefings & Q&A
    const initialBriefings = await client.listCoordinatorBriefings(created.taskId);
    expect(initialBriefings.briefings.length).toBeGreaterThanOrEqual(1);

    const waitBriefingNotif = waitForNotification(
      client,
      (n) =>
        n.method === NOTIFICATION_METHODS.COORDINATOR_BRIEFING &&
        n.params.taskId === created.taskId &&
        n.params.briefing.kind === 'user_qa_reply',
    );
    const qaRes = await client.requestCoordinatorBriefing(
      created.taskId,
      '总结当前算子性能加速比与交付门禁状态',
    );
    expect(qaRes.briefing.kind).toBe('user_qa_reply');
    expect(qaRes.briefing.userQuestion).toBe('总结当前算子性能加速比与交付门禁状态');
    expect(qaRes.briefing.headline.length).toBeGreaterThan(0);

    const notif = await waitBriefingNotif;
    if (notif.method === NOTIFICATION_METHODS.COORDINATOR_BRIEFING) {
      expect(notif.params.briefing.briefingId).toBe(qaRes.briefing.briefingId);
    }

    const updatedBriefings = await client.listCoordinatorBriefings(created.taskId);
    expect(updatedBriefings.briefings.length).toBeGreaterThan(initialBriefings.briefings.length);
    expect(
      updatedBriefings.briefings.some((b) => b.briefingId === qaRes.briefing.briefingId),
    ).toBe(true);

    // 9. task.fs.* (listDir, searchFiles, readFile, writeFile) & task.stage2.fileDiff (refs & worktree)
    const rootListing = await client.listTaskDir(created.taskId, '');
    expect(rootListing.entries.some((e) => e.name === 'frozen' && e.kind === 'dir' && e.readOnly)).toBe(true);
    expect(rootListing.entries.some((e) => e.name === 'delivery' && e.kind === 'dir' && e.readOnly)).toBe(true);

    const frozenSearch = await client.searchTaskFiles({
      taskId: created.taskId,
      query: 'spec',
      scope: 'frozen',
    });
    expect(frozenSearch.files.length).toBeGreaterThan(0);
    const frozenSpecPath = frozenSearch.files[0]!.relPath;
    expect(frozenSpecPath.startsWith('frozen/')).toBe(true);

    const frozenSpecFile = await client.readTaskFile({
      taskId: created.taskId,
      relPath: frozenSpecPath,
    });
    expect(frozenSpecFile.readOnly).toBe(true);
    expect(frozenSpecFile.language).toBe('json');
    expect(frozenSpecFile.content).toContain('RmsNorm');

    // Reject writes to frozen/
    await expect(
      client.writeTaskFile({
        taskId: created.taskId,
        relPath: frozenSpecPath,
        content: '{"tampered": true}',
      }),
    ).rejects.toThrow(RpcClientError);

    // Dual-ref fileDiff
    const baseRef = arch0!.candidates[0]!.candidateRef;
    const targetRef = arch1!.candidates[arch1!.candidates.length - 1]!.candidateRef;
    const refsListDiff = await client.getStage2FileDiff({
      taskId: created.taskId,
      baseRef,
      targetRef,
    });
    expect(refsListDiff.mode).toBe('refs');
    expect(refsListDiff.files.length).toBeGreaterThan(0);

    const firstChangedPath = refsListDiff.files[0]!.path;
    const singleRefDiff = await client.getStage2FileDiff({
      taskId: created.taskId,
      baseRef,
      targetRef,
      filePath: firstChangedPath,
    });
    expect(singleRefDiff.fileDiff).toBeDefined();
    expect(singleRefDiff.fileDiff!.path).toBe(firstChangedPath);
    expect(singleRefDiff.fileDiff!.patch.length).toBeGreaterThan(0);

    // Read & write a Stage 2 branch file, then verify worktree fileDiff detects it
    const branchRelPath = `stage2/branches/arch-0/${firstChangedPath}`;
    const branchFile = await client.readTaskFile({
      taskId: created.taskId,
      relPath: branchRelPath,
    });
    expect(branchFile.readOnly).toBe(false);

    const editedContent = `${branchFile.content}\n// desktop workbench review edit\n`;
    const writeRes = await client.writeTaskFile({
      taskId: created.taskId,
      relPath: branchRelPath,
      content: editedContent,
    });
    expect(writeRes.relPath).toBe(branchRelPath);
    expect(writeRes.sizeBytes).toBeGreaterThan(branchFile.totalBytes);

    const worktreeDiff = await client.getStage2FileDiff({
      taskId: created.taskId,
      branchId: 'arch-0',
      filePath: firstChangedPath,
    });
    expect(worktreeDiff.mode).toBe('worktree');
    expect(worktreeDiff.files.some((f) => f.path === firstChangedPath)).toBe(true);
    expect(worktreeDiff.fileDiff?.modifiedContent).toContain('// desktop workbench review edit');
  });

  it('reconnects automatically and performs gap-free incremental sync via afterSeq', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-desktop-reconn-'));
    cleanupDirs.push(tmpRoot);
    const homeDir = path.join(tmpRoot, '.multiops');

    const server = new MultiOpsDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      },
      harnessRegistry: createScriptedTestHarnessRegistry({ stepDelayMs: 35 }),
    });
    servers.push(server);
    const address = await server.start({ host: '127.0.0.1', port: 0 });

    const createdSockets: WebSocket[] = [];
    const TrackingWsCtor = class extends WebSocket {
      constructor(url: string) {
        super(url);
        createdSockets.push(this);
      }
    } as unknown as WebSocketConstructor;

    const client = new MultiOpsRpcClient({
      baseUrl: address.httpUrl,
      WebSocketCtor: TrackingWsCtor,
      heartbeatIntervalMs: 0,
      reconnectBaseDelayMs: 40,
      reconnectMaxDelayMs: 120,
    });
    clients.push(client);

    const streamedSeqs: number[] = [];
    let sawReconnect = false;
    client.onConnectionStateChange((state) => {
      if (state === 'reconnecting') {
        sawReconnect = true;
      }
    });
    client.onNotification((notif) => {
      if (notif.method === NOTIFICATION_METHODS.EVENT_WORKFLOW) {
        streamedSeqs.push(notif.params.envelope.seq);
      }
    });

    await client.connect();

    const created = await client.createTask({
      taskId: 'task-reconnect-sync',
      operatorName: 'RmsNorm',
      requirementPrompt: 'Verify gap-free WS reconnect afterSeq replay.',
      stagnationWindowW: 2,
    });
    await client.subscribeTask(created.taskId, 0);
    await client.runStage1({ taskId: created.taskId });
    await client.freezeStage1({ taskId: created.taskId });

    // Start execution and wait until some Stage 2 events arrive
    const waitFirstDomain = waitForNotification(
      client,
      (n) =>
        n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
        n.params.envelope.type === 'stage2.domain',
      15_000,
    );
    await client.runTask({ taskId: created.taskId });
    await waitFirstDomain;

    // Simulate abrupt network socket drop mid-run
    expect(createdSockets.length).toBe(1);
    const seqBeforeDrop = client.getTaskLastSeq(created.taskId);
    expect(seqBeforeDrop).toBeGreaterThan(0);
    createdSockets[0]!.terminate();

    // Wait for automatic reconnect and delivery completion
    await waitForNotification(
      client,
      (n) =>
        n.method === NOTIFICATION_METHODS.EVENT_WORKFLOW &&
        n.params.envelope.type === 'state.transitioned' &&
        (n.params.envelope.payload as { to?: string }).to === 'S7_DELIVERED',
      25_000,
    );

    expect(sawReconnect).toBe(true);
    expect(createdSockets.length).toBeGreaterThanOrEqual(2);

    const authoritative = await client.getTaskEvents(created.taskId, 0);
    expect(streamedSeqs).toEqual(authoritative.events.map((e) => e.seq));
  });
});
