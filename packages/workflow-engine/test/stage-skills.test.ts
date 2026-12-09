import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  RuntimeProfileSchema,
  StageSkillMetadataFile,
  type EnvironmentFingerprint,
  type TaskMeta,
} from '@multiops/contracts';
import type {
  AgentHarnessInstance,
  AgentSessionHandle,
  AgentTaskEnvelope,
  HarnessCapabilities,
} from '@multiops/stage2-spi';
import { afterEach, describe, expect, it } from 'vitest';
import { StageSkillLoader } from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeSkill(
  dir: string,
  id: string,
  options: {
    name?: string;
    description?: string;
    body?: string;
    sidecar?: unknown;
    encoding?: 'plain' | 'bom-crlf';
  } = {},
): Promise<void> {
  const skillDir = path.join(dir, id);
  await fs.mkdir(skillDir, { recursive: true });
  const frontmatter = [
    '---',
    `name: ${options.name ?? id}`,
    `description: ${JSON.stringify(options.description ?? `Skill ${id}`)}`,
    '---',
    '',
    options.body ?? `# ${id}`,
  ].join('\n');
  const content =
    options.encoding === 'bom-crlf'
      ? `﻿${frontmatter.replace(/\n/g, '\r\n')}`
      : frontmatter;
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), content, 'utf8');
  if (options.sidecar !== undefined) {
    await fs.writeFile(
      path.join(skillDir, 'multiops-skill.json'),
      JSON.stringify(options.sidecar),
      'utf8',
    );
  }
}

function fakeHarness(profileId: string, protocol: 'direct-llm-api' | 'stream-json', dir?: string): AgentHarnessInstance {
  const profile = RuntimeProfileSchema.parse({
    profileId,
    protocolDriver: protocol,
    fixedArgs: [],
    blockedArgs: [],
    ...(dir !== undefined ? { skillInstallDir: dir } : {}),
  });
  const capabilities: HarnessCapabilities = {
    supportsStreaming: false,
    supportsStructuredOutput: true,
    supportsSessionResume: false,
    supportsLiveSteering: false,
    supportsMcpInjection: false,
    supportsReadOnlyMode: true,
    maxContextTokens: 128_000,
  };
  return {
    instanceId: profileId,
    presetId: profileId,
    protocolDriver: protocol,
    profile,
    getCapabilities: () => capabilities,
    execute: async <TOutput = unknown>(envelope: AgentTaskEnvelope) => {
      const handle: AgentSessionHandle<TOutput> = {
        dispatchId: envelope.dispatchId,
        events: (async function* () {})() as AgentSessionHandle<TOutput>['events'],
        result: Promise.resolve({ status: 'completed', outputText: '' }),
        abort: async () => {},
      };
      return handle;
    },
    healthCheck: async () => ({ ok: true, version: 'test' }),
  };
}

const ENV: EnvironmentFingerprint = {
  osPlatform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  cannVersion: 'CANN-9.3.0',
  npuDeviceName: 'Ascend950DT',
  pPeakOpsPerSec: 1,
  bPeakBytesPerSec: 1,
  isMockToolchain: true,
};

function taskMeta(config: TaskMeta['config'], env: EnvironmentFingerprint = ENV): TaskMeta {
  return {
    schemaVersion: '1.0',
    taskId: 'task-skill-001',
    operatorName: 'VectorAdd',
    requirementPrompt: 'Add two vectors on Ascend.',
    config: {
      stage2StrategyId: 'leader-subagent-dual-loop',
      roleBindings: [
        { role: 'stage1_design', instanceId: 'a', presetId: 'claude-code' },
        { role: 'stage2_leader', instanceId: 'b', presetId: 'codex' },
        { role: 'stage2_subagent', instanceId: 'c', presetId: 'claude-code' },
        { role: 'stage3_verify', instanceId: 'd', presetId: 'claude-code' },
      ],
      budgetLimit: { maxEvals: 4, maxWallClockMs: 10_000, maxBranchesK: 2 },
      deliveryMode: { kind: 'budget_optimal' },
      ...config,
    },
    environment: env,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('stage-scoped skill loader', () => {
  it('discovers stage directories, sidecars and multiline frontmatter (BOM/CRLF)', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    await writeSkill(path.join(shared, 'stage1'), 'stage1-spec', {
      description: 'line one\nline two',
      encoding: 'bom-crlf',
    });
    const stage2Flat = path.join(shared, 'stage2', 'flat-skill');
    await fs.mkdir(stage2Flat, { recursive: true });
    await fs.writeFile(
      path.join(stage2Flat, 'SKILL.md'),
      '---\nname: flat-skill\ndescription: "Flat skill"\n---\n\n# flat\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(stage2Flat, 'multiops-skill.json'),
      JSON.stringify({ stages: ['stage2_subagent', 'stage3'], targetSocs: ['Ascend950DT'] }),
      'utf8',
    );
    await fs.writeFile(path.join(stage2Flat, 'reference.md'), 'ref-content', 'utf8');

    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });
    const { packages } = await loader.discover(taskMeta({}));
    const stage1 = packages.find((p) => p.id === 'stage1-spec');
    expect(stage1?.stages).toEqual(['stage1']);
    expect(stage1?.description).toContain('line one\nline two');
    const flat = packages.find((p) => p.id === 'flat-skill');
    expect(flat?.stages).toEqual(['stage2_subagent', 'stage3']);
    expect(flat?.targetSocs).toEqual(['Ascend950DT']);
    expect(flat?.references.find((r) => r.relPath === 'reference.md')?.content).toBe('ref-content');
    // Library originals are never rewritten.
    const original = await fs.readFile(
      path.join(shared, 'stage1', 'stage1-spec', 'SKILL.md'),
      'utf8',
    );
    expect(original.startsWith('﻿')).toBe(true);
  });

  it('prefers task library over shared over builtin, warns on duplicates and unknown ids', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    const taskLib = await tempDir('multiops-skills-task-');
    await writeSkill(builtin, 'shared-name', { description: 'builtin copy' });
    await writeSkill(shared, 'shared-name', { description: 'library copy' });
    await writeSkill(taskLib, 'shared-name', { description: 'task copy' });
    await writeSkill(shared, 'dup', { description: 'first' });
    // Simulate a second package with the same id via a stage subdirectory.
    await writeSkill(path.join(shared, 'stage2'), 'dup', { description: 'second' });

    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });
    const meta = taskMeta({ skillLibraryDir: taskLib });
    const { packages, warnings } = await loader.discover(meta);
    expect(packages.find((p) => p.id === 'shared-name')?.description).toBe('task copy');
    expect(packages.find((p) => p.id === 'shared-name')?.source).toBe('task');
    expect(warnings.some((w) => w.includes('duplicate skill id "dup"'))).toBe(true);

    const stage1 = await loader.prepareStage1(
      taskMeta({ stageSkills: { stage1: ['unknown-id'] } }),
      ENV,
      await tempDir('multiops-stage1-'),
      fakeHarness('claude-code', 'stream-json', '.claude/skills'),
    );
    expect(stage1.promptSuffix).toBe('');
  });

  it('auto-selects per stage, honors explicit empty lists and flat explicit selection', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    await writeSkill(path.join(shared, 'stage1'), 's1-skill');
    await writeSkill(path.join(shared, 'stage2'), 's2-skill');
    await writeSkill(path.join(shared, 'stage3'), 's3-skill');
    await writeSkill(shared, 'flat-skill');
    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });

    const stage1Dir = await tempDir('multiops-stage1-');
    const auto = await loader.prepareStage1(taskMeta({}), ENV, stage1Dir, fakeHarness('claude-code', 'stream-json', '.claude/skills'));
    expect(auto.mountedIds).toEqual(['s1-skill']);

    const cleared = await loader.prepareStage1(
      taskMeta({ stageSkills: { stage1: [] } }),
      ENV,
      await tempDir('multiops-stage1-'),
      fakeHarness('claude-code', 'stream-json', '.claude/skills'),
    );
    expect(cleared.mountedIds).toEqual([]);

    const flat = await loader.prepareStage1(
      taskMeta({ stageSkills: { stage1: ['flat-skill'] } }),
      ENV,
      await tempDir('multiops-stage1-'),
      fakeHarness('claude-code', 'stream-json', '.claude/skills'),
    );
    expect(flat.mountedIds).toEqual(['flat-skill']);
  });

  it('filters by SoC/CANN and reflects hot add/remove on the next discovery', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    await writeSkill(path.join(shared, 'stage1'), 'a5-only', {
      sidecar: { stages: ['stage1'], targetSocs: ['Ascend910B'] },
    });
    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });
    expect(
      (await loader.prepareStage1(
        taskMeta({}),
        ENV,
        await tempDir('multiops-stage1-'),
        fakeHarness('claude-code', 'stream-json', '.claude/skills'),
      )).mountedIds,
    ).not.toContain('a5-only');

    await writeSkill(path.join(shared, 'stage1'), 'a5-only', {
      sidecar: { stages: ['stage1'], targetSocs: ['ASCEND950DT'] },
    });
    expect(
      (await loader.prepareStage1(
        taskMeta({}),
        ENV,
        await tempDir('multiops-stage1-'),
        fakeHarness('claude-code', 'stream-json', '.claude/skills'),
      )).mountedIds,
    ).toContain('a5-only');

    await fs.rm(path.join(shared, 'stage1', 'a5-only'), { recursive: true, force: true });
    expect(
      (await loader.prepareStage1(
        taskMeta({}),
        ENV,
        await tempDir('multiops-stage1-'),
        fakeHarness('claude-code', 'stream-json', '.claude/skills'),
      )).mountedIds,
    ).not.toContain('a5-only');
  });

  it('installs native packages, writes the mount record, and delivers brief content for API harnesses', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    await writeSkill(path.join(shared, 'stage1'), 'native-skill', {
      body: 'NATIVE BODY MARKER',
    });
    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });

    const nativeDir = await tempDir('multiops-stage1-native-');
    const native = await loader.prepareStage1(
      taskMeta({}),
      ENV,
      nativeDir,
      fakeHarness('claude-code', 'stream-json', '.claude/skills'),
    );
    expect(native.promptSuffix).toContain('native-skill');
    expect(native.promptSuffix).toContain(nativeDir);
    expect(
      await fs.readFile(path.join(nativeDir, '.claude/skills/native-skill/SKILL.md'), 'utf8'),
    ).toContain('NATIVE BODY MARKER');
    const record = JSON.parse(
      await fs.readFile(path.join(nativeDir, StageSkillMetadataFile), 'utf8'),
    ) as { skills: Array<{ id: string; targetRelPath: string }> };
    expect(record.skills).toContainEqual(
      expect.objectContaining({ id: 'native-skill', targetRelPath: '.claude/skills/native-skill' }),
    );

    const briefDir = await tempDir('multiops-stage1-brief-');
    const brief = await loader.prepareStage1(
      taskMeta({}),
      ENV,
      briefDir,
      fakeHarness('direct-llm-api', 'direct-llm-api'),
    );
    expect(brief.promptSuffix).toContain('NATIVE BODY MARKER');
    expect(
      await fs.readFile(
        path.join(briefDir, '.multiops-stage-skills/stage1/native-skill/SKILL.md'),
        'utf8',
      ),
    ).toContain('NATIVE BODY MARKER');
  });

  it('mounts shared Stage 2 skills into native worktrees and keeps role skills isolated', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    await writeSkill(path.join(shared, 'stage2'), 'shared-skill', { body: 'SHARED_BODY' });
    await writeSkill(path.join(shared, 'stage2_subagent'), 'subagent-skill', {
      body: 'ROLE_SUB_MARKER',
    });
    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });
    const leader = fakeHarness('codex', 'stream-json', '.agents/skills');
    const subagent = fakeHarness('claude-code', 'stream-json', '.claude/skills');
    const taskDir = await tempDir('multiops-task-s2-');
    const overlay = await loader.prepareStage2(taskMeta({}), ENV, {
      taskDir,
      leaderHarness: leader,
      subagentHarness: subagent,
    });
    const worktree = await tempDir('multiops-worktree-');
    await overlay.ensureBranchMounts(worktree);
    expect(
      await fs.readFile(path.join(worktree, '.claude/skills/shared-skill/SKILL.md'), 'utf8'),
    ).toContain('SHARED_BODY');
    expect(
      await fs.readFile(path.join(worktree, '.agents/skills/shared-skill/SKILL.md'), 'utf8'),
    ).toContain('SHARED_BODY');

    const baseEnvelope: AgentTaskEnvelope = {
      dispatchId: 'stage2-sub-1',
      role: 'stage2_subagent',
      workingDirectory: worktree,
      readOnlyPaths: [],
      permissionMode: 'workspace_write',
      staticBriefMarkdown: 'static',
      perTurnPrompt: 'base',
      timeoutMs: 1000,
      abortSignal: new AbortController().signal,
    };
    const subPrepared = await overlay.prepareEnvelope('stage2_subagent', subagent, baseEnvelope);
    expect(subPrepared.perTurnPrompt).toContain('shared-skill');
    expect(subPrepared.perTurnPrompt).toContain('ROLE_SUB_MARKER');

    const leaderPrepared = await overlay.prepareEnvelope('stage2_leader', leader, {
      ...baseEnvelope,
      dispatchId: 'stage2-lead-1',
      role: 'stage2_leader',
    });
    expect(leaderPrepared.perTurnPrompt).toContain('shared-skill');
    expect(leaderPrepared.perTurnPrompt).not.toContain('ROLE_SUB_MARKER');
  });

  it('skips one invalid package without blocking valid skills or unrelated stages', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    await writeSkill(path.join(shared, 'stage1'), 'valid-skill', { body: 'VALID_BODY' });
    const badDir = path.join(shared, 'stage3', 'broken-skill');
    await fs.mkdir(badDir, { recursive: true });
    await fs.writeFile(
      path.join(badDir, 'SKILL.md'),
      '---\nname: [unclosed\ndescription: broken\n---\n\n# broken\n',
      'utf8',
    );
    const badSidecarDir = path.join(shared, 'stage1', 'bad-sidecar');
    await writeSkill(path.join(shared, 'stage1'), 'bad-sidecar', { body: 'SHOULD_NOT_LOAD' });
    await fs.writeFile(path.join(badSidecarDir, 'multiops-skill.json'), '{not json', 'utf8');

    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });

    const available = await loader.listAvailable(taskMeta({}));
    expect(available.map((s) => s.id)).toContain('valid-skill');
    expect(available.map((s) => s.id)).not.toContain('broken-skill');
    expect(available.map((s) => s.id)).not.toContain('bad-sidecar');

    const stage1Dir = await tempDir('multiops-stage1-bad-');
    const stage1 = await loader.prepareStage1(
      taskMeta({}),
      ENV,
      stage1Dir,
      fakeHarness('claude-code', 'stream-json', '.claude/skills'),
    );
    expect(stage1.mountedIds).toEqual(['valid-skill']);
    expect(
      await fs.readFile(
        path.join(stage1Dir, '.claude/skills/valid-skill/SKILL.md'),
        'utf8',
      ),
    ).toContain('VALID_BODY');
  });

  it('cleans recorded native mounts when disabled, withdrawn or switched to brief', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    await writeSkill(path.join(shared, 'stage1'), 'native-skill');
    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });
    const stage1Dir = await tempDir('multiops-stage1-clean-');
    const harness = fakeHarness('claude-code', 'stream-json', '.claude/skills');
    const adjacent = path.join(stage1Dir, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(adjacent), { recursive: true });
    await fs.writeFile(adjacent, '{"keep":true}', 'utf8');

    await loader.prepareStage1(taskMeta({}), ENV, stage1Dir, harness);
    const mountedFile = path.join(stage1Dir, '.claude/skills/native-skill/SKILL.md');
    await expect(fs.access(mountedFile)).resolves.toBeUndefined();

    // Same directory, feature disabled: loader copy is removed, user file survives.
    await loader.prepareStage1(taskMeta({ enableStageSkills: false }), ENV, stage1Dir, harness);
    await expect(fs.access(mountedFile)).rejects.toThrow();
    expect(await fs.readFile(adjacent, 'utf8')).toBe('{"keep":true}');
    await expect(fs.access(path.join(stage1Dir, StageSkillMetadataFile))).rejects.toThrow();

    // Re-enable, then withdraw the last skill: the stale native copy is pruned.
    await loader.prepareStage1(taskMeta({}), ENV, stage1Dir, harness);
    await fs.rm(path.join(shared, 'stage1', 'native-skill'), { recursive: true, force: true });
    await loader.prepareStage1(taskMeta({}), ENV, stage1Dir, harness);
    await expect(fs.access(mountedFile)).rejects.toThrow();
    expect(await fs.readFile(adjacent, 'utf8')).toBe('{"keep":true}');

    // Switching to a brief-only harness removes the earlier native copy too.
    await writeSkill(path.join(shared, 'stage1'), 'native-skill');
    await loader.prepareStage1(taskMeta({}), ENV, stage1Dir, harness);
    await loader.prepareStage1(
      taskMeta({}),
      ENV,
      stage1Dir,
      fakeHarness('direct-llm-api', 'direct-llm-api'),
    );
    await expect(fs.access(mountedFile)).rejects.toThrow();
    expect(await fs.readFile(adjacent, 'utf8')).toBe('{"keep":true}');
  });

  it('resolves shared libraries relative to its workspace home', async () => {
    const home = await tempDir('multiops-skill-home-');
    await writeSkill(path.join(home, 'skills', 'stage1'), 'home-skill');
    const loader = new StageSkillLoader({
      builtinDir: path.join(home, 'missing-builtin'),
      homeDir: home,
    });
    expect(loader.sharedLibraryDir).toBe(path.join(home, 'skills'));
    expect((await loader.listAvailable()).map((s) => s.id)).toContain('home-skill');
  });

  it('expands a ~ shared library path with the loader entry point', async () => {
    const fakeHome = await tempDir('multiops-skill-tilde-');
    const previousProfile = process.env.USERPROFILE;
    const previousHome = process.env.HOME;
    process.env.USERPROFILE = fakeHome;
    process.env.HOME = fakeHome;
    try {
      const loader = new StageSkillLoader({
        homeDir: path.join(fakeHome, 'daemon-home'),
        sharedLibraryDir: '~/知识库/skills',
      });
      expect(loader.sharedLibraryDir).toBe(path.join(fakeHome, '知识库', 'skills'));
    } finally {
      if (previousProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousProfile;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it('does not create mounts or prompts when stage skills are disabled', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    await writeSkill(path.join(shared, 'stage1'), 's1-skill');
    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });
    const dir = await tempDir('multiops-stage1-disabled-');
    const result = await loader.prepareStage1(
      taskMeta({ enableStageSkills: false }),
      ENV,
      dir,
      fakeHarness('claude-code', 'stream-json', '.claude/skills'),
    );
    expect(result.promptSuffix).toBe('');
    await expect(fs.access(path.join(dir, StageSkillMetadataFile))).rejects.toThrow();
  });

  it('wires Stage 3 audit to a dedicated read-only directory only when a skill is selected', async () => {
    const builtin = await tempDir('multiops-skills-builtin-');
    const shared = await tempDir('multiops-skills-shared-');
    await writeSkill(path.join(shared, 'stage3'), 'audit-skill', { body: 'AUDIT BODY' });
    const loader = new StageSkillLoader({
      builtinDir: builtin,
      sharedLibraryDir: shared,
      homeDir: path.dirname(shared),
    });
    const auditDir = await tempDir('multiops-audit-');
    const overlay = await loader.prepareStage3(taskMeta({}), ENV, auditDir);
    const envelope: AgentTaskEnvelope = {
      dispatchId: 'd1',
      role: 'stage3_verify',
      workingDirectory: '/clean/source',
      readOnlyPaths: ['/clean/source'],
      permissionMode: 'read_only',
      staticBriefMarkdown: 'static',
      perTurnPrompt: 'base prompt',
      timeoutMs: 1000,
      abortSignal: new AbortController().signal,
    };
    const prepared = await overlay.prepareAuditEnvelope(
      envelope,
      fakeHarness('claude-code', 'stream-json', '.claude/skills'),
    );
    expect(prepared.workingDirectory).toBe(auditDir);
    expect(prepared.readOnlyPaths).toContain(auditDir);
    expect(prepared.permissionMode).toBe('read_only');
    expect(prepared.perTurnPrompt).toContain('audit-skill');
    expect(prepared.staticBriefMarkdown).toBe('static');
  });
});
