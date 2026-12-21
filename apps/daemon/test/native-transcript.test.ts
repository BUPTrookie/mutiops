import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HarnessSessionRegistry } from '@multiops/agent-harness';
import type { ManagedSessionRecord } from '@multiops/agent-harness';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverNativeTaskSessions,
  readNativeProviderTranscript,
} from '../src/native-transcript.js';
import { SessionStore } from '../src/session-store.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSession(overrides: Partial<ManagedSessionRecord> = {}): ManagedSessionRecord {
  return {
    dispatchId: 'dispatch-legacy-1',
    taskId: 'task-legacy-1',
    role: 'implementer',
    instanceId: 'codex-default',
    presetId: 'codex-cli',
    protocolDriver: 'codex-app-server',
    workingDirectory: '/tmp/work',
    providerSessionId: '01a2286a-0226-7aa0-993d-92b65e1f083b',
    ownershipState: 'managed_idle',
    createdAt: '2026-11-30T01:46:05.000Z',
    updatedAt: '2026-11-30T01:50:00.000Z',
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('readNativeProviderTranscript', () => {
  it('parses Codex rollout JSONL in line order with index 1..N', async () => {
    const codexHome = await makeTempDir('codex-home-');
    const providerSessionId = '01a2286a-0226-7aa0-993d-92b65e1f083b';
    const sessionDir = path.join(codexHome, 'sessions', '2026', '11', '30');
    await fs.mkdir(sessionDir, { recursive: true });

    const rolloutPath = path.join(
      sessionDir,
      `rollout-2026-11-30T01-46-05-${providerSessionId}.jsonl`,
    );
    const lines = [
      JSON.stringify({
        timestamp: '2026-11-30T01:46:05.100Z',
        type: 'session_meta',
        payload: { session_id: providerSessionId, model_provider: 'openai', cwd: '/repo' },
      }),
      JSON.stringify({
        timestamp: '2026-11-30T01:46:05.200Z',
        type: 'event_msg',
        payload: { type: 'task_started' },
      }),
      JSON.stringify({
        timestamp: '2026-11-30T01:46:05.300Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'internal system prompt' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-30T01:46:05.400Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Fix the failing test' }],
        },
      }),
      '{not-valid-json',
      JSON.stringify({
        timestamp: '2026-11-30T01:46:06.000Z',
        type: 'response_item',
        payload: {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Checking test file first' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-30T01:46:07.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_1',
          name: 'exec',
          input: 'npm test',
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-30T01:46:08.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_1',
          output: [{ type: 'input_text', text: 'All tests passed' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-30T01:46:09.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Done, all tests pass.' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-11-30T01:46:10.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', duration_ms: 4800 },
      }),
    ];
    await fs.writeFile(rolloutPath, `${lines.join('\n')}\n`, 'utf8');

    const session = makeSession({ providerSessionId, presetId: 'codex-cli' });
    const entries = await readNativeProviderTranscript(session, { codexHome });

    expect(entries.map((e) => e.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(entries.map((e) => e.kind)).toEqual([
      'status',
      'status',
      'user_message',
      'thinking',
      'tool_started',
      'tool_finished',
      'assistant_text',
      'status',
    ]);
    expect(entries[2]?.content).toBe('Fix the failing test');
    expect(entries[3]?.content).toBe('Checking test file first');
    expect(entries[4]?.content).toBe('exec(npm test)');
    expect(entries[4]?.meta?.callId).toBe('call_1');
    expect(entries[5]?.content).toBe('All tests passed');
    expect(entries[6]?.content).toBe('Done, all tests pass.');
    expect(entries[7]?.meta?.durationMs).toBe(4800);
    expect(entries.every((e) => e.dispatchId === session.dispatchId && e.role === session.role)).toBe(
      true,
    );
  });

  it('parses Claude Code project JSONL in order', async () => {
    const claudeConfigDir = await makeTempDir('claude-cfg-');
    const providerSessionId = '50e996d4-da74-4168-ae1d-5a067ba0ff00';
    const projectDir = path.join(claudeConfigDir, 'projects', 'D--code-demo');
    await fs.mkdir(projectDir, { recursive: true });

    const jsonlPath = path.join(projectDir, `${providerSessionId}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'mode', mode: 'default', sessionId: providerSessionId }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-11-30T02:00:00.000Z',
        isMeta: true,
        message: { role: 'user', content: 'hidden meta' },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-11-30T02:00:01.000Z',
        message: { role: 'user', content: 'Inspect package.json' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-30T02:00:02.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Let me read package.json' },
            { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: 'package.json' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-11-30T02:00:03.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: '{"name":"app"}' },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-30T02:00:04.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'The package name is app.' }],
        },
      }),
    ];
    await fs.writeFile(jsonlPath, `${lines.join('\n')}\n`, 'utf8');

    const session = makeSession({
      providerSessionId,
      presetId: 'claude-code',
      protocolDriver: 'claude-code-sdk',
    });
    const entries = await readNativeProviderTranscript(session, { claudeConfigDir });

    expect(entries.map((e) => e.index)).toEqual([1, 2, 3, 4, 5]);
    expect(entries.map((e) => e.kind)).toEqual([
      'user_message',
      'thinking',
      'tool_started',
      'tool_finished',
      'assistant_text',
    ]);
    expect(entries[0]?.content).toBe('Inspect package.json');
    expect(entries[1]?.content).toBe('Let me read package.json');
    expect(entries[2]?.content).toBe('Read({"path":"package.json"})');
    expect(entries[2]?.meta?.callId).toBe('toolu_1');
    expect(entries[3]?.content).toBe('{"name":"app"}');
    expect(entries[3]?.meta?.ok).toBe(true);
    expect(entries[4]?.content).toBe('The package name is app.');
  });

  it('quietly returns [] for missing files, unknown presets, or unsafe session IDs', async () => {
    const emptyDir = await makeTempDir('empty-native-');
    await expect(
      readNativeProviderTranscript(makeSession({ providerSessionId: undefined }), {
        codexHome: emptyDir,
      }),
    ).resolves.toEqual([]);
    await expect(
      readNativeProviderTranscript(makeSession({ providerSessionId: '../escape' }), {
        codexHome: emptyDir,
      }),
    ).resolves.toEqual([]);
    await expect(
      readNativeProviderTranscript(makeSession({ presetId: 'unknown-cli' }), {
        codexHome: emptyDir,
      }),
    ).resolves.toEqual([]);
    await expect(
      readNativeProviderTranscript(makeSession(), { codexHome: emptyDir }),
    ).resolves.toEqual([]);
  });

  it('integrates with SessionStore.readTranscript fallback and afterIndex filtering', async () => {
    const daemonHome = await makeTempDir('daemon-home-');
    const codexHome = await makeTempDir('codex-home-fallback-');
    const providerSessionId = 'legacy-codex-session-123';
    const sessionDir = path.join(codexHome, 'sessions', '2026', '11', '30');
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(
      path.join(sessionDir, `rollout-2026-11-30T01-00-00-${providerSessionId}.jsonl`),
      [
        JSON.stringify({
          timestamp: '2026-11-30T01:00:00.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
        }),
        JSON.stringify({
          timestamp: '2026-11-30T01:00:01.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi there' }] },
        }),
      ].join('\n'),
      'utf8',
    );

    const store = new SessionStore(daemonHome);
    const session = makeSession({
      dispatchId: 'dispatch-empty-local',
      taskId: 'task-fallback',
      providerSessionId,
      presetId: 'codex-cli',
    });

    const allEntries = await store.readTranscript(session.taskId, session.dispatchId, 0, {
      session,
      nativeOpts: { codexHome },
    });
    expect(allEntries).toHaveLength(2);
    expect(allEntries[0]?.content).toBe('Hello');
    expect(allEntries[1]?.content).toBe('Hi there');

    const filtered = await store.readTranscript(session.taskId, session.dispatchId, 1, {
      session,
      nativeOpts: { codexHome },
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.index).toBe(2);
    expect(filtered[0]?.content).toBe('Hi there');

    // When local transcript already has entries, do not fall back to native even if afterIndex filters all out
    await store.appendTranscriptEntry({
      dispatchId: session.dispatchId,
      taskId: session.taskId,
      role: session.role,
      kind: 'user_message',
      content: 'Local entry',
    });
    const afterLocal = await store.readTranscript(session.taskId, session.dispatchId, 1, {
      session,
      nativeOpts: { codexHome },
    });
    expect(afterLocal).toEqual([]);
  });
});

describe('discoverNativeTaskSessions & SessionStore reconciliation', () => {
  it('discovers Codex and Claude sessions for a taskId and infers all 5 roles accurately', async () => {
    const codexSessionsDir = await makeTempDir('codex-sessions-');
    const claudeProjectsDir = await makeTempDir('claude-projects-');
    const taskId = 'task-demo-rms';
    const dayDir = path.join(codexSessionsDir, '2026', '11', '30');
    await fs.mkdir(dayDir, { recursive: true });

    const writeCodex = async (
      sid: string,
      ts: string,
      cwd: string,
      promptText?: string,
    ): Promise<void> => {
      const lines = [
        JSON.stringify({
          timestamp: ts,
          type: 'session_meta',
          payload: { session_id: sid, timestamp: ts, cwd },
        }),
        JSON.stringify({
          timestamp: ts,
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `# AGENTS.md instructions for ${cwd}` }],
          },
        }),
      ];
      if (promptText) {
        lines.push(
          JSON.stringify({
            timestamp: ts,
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: promptText }],
            },
          }),
        );
      }
      await fs.writeFile(path.join(dayDir, `rollout-2026-11-30T01-00-00-${sid}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
    };

    await writeCodex('sid-stage1', '2026-11-29T17:35:00.000Z', `C:\\old\\tasks\\${taskId}\\stage1`);
    await writeCodex('sid-coord', '2026-11-29T17:37:00.000Z', `C:\\old\\tasks\\${taskId}`);
    await writeCodex(
      'sid-leader',
      '2026-11-29T17:38:00.000Z',
      `C:\\old\\tasks\\${taskId}\\stage2\\branches\\arch-0`,
      '# Leader Decision Turn (Round 1)\n\n## Budget & Branch Status',
    );
    await writeCodex(
      'sid-subagent',
      '2026-11-29T17:38:30.000Z',
      `C:\\old\\tasks\\${taskId}\\stage2\\branches\\arch-0`,
      '# TaskBrief brief-task-demo-rms-r1-1 (Round 1)\n\n- Branch: arch-0',
    );
    await writeCodex(
      'sid-verify',
      '2026-11-29T17:51:00.000Z',
      `C:\\old\\tasks\\${taskId}\\stage3\\clean-source-1`,
    );
    // Unrelated prefix-similar task should be ignored
    await writeCodex('sid-other', '2026-11-29T17:52:00.000Z', `C:\\old\\tasks\\${taskId}-other\\stage1`);

    // Also a Claude session for coordinator
    const claudeProj = path.join(claudeProjectsDir, 'C--old-task');
    await fs.mkdir(claudeProj, { recursive: true });
    await fs.writeFile(
      path.join(claudeProj, 'claude-sid-1.jsonl'),
      `${JSON.stringify({
        type: 'user',
        sessionId: 'claude-sid-1',
        cwd: `/mnt/c/old/tasks/${taskId}`,
        timestamp: '2026-11-29T17:53:00.000Z',
        message: { role: 'user', content: 'Review summary' },
      })}\n`,
      'utf8',
    );

    const discovered = await discoverNativeTaskSessions(taskId, {
      codexSessionsDir,
      claudeProjectsDir,
    });

    expect(discovered.map((d) => ({ id: d.providerSessionId, role: d.role, branchId: d.branchId }))).toEqual([
      { id: 'sid-stage1', role: 'stage1_design', branchId: undefined },
      { id: 'sid-coord', role: 'coordinator', branchId: undefined },
      { id: 'sid-leader', role: 'stage2_leader', branchId: 'arch-0' },
      { id: 'sid-subagent', role: 'stage2_subagent', branchId: 'arch-0' },
      { id: 'sid-verify', role: 'stage3_verify', branchId: undefined },
      { id: 'claude-sid-1', role: 'coordinator', branchId: undefined },
    ]);
  });

  it('reconciles legacy sessions.json idempotently and prefers richer native transcripts while preserving in_page follow-ups', async () => {
    const daemonHome = await makeTempDir('daemon-reconcile-');
    const codexHome = await makeTempDir('codex-reconcile-');
    const codexSessionsDir = path.join(codexHome, 'sessions', '2026', '11', '30');
    const claudeProjectsDir = await makeTempDir('claude-empty-');
    await fs.mkdir(codexSessionsDir, { recursive: true });

    const taskId = 'task-reconcile-1';
    const taskDir = path.join(daemonHome, 'tasks', taskId);
    await fs.mkdir(path.join(taskDir, 'sessions'), { recursive: true });

    // Create 2 native Codex sessions: 1 stage2_subagent (matching existing unlinked record) + 1 stage2_leader (missing from sessions.json)
    const subagentSid = '11111111-1111-1111-1111-111111111111';
    const leaderSid = '22222222-2222-2222-2222-222222222222';
    await fs.writeFile(
      path.join(codexSessionsDir, `rollout-2026-11-30T01-38-15-${leaderSid}.jsonl`),
      [
        JSON.stringify({
          timestamp: '2026-11-29T17:38:15.000Z',
          type: 'session_meta',
          payload: { session_id: leaderSid, timestamp: '2026-11-29T17:38:15.000Z', cwd: `C:\\old\\tasks\\${taskId}\\stage2\\branches\\arch-0` },
        }),
        JSON.stringify({
          timestamp: '2026-11-29T17:38:16.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# Leader Decision Turn (Round 1)' }] },
        }),
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(codexSessionsDir, `rollout-2026-11-30T01-38-29-${subagentSid}.jsonl`),
      [
        JSON.stringify({
          timestamp: '2026-11-29T17:38:29.000Z',
          type: 'session_meta',
          payload: { session_id: subagentSid, timestamp: '2026-11-29T17:38:29.000Z', cwd: `C:\\old\\tasks\\${taskId}\\stage2\\branches\\arch-0` },
        }),
        JSON.stringify({
          timestamp: '2026-11-29T17:38:30.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# TaskBrief brief-1 (Round 1)' }] },
        }),
        JSON.stringify({
          timestamp: '2026-11-29T17:38:31.000Z',
          type: 'response_item',
          payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'ls' },
        }),
        JSON.stringify({
          timestamp: '2026-11-29T17:38:32.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Full native reply' }] },
        }),
      ].join('\n'),
      'utf8',
    );

    const store = new SessionStore(daemonHome);
    const existingSubagent = makeSession({
      dispatchId: 'disp-r1-1-arch-0',
      taskId,
      branchId: 'arch-0',
      role: 'stage2_subagent',
      presetId: 'codex-exec',
      protocolDriver: 'jsonl-cli',
      providerSessionId: undefined,
      workingDirectory: path.join(taskDir, 'stage2', 'branches', 'arch-0'),
      createdAt: '2026-11-29T17:42:10.000Z',
      updatedAt: '2026-11-29T17:42:10.000Z',
    });
    await store.persistTaskSessions(taskId, [existingSubagent]);

    // Write backfilled truncated summary + an in_page follow-up message
    await store.appendTranscriptEntry({
      dispatchId: existingSubagent.dispatchId,
      taskId,
      role: 'stage2_subagent',
      timestamp: '2026-11-29T17:42:10.000Z',
      kind: 'assistant_text',
      content: 'Truncated backfill summary',
      meta: { backfilledFrom: 'events.jsonl' },
    });
    await store.appendTranscriptEntry({
      dispatchId: existingSubagent.dispatchId,
      taskId,
      role: 'stage2_subagent',
      timestamp: '2026-12-01T01:00:00.000Z',
      kind: 'user_message',
      content: 'Follow-up from web UI',
      meta: { source: 'in_page' },
    });

    const registry1 = new HarnessSessionRegistry();
    const restored1 = await store.restoreAllSessions(registry1, [], {
      codexSessionsDir: path.join(codexHome, 'sessions'),
      claudeProjectsDir,
    });

    expect(restored1).toHaveLength(2);
    const matchedSubagent = restored1.find((s) => s.dispatchId === 'disp-r1-1-arch-0');
    const addedLeader = restored1.find((s) => s.role === 'stage2_leader');
    expect(matchedSubagent?.providerSessionId).toBe(subagentSid);
    expect(matchedSubagent?.nativeResumeCommand).toContain(subagentSid);
    expect(addedLeader?.dispatchId).toBe(`native-stage2_leader-${leaderSid.slice(0, 8)}`);
    expect(addedLeader?.ownershipState).toBe('managed_idle');

    // Second restore is idempotent
    const registry2 = new HarnessSessionRegistry();
    const restored2 = await store.restoreAllSessions(registry2, [], {
      codexSessionsDir: path.join(codexHome, 'sessions'),
      claudeProjectsDir,
    });
    expect(restored2).toHaveLength(2);

    // readTranscript prefers native transcript + preserves in_page follow-up
    const entries = await store.readTranscript(taskId, existingSubagent.dispatchId, 0, {
      session: matchedSubagent,
      nativeOpts: { codexHome },
    });
    expect(entries.map((e) => e.kind)).toEqual([
      'status',
      'user_message',
      'tool_started',
      'assistant_text',
      'user_message',
    ]);
    expect(entries[entries.length - 1]?.content).toBe('Follow-up from web UI');
    expect(entries.map((e) => e.index)).toEqual([1, 2, 3, 4, 5]);
  });

  it('aggregates token usage across all task session transcripts', async () => {
    const homeDir = await makeTempDir('token-usage-store-');
    const store = new SessionStore(homeDir);
    await store.appendTranscriptEntry({
      dispatchId: 'disp-usage-1',
      taskId: 'task-usage',
      role: 'stage1_design',
      kind: 'usage',
      meta: { eventType: 'usage.updated', inputTokens: 100, outputTokens: 50, cachedTokens: 20 },
    });
    await store.appendTranscriptEntry({
      dispatchId: 'disp-usage-1',
      taskId: 'task-usage',
      role: 'stage1_design',
      kind: 'assistant_text',
      content: 'working',
    });
    await store.appendTranscriptEntry({
      dispatchId: 'disp-usage-2',
      taskId: 'task-usage',
      role: 'stage2_subagent',
      kind: 'usage',
      meta: { eventType: 'usage.updated', inputTokens: 200, outputTokens: 80 },
    });
    await store.appendTranscriptEntry({
      dispatchId: 'disp-usage-2',
      taskId: 'task-usage',
      role: 'stage2_subagent',
      kind: 'usage',
      meta: { inputTokens: 'invalid', outputTokens: -5, cachedTokens: 2.9 },
    });
    await store.appendTranscriptEntry({
      dispatchId: 'disp-usage-other',
      taskId: 'task-other',
      role: 'coordinator',
      kind: 'usage',
      meta: { inputTokens: 999, outputTokens: 999, cachedTokens: 999 },
    });

    const sessionsDir = path.join(homeDir, 'tasks', 'task-usage', 'sessions');
    await fs.writeFile(path.join(sessionsDir, 'corrupt.jsonl'), '{not-json\n', 'utf8');
    await fs.writeFile(path.join(sessionsDir, 'notes.txt'), 'ignored', 'utf8');

    await expect(store.aggregateTaskTokenUsage('task-usage')).resolves.toEqual({
      inputTokens: 300,
      outputTokens: 130,
      cachedTokens: 22,
      totalTokens: 430,
    });
    await expect(store.aggregateTaskTokenUsage('task-missing')).resolves.toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
    });
  });
});
