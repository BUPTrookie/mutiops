import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RoleHarnessBinding, RuntimeProfile } from '@multiops/contracts';
import type { AgentTaskEnvelope, ScopedMcpEndpoint } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AcpProtocolDriver,
  AppServerProtocolDriver,
  buildNativeResumeCommand,
  buildPermissionCliArgs,
  buildReasoningEffortCliArgs,
  DefaultAgentHarnessRegistry,
  DirectLlmApiProtocolDriver,
  getBuiltinPreset,
  HarnessDriverRegistry,
  HarnessSessionRegistry,
  JsonlCliProtocolDriver,
  listBuiltinPresets,
  McpInjectionUnsupportedError,
  prepareBriefDelivery,
  prepareMcpInjection,
  ReplayTransport,
  resolveCommandForSpawn,
  resolveRuntimeProfile,
  ScriptedHarnessInstance,
  SessionOwnershipError,
  StreamJsonProtocolDriver,
} from '../src/index.js';

const tempDirsToClean: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirsToClean.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirsToClean.length > 0) {
    const dir = tempDirsToClean.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function createMockEndpoint(
  overrides: Partial<ScopedMcpEndpoint> = {},
): ScopedMcpEndpoint {
  return {
    endpointId: 'relay-1',
    url: 'http://127.0.0.1:43123/mcp',
    bearerToken: 'tok-secret-123',
    branchId: 'arch-0',
    allowedTools: ['ascend_build', 'ascend_verify'],
    maxEvalQuota: 5,
    allowRag: true,
    invokeTool: async (call) => ({
      ok: true,
      output: { tool: call.toolName, echo: call.arguments },
      textSummary: `ran ${call.toolName}`,
      durationMs: 12,
    }),
    revoke: async () => {},
    ...overrides,
  };
}

function createEnvelope(
  overrides: Partial<AgentTaskEnvelope> = {},
): AgentTaskEnvelope {
  return {
    dispatchId: 'disp-1',
    role: 'stage2_subagent',
    workingDirectory: process.cwd(),
    readOnlyPaths: [],
    permissionMode: 'workspace_write',
    staticBriefMarkdown: 'Always obey Ascend C 32B alignment.',
    perTurnPrompt: 'Optimize vector add kernel.',
    timeoutMs: 10_000,
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

describe('presets, custom profiles, and driver registry', () => {
  it('provides 12+ validated built-in presets and resolves custom profiles safely', () => {
    const presets = listBuiltinPresets();
    expect(presets.length).toBeGreaterThanOrEqual(12);

    for (const id of [
      'claude-code',
      'codex',
      'codex-exec',
      'antigravity',
      'qoder',
      'qoder-cn',
      'qoder-stream',
      'workbuddy',
      'codebuddy',
      'codebuddy-stream',
      'opencode',
      'cursor',
      'qwen-code',
      'kimi',
      'codearts',
      'deveco',
      'direct-llm-api',
    ]) {
      expect(getBuiltinPreset(id)).toBeDefined();
    }

    const resolved = resolveRuntimeProfile({
      role: 'stage2_subagent',
      instanceId: 'claude-custom',
      presetId: 'claude-code',
      executableOverride: '/opt/bin/claude-internal',
      extraArgs: [
        '-p',
        '--output-format',
        'text',
        '--input-format=text',
        '--max-turns',
        '8',
      ],
      envOverrides: { ANTHROPIC_BASE_URL: 'https://proxy.example.com' },
      model: 'claude-sonnet-4-5',
    });

    expect(resolved.executable).toBe('/opt/bin/claude-internal');
    expect(resolved.fixedArgs).toContain('--max-turns');
    expect(resolved.fixedArgs).toContain('8');
    // Blocked flags and overridden --output-format text must be stripped
    expect(resolved.fixedArgs).not.toContain('text');
    expect(resolved.fixedArgs).not.toContain('--input-format=text');
    expect(resolved.fixedArgs.filter((a) => a === '-p')).toHaveLength(1);
    expect(resolved.env?.ANTHROPIC_BASE_URL).toBe('https://proxy.example.com');
    expect(resolved.protocolOptions?.model).toBe('claude-sonnet-4-5');
  });

  it('resolves reasoning effort and suppresses stale fixed-arg overrides', () => {
    const claude = resolveRuntimeProfile({
      role: 'stage1_design',
      instanceId: 'claude-effort',
      presetId: 'claude-code',
      reasoningEffort: 'high',
    });
    expect(claude.reasoningEffortFlag).toBe('--effort');
    expect(claude.protocolOptions?.reasoningEffort).toBe('high');
    expect(buildReasoningEffortCliArgs(claude)).toEqual(['--effort', 'high']);

    const legacyCodex: RuntimeProfile = {
      profileId: 'codex-exec',
      displayName: 'Legacy Codex Exec',
      protocolDriver: 'jsonl-cli',
      executable: 'codex',
      fixedArgs: [
        'exec',
        '--json',
        '-c',
        'model_reasoning_effort=medium',
      ],
      blockedArgs: ['exec', '--json'],
      mcpInjection: { mode: 'unsupported' },
    };
    const codex = resolveRuntimeProfile(
      {
        role: 'stage2_subagent',
        instanceId: 'legacy-codex-effort',
        presetId: 'codex-exec',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'xhigh',
      },
      [legacyCodex],
    );
    expect(codex.reasoningEffortConfigKey).toBe('model_reasoning_effort');
    expect(codex.fixedArgs).not.toContain('model_reasoning_effort=medium');
    expect(codex.protocolOptions).toMatchObject({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'xhigh',
    });
    expect(buildReasoningEffortCliArgs(codex)).toEqual([
      '-c',
      'model_reasoning_effort=xhigh',
    ]);
  });

  it('supports zero-code customProfile and custom ProtocolDriver registration', async () => {
    const customProfile: RuntimeProfile = {
      profileId: 'inhouse-ascend-agent',
      protocolDriver: 'custom',
      executable: 'ascend-agent',
      fixedArgs: ['--json'],
      blockedArgs: ['--json'],
      briefDelivery: { mode: 'prompt-prefix' },
      mcpInjection: { mode: 'unsupported' },
      resumeStrategy: { mode: 'none' },
    };

    const driverRegistry = new HarnessDriverRegistry();
    driverRegistry.registerDriver({
      protocolDriver: 'custom',
      createInstance: (instanceId, profile) =>
        new ScriptedHarnessInstance({
          instanceId,
          presetId: profile.profileId,
          protocolDriver: 'custom',
          profile,
          turns: [{ result: { outputText: 'custom ok', providerSessionId: 'cust-1' } }],
        }),
    });

    const bindings: RoleHarnessBinding[] = [
      {
        role: 'stage1_design',
        instanceId: 'inhouse-1',
        customProfile,
      },
    ];
    const harnessRegistry = new DefaultAgentHarnessRegistry(bindings, {
      driverRegistry,
    });

    const instance = harnessRegistry.resolveForRole('stage1_design');
    const handle = await instance.execute(createEnvelope());
    const result = await handle.result;
    expect(result.status).toBe('completed');
    expect(result.outputText).toBe('custom ok');
  });
});

describe('brief delivery & fail-closed MCP injection', () => {
  it('delivers all 5 brief modes cleanly and preserves existing workspace file content', async () => {
    const workDir = await makeTempDir('multiops-brief-');
    const claudeMdPath = path.join(workDir, 'CLAUDE.md');
    await fs.writeFile(claudeMdPath, '# User Rules\nKeep everything deterministic.\n', 'utf8');

    // 1. workspace-file on existing file
    const wsBrief = await prepareBriefDelivery({
      config: { mode: 'workspace-file', filename: 'CLAUDE.md', markerId: 'm1' },
      staticBriefMarkdown: 'Static Ascend Architecture Brief',
      perTurnPrompt: 'Run step 1',
      workingDirectory: workDir,
      dispatchId: 'd1',
    });
    const duringContent = await fs.readFile(claudeMdPath, 'utf8');
    expect(duringContent).toContain('# User Rules');
    expect(duringContent).toContain('<!-- MULTIOPS:BRIEF:START:m1 -->');
    expect(duringContent).toContain('Static Ascend Architecture Brief');
    await wsBrief.cleanup();
    const afterCleanup = await fs.readFile(claudeMdPath, 'utf8');
    expect(afterCleanup).toBe('# User Rules\nKeep everything deterministic.\n');

    // 2. workspace-file on non-existent file removes file on cleanup
    const newAgentsPath = path.join(workDir, 'AGENTS.md');
    const newWsBrief = await prepareBriefDelivery({
      config: { mode: 'workspace-file', filename: 'AGENTS.md', markerId: 'm2' },
      staticBriefMarkdown: 'New file brief',
      perTurnPrompt: 'Go',
      workingDirectory: workDir,
      dispatchId: 'd2',
    });
    expect(await fs.readFile(newAgentsPath, 'utf8')).toContain('New file brief');
    await newWsBrief.cleanup();
    await expect(fs.stat(newAgentsPath)).rejects.toThrow();

    // 3. temp-file-flag writes and cleans up temp file
    const tempBrief = await prepareBriefDelivery({
      config: { mode: 'temp-file-flag', flag: '--brief-file' },
      staticBriefMarkdown: 'Temp file brief content',
      perTurnPrompt: 'Go',
      workingDirectory: workDir,
      dispatchId: 'd3',
      tempDir: workDir,
    });
    expect(tempBrief.cliArgs[0]).toBe('--brief-file');
    expect(await fs.readFile(tempBrief.cliArgs[1]!, 'utf8')).toBe('Temp file brief content');
    await tempBrief.cleanup();
    await expect(fs.stat(tempBrief.cliArgs[1]!)).rejects.toThrow();

    // 4. inline-flag falls back on Windows when exceeding 32KB safety limit
    const hugeBrief = 'A'.repeat(30_000);
    const winFallback = await prepareBriefDelivery({
      config: { mode: 'inline-flag', flag: '--append-system-prompt', filename: 'CLAUDE.md' },
      staticBriefMarkdown: hugeBrief,
      perTurnPrompt: 'Go',
      workingDirectory: workDir,
      dispatchId: 'd4',
      platform: 'win32',
    });
    expect(winFallback.mode).toBe('workspace-file');
    expect(winFallback.cliArgs).toEqual([]);
    await winFallback.cleanup();

    // 5. prompt-prefix & acp-meta
    const prefixBrief = await prepareBriefDelivery({
      config: { mode: 'prompt-prefix' },
      staticBriefMarkdown: 'STABLE_PREFIX',
      perTurnPrompt: 'DYNAMIC_TURN',
      workingDirectory: workDir,
      dispatchId: 'd5',
    });
    expect(prefixBrief.promptText).toBe('STABLE_PREFIX\n\nDYNAMIC_TURN');

    const acpBrief = await prepareBriefDelivery({
      config: { mode: 'acp-meta' },
      staticBriefMarkdown: 'ACP_SYS',
      perTurnPrompt: 'ACP_TURN',
      workingDirectory: workDir,
      dispatchId: 'd6',
    });
    expect(acpBrief.acpMeta?.systemPrompt).toBe('ACP_SYS');
  });

  it('delivers claude-code briefs via temp-file-flag without polluting the working directory', async () => {
    const profile = getBuiltinPreset('claude-code')!;
    expect(profile.briefDelivery).toEqual({
      mode: 'temp-file-flag',
      flag: '--append-system-prompt-file',
    });

    const workDir = await makeTempDir('multiops-claude-brief-work-');
    const tempDir = await makeTempDir('multiops-claude-brief-temp-');
    const multilineBrief = '## 身份锚定\n- 你是 @executor\n\n第一行约束\n第二行约束\n';

    const [first, second] = await Promise.all([
      prepareBriefDelivery({
        config: profile.briefDelivery,
        staticBriefMarkdown: `${multilineBrief}dispatch-A`,
        perTurnPrompt: 'Turn A',
        workingDirectory: workDir,
        dispatchId: 'dispatch-A',
        platform: 'win32',
        avoidInlineNewlines: true,
        tempDir,
      }),
      prepareBriefDelivery({
        config: profile.briefDelivery,
        staticBriefMarkdown: `${multilineBrief}dispatch-B`,
        perTurnPrompt: 'Turn B',
        workingDirectory: workDir,
        dispatchId: 'dispatch-B',
        platform: 'win32',
        avoidInlineNewlines: true,
        tempDir,
      }),
    ]);

    expect(first.mode).toBe('temp-file-flag');
    expect(second.mode).toBe('temp-file-flag');
    expect(first.cliArgs[0]).toBe('--append-system-prompt-file');
    expect(second.cliArgs[0]).toBe('--append-system-prompt-file');
    expect(first.writtenFilePath).toBeDefined();
    expect(second.writtenFilePath).toBeDefined();
    expect(first.writtenFilePath).not.toBe(second.writtenFilePath);
    expect(await fs.readFile(first.writtenFilePath!, 'utf8')).toContain('dispatch-A');
    expect(await fs.readFile(second.writtenFilePath!, 'utf8')).toContain('dispatch-B');
    await expect(fs.stat(path.join(workDir, 'CLAUDE.md'))).rejects.toThrow();

    await first.cleanup();
    await second.cleanup();
    await expect(fs.stat(first.writtenFilePath!)).rejects.toThrow();
    await expect(fs.stat(second.writtenFilePath!)).rejects.toThrow();
  });

  it('keeps workspace-file managed blocks intact under concurrent dispatches and restores on cleanup', async () => {
    const workDir = await makeTempDir('multiops-brief-concurrent-');
    const countMarkers = (content: string, kind: 'START' | 'END'): number =>
      content.split(`<!-- MULTIOPS:BRIEF:${kind}:multiops-brief -->`).length - 1;
    const config = {
      mode: 'workspace-file' as const,
      filename: 'AGENTS.md',
      markerId: 'multiops-brief',
    };

    // Non-existent file: concurrent dispatches share one intact managed block and final cleanup removes it.
    const agentsPath = path.join(workDir, 'AGENTS.md');
    const [first, second] = await Promise.all([
      prepareBriefDelivery({
        config,
        staticBriefMarkdown: 'Concurrent brief A',
        perTurnPrompt: 'Turn A',
        workingDirectory: workDir,
        dispatchId: 'conc-a',
      }),
      prepareBriefDelivery({
        config,
        staticBriefMarkdown: 'Concurrent brief B',
        perTurnPrompt: 'Turn B',
        workingDirectory: workDir,
        dispatchId: 'conc-b',
      }),
    ]);
    const midContent = await fs.readFile(agentsPath, 'utf8');
    expect(countMarkers(midContent, 'START')).toBe(1);
    expect(countMarkers(midContent, 'END')).toBe(1);
    expect(midContent).toMatch(/Concurrent brief [AB]/);

    await first.cleanup();
    const afterFirst = await fs.readFile(agentsPath, 'utf8');
    expect(countMarkers(afterFirst, 'START')).toBe(1);
    expect(countMarkers(afterFirst, 'END')).toBe(1);
    expect(afterFirst).toContain('Concurrent brief B');
    expect(afterFirst).not.toContain('Concurrent brief A');

    await second.cleanup();
    await expect(fs.stat(agentsPath)).rejects.toThrow();

    // Pre-existing file: out-of-order cleanup restores the exact original content.
    const claudePath = path.join(workDir, 'CLAUDE.md');
    const original = '# User Rules\n\nKeep everything deterministic.\n';
    await fs.writeFile(claudePath, original, 'utf8');
    const claudeConfig = {
      mode: 'workspace-file' as const,
      filename: 'CLAUDE.md',
      markerId: 'multiops-brief',
    };
    const [existingFirst, existingSecond] = await Promise.all([
      prepareBriefDelivery({
        config: claudeConfig,
        staticBriefMarkdown: 'Existing A',
        perTurnPrompt: 'Turn A',
        workingDirectory: workDir,
        dispatchId: 'exist-a',
      }),
      prepareBriefDelivery({
        config: claudeConfig,
        staticBriefMarkdown: 'Existing B',
        perTurnPrompt: 'Turn B',
        workingDirectory: workDir,
        dispatchId: 'exist-b',
      }),
    ]);
    const duringExisting = await fs.readFile(claudePath, 'utf8');
    expect(duringExisting).toContain('# User Rules');
    expect(countMarkers(duringExisting, 'START')).toBe(1);
    expect(countMarkers(duringExisting, 'END')).toBe(1);

    await existingSecond.cleanup();
    const afterSecond = await fs.readFile(claudePath, 'utf8');
    expect(afterSecond).toContain('# User Rules');
    expect(afterSecond).toContain('Existing A');
    expect(afterSecond).not.toContain('Existing B');
    expect(countMarkers(afterSecond, 'START')).toBe(1);
    expect(countMarkers(afterSecond, 'END')).toBe(1);

    await existingFirst.cleanup();
    expect(await fs.readFile(claudePath, 'utf8')).toBe(original);
  });

  it('enforces fail-closed MCP injection and keeps CODEX_HOME un-isolated via -c', async () => {
    const tempDir = await makeTempDir('multiops-mcp-');
    const endpoint = createMockEndpoint();

    // Fail-closed when unsupported and endpoints non-empty
    await expect(
      prepareMcpInjection({
        profileId: 'codearts',
        config: { mode: 'unsupported' },
        endpoints: [endpoint],
        dispatchId: 'd-fail',
      }),
    ).rejects.toBeInstanceOf(McpInjectionUnsupportedError);

    // No-op when endpoints empty
    const noop = await prepareMcpInjection({
      profileId: 'codearts',
      config: { mode: 'unsupported' },
      endpoints: [],
      dispatchId: 'd-empty',
    });
    expect(noop.cliArgs).toEqual([]);

    // cli-json-file with strictFlag
    const jsonMcp = await prepareMcpInjection({
      profileId: 'claude-code',
      config: {
        mode: 'cli-json-file',
        flag: '--mcp-config',
        strictFlag: '--strict-mcp-config',
      },
      endpoints: [endpoint],
      dispatchId: 'd-json',
      tempDir,
    });
    expect(jsonMcp.cliArgs).toContain('--mcp-config');
    expect(jsonMcp.cliArgs).toContain('--strict-mcp-config');
    expect(jsonMcp.allowedTools).toEqual([
      'mcp__multiops_relay_1__ascend_build',
      'mcp__multiops_relay_1__ascend_verify',
    ]);
    const parsedJson = JSON.parse(await fs.readFile(jsonMcp.writtenFilePath!, 'utf8'));
    expect(parsedJson.mcpServers.multiops_relay_1.url).toBe(endpoint.url);
    await jsonMcp.cleanup();

    // home-config-toml with Codex -c overrides does NOT set CODEX_HOME
    const codexMcp = await prepareMcpInjection({
      profileId: 'codex',
      config: { mode: 'home-config-toml', flag: '-c', homeEnvVar: 'CODEX_HOME' },
      endpoints: [endpoint],
      dispatchId: 'd-codex',
      tempDir,
    });
    expect(codexMcp.env.CODEX_HOME).toBeUndefined();
    expect(codexMcp.cliArgs).toContain('-c');
    expect(codexMcp.cliArgs.some((a) => a.includes('mcp_servers.multiops_relay_1.url='))).toBe(true);
    expect(Object.values(codexMcp.env)).toContain(endpoint.bearerToken);
  });

  it('pre-approves scoped MCP tools in claude-code read-only sessions and raises MCP timeout', () => {
    const profile = getBuiltinPreset('claude-code')!;
    expect(profile.env?.MCP_TOOL_TIMEOUT).toBe('1200000');
    expect(profile.permissionPolicy?.allowedToolsFlag).toBe('--allowedTools');
    const readOnlyArgs = buildPermissionCliArgs(profile, 'read_only', {
      allowedTools: ['mcp__multiops_relay_1__team_send', 'mcp__multiops_relay_1__op_deliver'],
    });
    expect(readOnlyArgs).toEqual(
      expect.arrayContaining([
        '--permission-mode',
        'dontAsk',
        '--allowedTools',
        'mcp__multiops_relay_1__team_send,mcp__multiops_relay_1__op_deliver',
      ]),
    );
    const writeArgs = buildPermissionCliArgs(profile, 'workspace_write', {
      allowedTools: ['mcp__multiops_relay_1__team_send'],
    });
    expect(writeArgs).toEqual(expect.arrayContaining(['--permission-mode', 'bypassPermissions']));
    expect(writeArgs).not.toContain('--allowedTools');
  });

  it('filters in-process placeholder relay URLs before CLI/ACP injection', async () => {
    const tempDir = await makeTempDir('multiops-mcp-placeholder-');
    const placeholder = createMockEndpoint({
      endpointId: 'placeholder-relay',
      url: 'mcp://local-relay/placeholder-relay',
    });
    const empty = await prepareMcpInjection({
      profileId: 'claude-code',
      config: { mode: 'unsupported' },
      endpoints: [placeholder],
      dispatchId: 'd-placeholder',
      tempDir,
    });
    expect(empty.cliArgs).toEqual([]);
    expect(empty.acpMcpServers).toEqual([]);
    expect(empty.writtenFilePath).toBeUndefined();
    expect(await fs.readdir(tempDir)).toEqual([]);

    const real = createMockEndpoint();
    const mixed = await prepareMcpInjection({
      profileId: 'claude-code',
      config: { mode: 'cli-json-file', flag: '--mcp-config', strictFlag: '--strict-mcp-config' },
      endpoints: [placeholder, real],
      dispatchId: 'd-mixed',
      tempDir,
    });
    const parsed = JSON.parse(await fs.readFile(mixed.writtenFilePath!, 'utf8')) as {
      mcpServers: Record<string, { url: string }>;
    };
    expect(Object.values(parsed.mcpServers)).toHaveLength(1);
    expect(Object.values(parsed.mcpServers)[0]?.url).toBe(real.url);

    const acp = await prepareMcpInjection({
      profileId: 'acp',
      config: { mode: 'acp-session-servers' },
      endpoints: [placeholder],
      dispatchId: 'd-acp-placeholder',
    });
    expect(acp.acpMcpServers).toEqual([]);
  });
});

describe('protocol drivers via ReplayTransport & injectable fetch', () => {
  it('ACP driver handles CodeBuddy dialect, tool events, permissions, usage, and structured output', async () => {
    const profile = getBuiltinPreset('codebuddy')!;
    const workDir = await makeTempDir('multiops-acp-');
    let capturedTransport: ReplayTransport | undefined;

    const driver = new AcpProtocolDriver({
      transportFactory: (spawnOpts) => {
        const t = new ReplayTransport(spawnOpts, {
          onWrite: (line, transport) => {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.method === 'initialize') {
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: 1 },
              });
            } else if (msg.method === 'session/new') {
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: 'cb-sess-100' },
              });
            } else if (msg.method === 'session/prompt') {
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'cb-sess-100',
                  update: {
                    sessionUpdate: 'agent_thought_chunk',
                    content: { type: 'text', text: 'Checking UB tiling...' },
                  },
                },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'cb-sess-100',
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tc-1',
                    title: 'Terminal',
                    rawInput: { cmd: 'bisheng --version' },
                    _meta: { 'codebuddy.ai/toolName': 'ascend_bash' },
                  },
                },
              });
              // Request permission from host
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                id: 'perm-1',
                method: 'session/request_permission',
                params: {
                  toolCall: { kind: 'execute' },
                  options: [{ kind: 'allow_once', optionId: 'allow_once' }],
                },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'cb-sess-100',
                  update: {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: 'tc-1',
                    status: 'completed',
                    rawOutput: 'command failed',
                    _meta: { 'codebuddy.ai/rawResponse': { exitCode: 2 } },
                  },
                },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'cb-sess-100',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: {
                      type: 'text',
                      text: '{"score": 98, "summary": "done"}',
                    },
                  },
                },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'cb-sess-100',
                  update: {
                    sessionUpdate: 'usage_update',
                    inputTokens: 120,
                    outputTokens: 45,
                  },
                },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { stopReason: 'end_turn' },
              });
            }
          },
        });
        capturedTransport = t;
        return t;
      },
    });

    const instance = driver.createInstance('cb-1', profile);
    const schema = z.object({ score: z.number(), summary: z.string() });
    const handle = await instance.execute<{ score: number; summary: string }>(
      createEnvelope({
        workingDirectory: workDir,
        mcpEndpoints: [createMockEndpoint()],
        outputSchema: schema,
      }),
    );

    const events = [];
    for await (const ev of handle.events) {
      events.push(ev);
    }
    const res = await handle.result;

    expect(res.status).toBe('completed');
    expect(res.providerSessionId).toBe('cb-sess-100');
    expect(res.structuredOutput).toEqual({ score: 98, summary: 'done' });
    expect(res.usage).toEqual({ inputTokens: 120, outputTokens: 45, cachedTokens: undefined });

    const toolStarted = events.find((e) => e.type === 'tool.started');
    expect(toolStarted && toolStarted.type === 'tool.started' && toolStarted.toolName).toBe(
      'ascend_bash',
    );
    const toolFinished = events.find((e) => e.type === 'tool.finished');
    // CodeBuddy _meta exitCode=2 overrides status='completed' to ok: false
    expect(toolFinished && toolFinished.type === 'tool.finished' && toolFinished.ok).toBe(
      false,
    );
    // Permission response was sent back
    expect(
      capturedTransport?.writtenJson.some(
        (m) => m.id === 'perm-1' && (m.result as Record<string, unknown>)?.outcome !== undefined,
      ),
    ).toBe(true);
    // Workspace brief file CODEBUDDY.local.md was cleaned up
    await expect(fs.stat(path.join(workDir, 'CODEBUDDY.local.md'))).rejects.toThrow();
  });

  it('ACP driver returns resumeRejected=true on session not found and Qoder dialect promotes stderr 4xx', async () => {
    const profile = getBuiltinPreset('qoder')!;
    const driver = new AcpProtocolDriver({
      transportFactory: (spawnOpts) =>
        new ReplayTransport(spawnOpts, {
          onWrite: (line, transport) => {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.method === 'initialize') {
              transport.pushStdoutJson({ jsonrpc: '2.0', id: msg.id, result: {} });
            } else if (msg.method === 'session/resume') {
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32002, message: 'Resource not found: session gone' },
              });
            }
          },
        }),
    });

    const instance = driver.createInstance('qoder-1', profile);
    const handle = await instance.execute(
      createEnvelope({ resumeSessionId: 'stale-sess-99' }),
    );
    const res = await handle.result;
    expect(res.status).toBe('failed');
    expect(res.resumeRejected).toBe(true);
    expect(res.errorCode).toBe('RESUME_REJECTED');

    // Qoder stderr 4xx promotion test
    const driver4xx = new AcpProtocolDriver({
      transportFactory: (spawnOpts) =>
        new ReplayTransport(spawnOpts, {
          onWrite: (line, transport) => {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.method === 'initialize') {
              transport.pushStdoutJson({ jsonrpc: '2.0', id: msg.id, result: {} });
            } else if (msg.method === 'session/new') {
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: 'q-1' },
              });
            } else if (msg.method === 'session/prompt') {
              transport.pushStderrLine('HTTP/1.1 401 Unauthorized: invalid_api_key');
              transport.pushStdoutJson({ jsonrpc: '2.0', id: msg.id, result: {} });
            }
          },
        }),
    });
    const inst4xx = driver4xx.createInstance('qoder-2', profile);
    const h4xx = await inst4xx.execute(createEnvelope());
    const r4xx = await h4xx.result;
    expect(r4xx.status).toBe('failed');
    expect(r4xx.errorCode).toBe('AUTH_FAILED');
  });

  it('Stream-JSON driver parses Claude NDJSON, handles control_request, steer, and RESUME_REJECTED', async () => {
    const baseProfile = getBuiltinPreset('claude-code')!;
    const profile: RuntimeProfile = {
      ...baseProfile,
      protocolOptions: { ...baseProfile.protocolOptions, reasoningEffort: 'high' },
    };
    let capturedTransport: ReplayTransport | undefined;

    const driver = new StreamJsonProtocolDriver({
      transportFactory: (spawnOpts) => {
        const t = new ReplayTransport(spawnOpts, {
          onWrite: (line, transport) => {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.type === 'user') {
              const content = (msg.message as Record<string, unknown>).content;
              if (content === 'Optimize vector add kernel.') {
                transport.pushStdoutJson({
                  type: 'system',
                  subtype: 'init',
                  session_id: 'claude-sess-1',
                });
                transport.pushStdoutJson({
                  type: 'assistant',
                  message: {
                    content: [
                      { type: 'thinking', thinking: 'Analyzing memory layout' },
                      {
                        type: 'tool_use',
                        id: 'tu-1',
                        name: 'ascend_build',
                        input: { branchId: 'arch-0' },
                      },
                    ],
                  },
                });
                transport.pushStdoutJson({
                  type: 'control_request',
                  request_id: 'ctrl-1',
                  request: { subtype: 'can_use_tool', tool_name: 'Bash' },
                });
              }
            } else if (msg.type === 'control_response') {
              transport.pushStdoutJson({
                type: 'user',
                message: {
                  content: [
                    { type: 'tool_result', tool_use_id: 'tu-1', content: 'Build OK' },
                  ],
                },
              });
              transport.pushStdoutJson({
                type: 'assistant',
                message: {
                  content: [{ type: 'text', text: 'Kernel built successfully.' }],
                },
              });
              transport.pushStdoutJson({
                type: 'result',
                subtype: 'success',
                session_id: 'claude-sess-1',
                result: 'Kernel built successfully.',
                usage: {
                  input_tokens: 200,
                  output_tokens: 50,
                  cache_read_input_tokens: 150,
                },
              });
            }
          },
        });
        capturedTransport = t;
        return t;
      },
    });

    const instance = driver.createInstance('claude-main', profile);
    const handle = await instance.execute(
      createEnvelope({
        mcpEndpoints: [createMockEndpoint()],
      }),
    );

    const events = [];
    for await (const ev of handle.events) {
      events.push(ev);
    }
    const res = await handle.result;

    expect(res.status).toBe('completed');
    expect(res.providerSessionId).toBe('claude-sess-1');
    expect(res.outputText).toBe('Kernel built successfully.');
    expect(res.usage).toEqual({
      inputTokens: 200,
      outputTokens: 50,
      cachedTokens: 150,
    });
    expect(capturedTransport?.spawnOptions.args).toContain('--strict-mcp-config');
    expect(capturedTransport?.spawnOptions.args).toContain('--disallowedTools');
    expect(capturedTransport?.spawnOptions.args).toEqual(
      expect.arrayContaining(['--effort', 'high']),
    );
    expect(
      capturedTransport?.writtenJson.some(
        (m) => m.type === 'control_response',
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === 'tool.finished' && e.ok)).toBe(true);

    // RESUME_REJECTED test
    const resumeDriver = new StreamJsonProtocolDriver({
      transportFactory: (spawnOpts) =>
        new ReplayTransport(spawnOpts, {
          exitCode: 1,
          onWrite: (_line, transport) => {
            transport.pushStdoutJson({
              type: 'result',
              subtype: 'error',
              is_error: true,
              errors: ['No conversation found with session ID stale-1'],
            });
          },
        }),
    });
    const resumeHandle = await resumeDriver
      .createInstance('claude-resume', profile)
      .execute(createEnvelope({ resumeSessionId: 'stale-1' }));
    const resumeRes = await resumeHandle.result;
    expect(resumeRes.status).toBe('failed');
    expect(resumeRes.resumeRejected).toBe(true);
    expect(resumeRes.errorCode).toBe('RESUME_REJECTED');
  });

  it('App-Server driver supports Codex JSON-RPC and ZCode unframed dialect', async () => {
    const codexProfile = resolveRuntimeProfile({
      role: 'stage2_subagent',
      instanceId: 'codex-high',
      presetId: 'codex',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
    });
    let codexTransport: ReplayTransport | undefined;
    let codexThreadParams: Record<string, unknown> | undefined;
    let codexTurnParams: Record<string, unknown> | undefined;

    const codexDriver = new AppServerProtocolDriver({
      transportFactory: (spawnOpts) => {
        const t = new ReplayTransport(spawnOpts, {
          onWrite: (line, transport) => {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.method === 'initialize') {
              transport.pushStdoutJson({ jsonrpc: '2.0', id: msg.id, result: {} });
            } else if (msg.method === 'thread/start') {
              codexThreadParams = msg.params as Record<string, unknown>;
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { thread: { id: 'thread-codex-1' } },
              });
            } else if (msg.method === 'turn/start') {
              codexTurnParams = msg.params as Record<string, unknown>;
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                id: msg.id,
                result: { turn: { id: 'turn-1' } },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'item/started',
                params: {
                  item: { id: 'cmd-1', type: 'commandExecution', command: 'msprof' },
                },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'item/completed',
                params: {
                  item: {
                    id: 'cmd-1',
                    type: 'commandExecution',
                    status: 'completed',
                    exitCode: 0,
                  },
                },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'item/agentMessage/delta',
                params: { itemId: 'msg-1', delta: 'Codex optimized tiling.' },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'thread/tokenUsage/updated',
                params: {
                  tokenUsage: { total: { inputTokens: 88, outputTokens: 22 } },
                },
              });
              transport.pushStdoutJson({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: { turn: { id: 'turn-1', status: 'completed' } },
              });
            }
          },
        });
        codexTransport = t;
        return t;
      },
    });

    const workDir = await makeTempDir('multiops-codex-');
    const codexInst = codexDriver.createInstance('codex-high', codexProfile);
    const codexHandle = await codexInst.execute(
      createEnvelope({
        workingDirectory: workDir,
        mcpEndpoints: [createMockEndpoint()],
      }),
    );
    const codexRes = await codexHandle.result;
    expect(codexRes.status).toBe('completed');
    expect(codexRes.providerSessionId).toBe('thread-codex-1');
    expect(codexRes.outputText).toBe('Codex optimized tiling.');
    expect(codexTransport?.spawnOptions.env?.CODEX_HOME).toBeUndefined();
    expect(codexTransport?.spawnOptions.args).toContain('-c');
    expect(codexTransport?.spawnOptions.args).toEqual(
      expect.arrayContaining(['-c', 'model_reasoning_effort=high']),
    );
    expect(codexThreadParams).toMatchObject({ model: 'gpt-6.2-sol' });
    expect(codexTurnParams).toMatchObject({ effort: 'high' });

    // ZCode unframed dialect (no "jsonrpc": "2.0" header on wire)
    const zcodeProfile = getBuiltinPreset('zcode')!;
    let zcodeTransport: ReplayTransport | undefined;
    const zcodeDriver = new AppServerProtocolDriver({
      transportFactory: (spawnOpts) => {
        const t = new ReplayTransport(spawnOpts, {
          onWrite: (line, transport) => {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.method === 'initialize') {
              transport.pushStdoutJson({ id: msg.id, result: {} });
            } else if (msg.method === 'thread/start') {
              transport.pushStdoutJson({
                id: msg.id,
                result: { thread: { id: 'z-thread-1' } },
              });
            } else if (msg.method === 'turn/start') {
              transport.pushStdoutJson({
                id: msg.id,
                result: { turn: { id: 'z-turn-1' } },
              });
              transport.pushStdoutJson({
                method: 'item/agentMessage/delta',
                params: { itemId: 'm1', delta: 'Unframed OK' },
              });
              transport.pushStdoutJson({
                method: 'turn/completed',
                params: { turn: { id: 'z-turn-1', status: 'completed' } },
              });
            }
          },
        });
        zcodeTransport = t;
        return t;
      },
    });

    const zHandle = await zcodeDriver
      .createInstance('zcode-1', zcodeProfile)
      .execute(createEnvelope({ workingDirectory: workDir }));
    const zRes = await zHandle.result;
    expect(zRes.status).toBe('completed');
    expect(zRes.outputText).toBe('Unframed OK');
    expect(zcodeTransport?.writtenJson.every((m) => m.jsonrpc === undefined)).toBe(true);
  });

  it('JSONL CLI driver parses streaming JSONL and validates structured output', async () => {
    const profile = getBuiltinPreset('codearts')!;
    const workDir = await makeTempDir('multiops-jsonl-');
    const driver = new JsonlCliProtocolDriver({
      transportFactory: (spawnOpts) =>
        new ReplayTransport(spawnOpts, {
          initialStdoutLines: [
            JSON.stringify({ type: 'session.started', sessionId: 'ca-1' }),
            JSON.stringify({
              type: 'tool.started',
              callId: 't1',
              toolName: 'compile',
              argsSummary: 'bisheng',
            }),
            JSON.stringify({
              type: 'tool.finished',
              callId: 't1',
              ok: true,
              resultSummary: '0 errors',
              durationMs: 15,
            }),
            JSON.stringify({
              type: 'text.delta',
              text: '{"passed": true, "latencyUs": 12.5}',
            }),
          ],
        }),
    });

    const schema = z.object({ passed: z.boolean(), latencyUs: z.number() });
    const handle = await driver
      .createInstance('codearts-1', profile)
      .execute<{ passed: boolean; latencyUs: number }>(
        createEnvelope({ workingDirectory: workDir, outputSchema: schema }),
      );
    const res = await handle.result;
    expect(res.status).toBe('completed');
    expect(res.providerSessionId).toBe('ca-1');
    expect(res.structuredOutput).toEqual({ passed: true, latencyUs: 12.5 });
  });

  it('treats a reconnect error as transient when the turn later completes successfully', async () => {
    const profile = getBuiltinPreset('codearts')!;
    const workDir = await makeTempDir('multiops-jsonl-reconnect-ok-');
    const driver = new JsonlCliProtocolDriver({
      transportFactory: (spawnOpts) =>
        new ReplayTransport(spawnOpts, {
          exitCode: 0,
          initialStdoutLines: [
            JSON.stringify({
              type: 'error',
              message:
                'Reconnecting... 3/5 (stream disconnected before completion: tls handshake eof)',
            }),
            JSON.stringify({ type: 'text.delta', text: 'Recovered output' }),
            JSON.stringify({ type: 'turn.completed' }),
          ],
        }),
    });
    const res = await driver
      .createInstance('codearts-reconnect-ok', profile)
      .execute(createEnvelope({ workingDirectory: workDir })).then((h) => h.result);
    expect(res.status).toBe('completed');
    expect(res.outputText).toContain('Recovered output');
  });

  it('fails when a reconnect error never sees a successful terminal event', async () => {
    const profile = getBuiltinPreset('codearts')!;
    const workDir = await makeTempDir('multiops-jsonl-reconnect-no-terminal-');
    const driver = new JsonlCliProtocolDriver({
      transportFactory: (spawnOpts) =>
        new ReplayTransport(spawnOpts, {
          exitCode: 0,
          initialStdoutLines: [
            JSON.stringify({
              type: 'error',
              message: 'Reconnecting... 3/5 (stream disconnected before completion: eof)',
            }),
            JSON.stringify({ type: 'text.delta', text: 'Partial output' }),
          ],
        }),
    });
    const res = await driver
      .createInstance('codearts-reconnect-no-terminal', profile)
      .execute(createEnvelope({ workingDirectory: workDir })).then((h) => h.result);
    expect(res.status).toBe('failed');
  });

  it('keeps permanent errors fatal after reconnects and terminal failures', async () => {
    const profile = getBuiltinPreset('codearts')!;
    const workDir = await makeTempDir('multiops-jsonl-reconnect-permanent-');
    const failedTurnDriver = new JsonlCliProtocolDriver({
      transportFactory: (spawnOpts) =>
        new ReplayTransport(spawnOpts, {
          exitCode: 0,
          initialStdoutLines: [
            JSON.stringify({
              type: 'error',
              message: 'Reconnecting... 2/5 (stream disconnected before completion: eof)',
            }),
            JSON.stringify({ type: 'turn.failed', message: 'provider gave up' }),
          ],
        }),
    });
    const failedTurn = await failedTurnDriver
      .createInstance('codearts-reconnect-failed', profile)
      .execute(createEnvelope({ workingDirectory: workDir })).then((h) => h.result);
    expect(failedTurn.status).toBe('failed');

    const permanentDriver = new JsonlCliProtocolDriver({
      transportFactory: (spawnOpts) =>
        new ReplayTransport(spawnOpts, {
          exitCode: 0,
          initialStdoutLines: [
            JSON.stringify({ type: 'error', message: 'authentication failed' }),
            JSON.stringify({ type: 'turn.completed' }),
          ],
        }),
    });
    const permanent = await permanentDriver
      .createInstance('codearts-permanent', profile)
      .execute(createEnvelope({ workingDirectory: workDir })).then((h) => h.result);
    expect(permanent.status).toBe('failed');
  });

  it('Direct LLM API driver executes OpenAI & Anthropic tool loops with scoped MCP endpoints', async () => {
    const profile = getBuiltinPreset('direct-llm-api')!;
    let openaiTurn = 0;

    const openaiDriver = new DirectLlmApiProtocolDriver({
      fetchImpl: async () => {
        openaiTurn += 1;
        if (openaiTurn === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call-1',
                        type: 'function',
                        function: {
                          name: 'ascend_build',
                          arguments: '{"branchId":"arch-0"}',
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 50, completion_tokens: 15 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '{"status":"ready","evals":1}',
                },
              },
            ],
            usage: { prompt_tokens: 80, completion_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const invokerCalls: string[] = [];
    const endpoint = createMockEndpoint({
      invokeTool: async (call) => {
        invokerCalls.push(call.toolName);
        return { ok: true, output: { buildOk: true }, textSummary: 'build ok' };
      },
    });

    const handle = await openaiDriver.createInstance('llm-1', profile).execute(
      createEnvelope({
        mcpEndpoints: [endpoint],
        outputSchema: z.object({ status: z.string(), evals: z.number() }),
      }),
    );
    const res = await handle.result;
    expect(res.status).toBe('completed');
    expect(invokerCalls).toEqual(['ascend_build']);
    expect(res.structuredOutput).toEqual({ status: 'ready', evals: 1 });
    expect(res.usage).toEqual({
      inputTokens: 130,
      outputTokens: 35,
      cachedTokens: undefined,
    });

    // Anthropic error handling check
    const anthropicProfile: RuntimeProfile = {
      ...profile,
      protocolOptions: { apiFormat: 'anthropic', apiKey: 'test-key' },
    };
    const anthropicDriver = new DirectLlmApiProtocolDriver({
      fetchImpl: async () =>
        new Response('rate limit exceeded', { status: 429 }),
    });
    const errRes = await (
      await anthropicDriver.createInstance('llm-ant', anthropicProfile).execute(createEnvelope())
    ).result;
    expect(errRes.status).toBe('failed');
    expect(errRes.errorCode).toBe('RATE_LIMITED');
  });

  it('passes reasoning effort to OpenAI and maps Anthropic thinking budgets', async () => {
    const openaiBodies: Array<Record<string, unknown>> = [];
    const openaiProfile = resolveRuntimeProfile({
      role: 'stage2_leader',
      instanceId: 'llm-reasoning-openai',
      presetId: 'direct-llm-api',
      reasoningEffort: 'high',
      envOverrides: { OPENAI_API_KEY: 'test-key' },
    });
    expect(openaiProfile.protocolOptions?.reasoningEffort).toBe('high');
    const openaiDriver = new DirectLlmApiProtocolDriver({
      fetchImpl: async (_url, init) => {
        openaiBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'done' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const openaiRes = await (
      await openaiDriver
        .createInstance('llm-reasoning-openai', openaiProfile)
        .execute(createEnvelope())
    ).result;
    expect(openaiRes.status).toBe('completed');
    expect(openaiBodies[0]).toMatchObject({ reasoning_effort: 'high' });

    const anthropicBodies: Array<Record<string, unknown>> = [];
    const anthropicResolved = resolveRuntimeProfile({
      role: 'stage2_leader',
      instanceId: 'llm-reasoning-anthropic',
      presetId: 'direct-llm-api',
      reasoningEffort: 'high',
    });
    const anthropicProfile: RuntimeProfile = {
      ...anthropicResolved,
      protocolOptions: {
        ...anthropicResolved.protocolOptions,
        apiFormat: 'anthropic',
        apiKey: 'test-key',
        maxTokens: 4096,
        temperature: 0.2,
        reasoningEffort: 'high',
      },
    };
    const anthropicDriver = new DirectLlmApiProtocolDriver({
      fetchImpl: async (_url, init) => {
        anthropicBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'done' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const anthropicRes = await (
      await anthropicDriver
        .createInstance('llm-reasoning-anthropic', anthropicProfile)
        .execute(createEnvelope())
    ).result;
    expect(anthropicRes.status).toBe('completed');
    expect(anthropicBodies[0]).toMatchObject({
      thinking: { type: 'enabled', budget_tokens: 16_384 },
    });
    expect(anthropicBodies[0]?.max_tokens).toBe(18_432);
    expect(anthropicBodies[0]).not.toHaveProperty('temperature');
  });
});

describe('real subprocess tree spawn and abort termination', () => {
  it('spawns a real Node child process tree and terminates it cleanly on handle.abort()', async () => {
    const workDir = await makeTempDir('multiops-proc-');
    const customStreamProfile: RuntimeProfile = {
      profileId: 'node-sim-cli',
      protocolDriver: 'stream-json',
      executable: process.execPath,
      fixedArgs: [
        '-e',
        [
          'const { spawn } = require("node:child_process");',
          'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
          'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "real-proc-1" }));',
          'setInterval(() => {}, 1000);',
        ].join(' '),
      ],
      blockedArgs: [],
      mcpInjection: { mode: 'unsupported' },
      resumeStrategy: { mode: 'none' },
    };

    const driver = new StreamJsonProtocolDriver();
    const instance = driver.createInstance('real-proc', customStreamProfile);
    const handle = await instance.execute(
      createEnvelope({
        workingDirectory: workDir,
        timeoutMs: 15_000,
      }),
    );

    const iterator = handle.events[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toMatchObject({
      type: 'session.started',
      providerSessionId: 'real-proc-1',
    });

    await handle.abort('user_cancelled');
    const res = await handle.result;
    expect(res.status).toBe('interrupted');
    expect(res.errorCode).toBe('ABORTED');
  }, 15_000);

  it('kills a hanging real subprocess when timeoutMs expires', async () => {
    const workDir = await makeTempDir('multiops-timeout-');
    const slowProfile: RuntimeProfile = {
      profileId: 'node-slow-cli',
      protocolDriver: 'jsonl-cli',
      executable: process.execPath,
      fixedArgs: ['-e', 'setInterval(() => {}, 1000);'],
      blockedArgs: [],
      mcpInjection: { mode: 'unsupported' },
      resumeStrategy: { mode: 'none' },
    };

    const driver = new JsonlCliProtocolDriver();
    const handle = await driver.createInstance('slow-1', slowProfile).execute(
      createEnvelope({
        workingDirectory: workDir,
        timeoutMs: 250,
      }),
    );

    const res = await handle.result;
    expect(res.status).toBe('timeout');
    expect(res.errorCode).toBe('REQUEST_TIMEOUT');
  }, 10_000);
});

describe('HarnessSessionRegistry, native resume commands, and cross-harness delegation', () => {
  it('generates native resume commands and enforces ownership handoff state machine', () => {
    expect(
      buildNativeResumeCommand(getBuiltinPreset('claude-code')!, 's-1', '/repo')?.command,
    ).toBe('claude --resume s-1');
    expect(
      buildNativeResumeCommand(getBuiltinPreset('codex')!, 't-2', '/repo')?.command,
    ).toBe('codex resume t-2');
    expect(
      buildNativeResumeCommand(getBuiltinPreset('qoder')!, 'q-3', '/repo')?.command,
    ).toBe('qodercli --resume q-3');
    expect(
      buildNativeResumeCommand(getBuiltinPreset('workbuddy')!, 'w-4', '/repo')?.command,
    ).toBe('workbuddy --resume w-4');
    expect(
      buildNativeResumeCommand(getBuiltinPreset('codebuddy')!, 'c-5', '/repo')?.command,
    ).toBe('codebuddy --resume c-5');

    const registry = new HarnessSessionRegistry();
    const codexProfile = getBuiltinPreset('codex')!;

    registry.registerDispatch({
      dispatchId: 'disp-root',
      taskId: 'task-1',
      branchId: 'arch-0',
      role: 'stage2_leader',
      instanceId: 'codex-main',
      presetId: 'codex',
      protocolDriver: 'app-server',
      workingDirectory: '/repo',
    });

    // Cannot hand off while managed_running
    expect(() => registry.handoffToUser('disp-root')).toThrow(SessionOwnershipError);

    // Early pin populates nativeResumeCommand immediately
    const pinned = registry.pinProviderSession('disp-root', 'thread-xyz', codexProfile);
    expect(pinned.providerSessionId).toBe('thread-xyz');
    expect(pinned.nativeResumeCommand).toBe('codex resume thread-xyz');

    registry.markIdle('disp-root');
    const handedOff = registry.handoffToUser('disp-root');
    expect(handedOff.ownershipState).toBe('handed_off_to_user');

    // Host cannot execute while handed off to user
    expect(() => registry.assertCanExecute('disp-root')).toThrow(SessionOwnershipError);

    // Reclaim restores managed_idle and re-allows host execution
    const reclaimed = registry.reclaimFromUser('disp-root');
    expect(reclaimed.ownershipState).toBe('managed_idle');
    expect(registry.assertCanExecute('disp-root').ownershipState).toBe('managed_idle');
    expect(registry.listByTask('task-1')).toHaveLength(1);
  });

  it('supports antigravity ACP and codex-exec JSONL presets plus Windows .cmd command resolution', async () => {
    const agyProfile = getBuiltinPreset('antigravity')!;
    expect(agyProfile.protocolDriver).toBe('acp');
    expect(agyProfile.executable).toBe('agy');
    expect(agyProfile.fixedArgs).toEqual(['acp', '--dangerously-skip-permissions']);
    expect(agyProfile.briefDelivery).toEqual({
      mode: 'workspace-file',
      filename: 'AGENTS.md',
      markerId: 'multiops-brief',
    });
    expect(agyProfile.mcpInjection).toEqual({ mode: 'acp-session-servers' });
    expect(agyProfile.resumeStrategy?.mode).toBe('acp-resume');

    const codexExecProfile = getBuiltinPreset('codex-exec')!;
    expect(codexExecProfile.protocolDriver).toBe('jsonl-cli');
    expect(codexExecProfile.executable).toBe('codex');
    expect(codexExecProfile.fixedArgs).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
    ]);

    const workDir = await makeTempDir('multiops-codex-exec-');
    const codexExecResolved = resolveRuntimeProfile({
      role: 'stage2_subagent',
      instanceId: 'codex-exec-1',
      presetId: 'codex-exec',
      reasoningEffort: 'xhigh',
    });
    let codexExecTransport: ReplayTransport | undefined;
    const codexExecDriver = new JsonlCliProtocolDriver({
      transportFactory: (spawnOpts) => {
        const t = new ReplayTransport(spawnOpts, {
          autoCloseOnStdinClose: false,
          onCloseStdin: (t) => {
            t.pushStdoutJson({ type: 'thread.started', thread_id: 'codex-exec-thread-1' });
            t.pushStdoutJson({ type: 'turn.started' });
            t.pushStdoutJson({
              type: 'item.started',
              item: { id: 'cmd-1', type: 'command_execution', command: 'bisheng --version' },
            });
            t.pushStdoutJson({
              type: 'item.completed',
              item: { id: 'cmd-1', type: 'command_execution', status: 'completed', exit_code: 0 },
            });
            t.pushStdoutJson({
              type: 'item.completed',
              item: { id: 'msg-1', type: 'agent_message', text: '{"ok": true}' },
            });
            t.pushStdoutJson({
              type: 'turn.completed',
              usage: { input_tokens: 120, cached_input_tokens: 80, output_tokens: 5 },
            });
            t.finish(0);
          },
        });
        codexExecTransport = t;
        return t;
      },
    });

    const OutputSchema = z.object({ ok: z.boolean() });
    const handle = await codexExecDriver
      .createInstance('codex-exec-1', codexExecResolved)
      .execute(
        createEnvelope({
          workingDirectory: workDir,
          perTurnPrompt: 'Reply with JSON {"ok": true}',
          outputSchema: OutputSchema,
        }),
      );
    const seenEvents: string[] = [];
    for await (const ev of handle.events) {
      seenEvents.push(ev.type);
    }
    const res = await handle.result;
    expect(res.status).toBe('completed');
    expect(res.providerSessionId).toBe('codex-exec-thread-1');
    expect(res.structuredOutput).toEqual({ ok: true });
    expect(res.usage).toEqual({ inputTokens: 120, outputTokens: 5, cachedTokens: 80 });
    expect(codexExecTransport?.spawnOptions.args).toEqual(
      expect.arrayContaining(['-c', 'model_reasoning_effort=xhigh']),
    );
    expect(seenEvents).toEqual([
      'session.started',
      'tool.started',
      'tool.finished',
      'text.delta',
      'usage.updated',
      'turn.terminal',
    ]);

    if (process.platform === 'win32') {
      const fakeBin = await makeTempDir('multiops-win-cmd-');
      const fakeCmd = path.join(fakeBin, 'demo-cli.cmd');
      await fs.writeFile(fakeCmd, '@echo off\r\necho ok\r\n', 'utf8');
      const resolved = resolveCommandForSpawn('demo-cli', ['--flag', '{"a": 1}'], {
        PATH: fakeBin,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      });
      expect(resolved.isBatch).toBe(true);
      expect(resolved.windowsVerbatimArguments).toBe(true);
      expect(resolved.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(resolved.args[3]!.toLowerCase()).toContain('demo-cli.cmd');
    }
  });
});

describe('stage skill install dirs for all 18 presets', () => {
  it('maps native discovery locations and leaves the rest on brief delivery', () => {
    const expected: Record<string, string | undefined> = {
      'claude-code': '.claude/skills',
      codex: '.agents/skills',
      'codex-exec': '.agents/skills',
      antigravity: '.agents/skills',
      'qwen-code': '.agents/skills',
      kimi: '.agents/skills',
      opencode: '.agents/skills',
      codebuddy: '.codebuddy/skills',
      'codebuddy-stream': '.codebuddy/skills',
      qoder: undefined,
      'qoder-cn': undefined,
      'qoder-stream': undefined,
      workbuddy: undefined,
      cursor: undefined,
      codearts: undefined,
      deveco: undefined,
      zcode: undefined,
      'direct-llm-api': undefined,
    };
    const presets = listBuiltinPresets();
    expect(presets).toHaveLength(18);
    for (const preset of presets) {
      expect(preset.skillInstallDir, preset.profileId).toBe(expected[preset.profileId]);
    }
  });

  it('preserves a custom skillInstallDir through resolveRuntimeProfile', () => {
    const profile = resolveRuntimeProfile({
      role: 'stage2_subagent',
      instanceId: 'custom-agent',
      presetId: 'custom-agent',
      customProfile: {
        profileId: 'custom-agent',
        protocolDriver: 'jsonl-cli',
        fixedArgs: [],
        blockedArgs: [],
        skillInstallDir: '.custom/skills',
      },
    });
    expect(profile.skillInstallDir).toBe('.custom/skills');
  });
});
