import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  MeshCandidateRecord,
  MeshDelivery,
  MeshMessage,
  MeshPostMessageInput,
  MeshRecentRagEvent,
  MeshRoleProfile,
  MeshRouterConfig,
  MeshSpecVersionSummary,
  MeshStagnationSummary,
  MeshTemplateId,
  MeshWakeupOutcome,
  MeshWorkspaceMode,
  ProjectMember,
  ProjectMemberInput,
  StandardAgentEvent,
} from '@multiops/contracts';
import {
  MeshConflictError,
  MeshNotFoundError,
  MeshStoreError,
  MeshValidationError,
  type MeshMemberConfigPatch,
  type MeshStore,
  type PostMessageResult,
} from '@multiops/workspace-manager';
import type { AgentHarnessInstance } from '@multiops/contracts';
import { ReactiveAgentRouter } from './router.js';
import { TeamMcpToolset } from './tools.js';
import {
  isIsolatedWorkerAgent,
  resolveMeshTemplate,
  type ResolvedMeshTemplate,
} from './templates.js';
import {
  buildMemberPermissions,
  inferRoleProfileFromAgentId,
  resolveMemberCapabilities,
  resolveWorkspaceModeForProfile,
} from './defaults.js';
import { OperatorToolService, type OperatorRuntimeOptions } from './operator-tools.js';
import { buildStrategyPlaybook } from './playbooks.js';
import { toScopedEndpoint } from './types.js';
import type {
  MeshMcpRelayLike,
  MeshToolSetEndpointLike,
  SpawnMemberInput,
  SpawnMemberResult,
  TeamMeshApi,
  TeamReadScope,
} from './types.js';

const execFileAsync = promisify(execFile);

export interface ProjectAgentMeshOptions {
  store: MeshStore;
  resolveHarness: (
    member: ProjectMember,
  ) => AgentHarnessInstance | undefined | Promise<AgentHarnessInstance | undefined>;
  mcpRelay?: MeshMcpRelayLike;
  daemonUrl?: string | (() => string | undefined);
  defaultWorktreeRoot?: string;
  defaultHarnessPresetId?: string;
  allocateWorktree?: (input: {
    projectId: string;
    agentId: string;
    branchId?: string;
    /** True for freshly spawned blackbox workers; allocators must return an empty directory. */
    fresh?: boolean;
  }) =>
    | Promise<{ worktreePath: string; branchId?: string }>
    | { worktreePath: string; branchId?: string };
  idFactory?: (prefix: string) => string;
  /** Operator gate runtime; when provided, members receive op_* and ascend_* tools. */
  operator?: OperatorRuntimeOptions;
  /** Resolved team template (defaults to standard-operator). */
  template?: ResolvedMeshTemplate;
  /** Absolute path to the MultiOps CLI entry script for the shell fallback command. */
  cliPath?: string;
  onAgentStreamEvent?: (
    agentId: string,
    dispatchId: string,
    event: StandardAgentEvent,
  ) => void;
}

export interface MeshSnapshot {
  projectId: string;
  routerState: MeshRouterConfig;
  members: ProjectMember[];
  messages: MeshMessage[];
  nextSeq: number;
  templateId: MeshTemplateId;
  latestSpecVersion?: MeshSpecVersionSummary;
  candidates: MeshCandidateRecord[];
  bestCandidate?: MeshCandidateRecord;
  stagnation?: MeshStagnationSummary;
  recentRagEvents?: MeshRecentRagEvent[];
}

export interface SnapshotOptions {
  afterSeq?: number;
  limit?: number;
}

const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export async function allocateDefaultMeshWorktree(input: {
  projectRoot: string;
  agentId: string;
  branchId: string;
  /** True for fresh blackbox generations: allocate an empty directory, never copy or checkout source. */
  fresh?: boolean;
}): Promise<{ worktreePath: string; branchId: string }> {
  const safeAgentId = input.agentId.replace(/[^A-Za-z0-9._-]/g, '_');
  const worktreePath = path.join(input.projectRoot, '.multiops-mesh', 'worktrees', safeAgentId);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  if (input.fresh) {
    await fs.rm(worktreePath, { recursive: true, force: true });
    await fs.mkdir(worktreePath, { recursive: true });
    return { worktreePath, branchId: input.branchId };
  }
  let created = false;
  try {
    const { stdout } = (await execFileAsync(
      'git',
      ['-C', input.projectRoot, 'rev-parse', '--is-inside-work-tree'],
      { timeout: 5000 },
    )) as { stdout?: string };
    if (typeof stdout === 'string' && stdout.trim() === 'true') {
      let exists = true;
      try {
        await fs.access(worktreePath);
      } catch {
        exists = false;
      }
      if (!exists) {
        try {
          await execFileAsync(
            'git',
            ['-C', input.projectRoot, 'worktree', 'add', '-b', input.branchId, worktreePath],
            { timeout: 15_000 },
          );
          created = true;
        } catch {
          created = false;
        }
      }
    }
  } catch {
    created = false;
  }
  if (!created) {
    await fs.mkdir(worktreePath, { recursive: true });
  }
  return { worktreePath, branchId: input.branchId };
}

function normalizeDenyPath(input: string): string {
  return path.resolve(input);
}

function denyPathKey(input: string): string {
  const normalized = path.resolve(input).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function mergeDeniedReadPaths(
  existing: readonly string[] | undefined,
  additions: readonly string[],
): { deniedReadPaths: string[]; changed: boolean } {
  const deniedReadPaths = [...(existing ?? [])];
  const seen = new Set(deniedReadPaths.map(denyPathKey));
  let changed = false;
  for (const addition of additions) {
    const normalized = normalizeDenyPath(addition);
    const key = denyPathKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    deniedReadPaths.push(normalized);
    changed = true;
  }
  return { deniedReadPaths, changed };
}

/**
 * Project-level Agent Mesh facade composing:
 * - `MeshStore` (roster, board/direct messages, deliveries, router state, event log)
 * - `TeamMcpToolset` (native `team_*` collaboration tools + per-member HTTP MCP endpoints)
 * - `ReactiveAgentRouter` (reactive wakeups, hop fuse, concurrency cap, serial per-agent rounds)
 */
export class ProjectAgentMesh implements TeamMeshApi {
  readonly projectId: string;
  readonly store: MeshStore;
  readonly router: ReactiveAgentRouter;
  readonly template: ResolvedMeshTemplate;

  private readonly options: ProjectAgentMeshOptions;
  private readonly operatorToolService?: OperatorToolService;
  private readonly toolsets = new Map<string, TeamMcpToolset>();
  private readonly endpoints = new Map<string, MeshToolSetEndpointLike>();
  private readonly agentTokens = new Map<string, string>();
  private readonly tokenToAgent = new Map<string, string>();

  constructor(options: ProjectAgentMeshOptions) {
    this.options = options;
    this.store = options.store;
    this.projectId = options.store.projectId;
    this.template = options.template ?? options.operator?.template ?? resolveMeshTemplate({});
    if (options.operator) {
      const externalOnProgress = options.operator.onProgress;
      const externalOnSpecFrozen = options.operator.onSpecFrozen;
      const externalOnDelivered = options.operator.onDelivered;
      this.operatorToolService = new OperatorToolService({
        store: options.store,
        runtime: {
          ...options.operator,
          template: this.template,
          onProgress: (reason, agentId) => {
            this.router.noteProgress(reason, agentId);
            externalOnProgress?.(reason, agentId);
          },
          onSpecFrozen: (specVersion) => {
            this.router.clearDelivered();
            externalOnSpecFrozen?.(specVersion);
          },
          onDelivered: (specVersion) => {
            this.router.markDelivered();
            externalOnDelivered?.(specVersion);
          },
        },
        template: this.template,
      });
    }
    this.router = new ReactiveAgentRouter({
      store: options.store,
      resolveHarness: options.resolveHarness,
      getMemberEndpoint: (agentId) => {
        const endpoint = this.ensureEndpoint(agentId);
        return endpoint ? toScopedEndpoint(endpoint) : undefined;
      },
      getMemberEnv: (agentId) => this.getMemberEnv(agentId),
      briefBuilder: (member) => this.buildMemberBrief(member),
      ...(options.cliPath ? { cliPath: options.cliPath } : {}),
      ...(options.idFactory ? { idFactory: options.idFactory } : {}),
      ...(options.onAgentStreamEvent
        ? { onAgentStreamEvent: options.onAgentStreamEvent }
        : {}),
    });
    this.syncBlackboxWorktreeIsolation();
  }

  private isolatedMembers(members: readonly ProjectMember[]): ProjectMember[] {
    return members.filter((member) => member.workspaceMode === 'isolated');
  }

  /**
   * Under forgekernel-blackbox, every isolated worker is denied read access to every other
   * isolated member's worktree so generations cannot snoop on sibling/previous source.
   */
  private syncBlackboxWorktreeIsolation(): void {
    if (this.template.id !== 'forgekernel-blackbox') return;
    const members = this.store.listMembers();
    const isolated = this.isolatedMembers(members);
    for (const member of isolated) {
      if (!isIsolatedWorkerAgent(member)) continue;
      const otherPaths = isolated
        .filter((other) => other.agentId !== member.agentId)
        .map((other) => other.worktreePath);
      if (otherPaths.length === 0) continue;
      const merged = mergeDeniedReadPaths(member.permissions.deniedReadPaths, otherPaths);
      if (!merged.changed) continue;
      this.store.updateMemberConfig(member.agentId, {
        permissions: { deniedReadPaths: merged.deniedReadPaths },
      });
    }
  }

  private mergeBlackboxWorktreeDenialsForMember(
    member: ProjectMember,
    permissions: ProjectMember['permissions'],
  ): ProjectMember['permissions'] {
    if (this.template.id !== 'forgekernel-blackbox') return permissions;
    if (member.workspaceMode !== 'isolated' || !isIsolatedWorkerAgent({ ...member, permissions })) {
      return permissions;
    }
    const otherPaths = this.isolatedMembers(this.store.listMembers())
      .filter((other) => other.agentId !== member.agentId)
      .map((other) => other.worktreePath);
    if (otherPaths.length === 0) return permissions;
    const merged = mergeDeniedReadPaths(permissions.deniedReadPaths, otherPaths);
    return merged.changed ? { ...permissions, deniedReadPaths: merged.deniedReadPaths } : permissions;
  }

  // -------------------------------------------------------------------------
  // Roster
  // -------------------------------------------------------------------------

  listMembers(): ProjectMember[] {
    return this.store.listMembers();
  }

  getMember(agentId: string): ProjectMember | undefined {
    return this.store.getMember(agentId);
  }

  roster(): ProjectMember[] {
    return this.store.listMembers();
  }

  snapshot(options: SnapshotOptions = {}): MeshSnapshot {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 200), 1), 500);
    const latestSpecVersion = this.store.getLatestSpecVersion();
    const candidates = this.store.listCandidates();
    const bestCandidate = this.store.getBestCandidate(
      latestSpecVersion ? latestSpecVersion.version : undefined,
    );
    const meshConfig = this.options.operator?.taskMeta.config;
    const stagnation = this.store.getStagnationSummary({
      ...(latestSpecVersion ? { specVersion: latestSpecVersion.version } : {}),
      ...(meshConfig?.stagnationWindowW ? { windowW: meshConfig.stagnationWindowW } : {}),
    });
    const recentRagEvents = this.store.listRecentRagEvents({ limit: 12 });
    return {
      projectId: this.projectId,
      routerState: this.store.getRouterState(),
      members: this.store.listMembers(),
      messages: this.store.listMessages({
        ...(options.afterSeq !== undefined ? { afterSeq: options.afterSeq } : {}),
        limit,
      }),
      nextSeq: this.store.getNextSeq(),
      templateId: this.template.id,
      ...(latestSpecVersion ? { latestSpecVersion } : {}),
      candidates,
      ...(bestCandidate ? { bestCandidate } : {}),
      stagnation,
      recentRagEvents,
    };
  }

  private buildMemberBrief(member: ProjectMember): string {
    const sections: string[] = [];
    const templateBrief = this.template.briefSection.trim();
    if (templateBrief.length > 0) sections.push(templateBrief);
    const kernelLanguage = this.options.operator?.taskMeta.config.kernelLanguage;
    sections.push(
      buildStrategyPlaybook({
        templateId: this.template.id,
        ...(kernelLanguage ? { kernelLanguage } : {}),
        agentId: member.agentId,
        roleProfile: member.roleProfile ?? inferRoleProfileFromAgentId(member.agentId),
        roleSummary: member.roleSummary,
      }),
    );
    return sections.join('\n\n');
  }

  // -------------------------------------------------------------------------
  // Messages & status
  // -------------------------------------------------------------------------

  postMessage(input: MeshPostMessageInput): PostMessageResult {
    const result = this.store.postMessage(input);
    this.router.onMessagePosted(result.message);
    return result;
  }

  readMessages(
    agentId: string,
    scope: TeamReadScope,
    options: { afterSeq?: number; limit?: number } = {},
  ): MeshMessage[] {
    const afterSeq = options.afterSeq ?? 0;
    const limit = options.limit ?? 200;
    if (scope === 'board') {
      return this.store.listMessages({ channel: 'board', afterSeq, limit });
    }
    if (scope === 'inbox') {
      return this.store.listInboxForMember(agentId, { afterSeq, limit });
    }
    if (scope !== 'all') {
      throw new MeshValidationError(`Unknown read scope "${String(scope)}"`);
    }
    const board = this.store.listMessages({ channel: 'board', afterSeq, limit });
    const inbox = this.store.listInboxForMember(agentId, { afterSeq, limit });
    const merged = new Map<string, MeshMessage>();
    for (const message of [...board, ...inbox]) {
      merged.set(message.messageId, message);
    }
    return Array.from(merged.values())
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit);
  }

  updateStatus(agentId: string, statusLine: string): ProjectMember {
    return this.store.updateMemberStatusLine(agentId, statusLine);
  }

  setWaiting(agentId: string, statusLine?: string): ProjectMember {
    return this.store.updateMemberState(
      agentId,
      'waiting',
      statusLine !== undefined ? { statusLine } : {},
    );
  }

  // -------------------------------------------------------------------------
  // Dynamic roster
  // -------------------------------------------------------------------------

  async spawnMember(input: SpawnMemberInput): Promise<SpawnMemberResult> {
    const agentId = input?.agentId?.trim() ?? '';
    if (!AGENT_ID_PATTERN.test(agentId)) {
      throw new MeshValidationError(
        `Invalid agentId "${String(input?.agentId)}": use letters, digits, "-" or "_"`,
      );
    }
    if (!input.roleSummary || input.roleSummary.trim().length === 0) {
      throw new MeshValidationError('spawnMember requires a non-empty roleSummary');
    }
    if (!input.brief || input.brief.trim().length === 0) {
      throw new MeshValidationError('spawnMember requires a non-empty brief');
    }
    if (input.actorAgentId && input.actorAgentId !== 'user') {
      const actor = this.store.getMember(input.actorAgentId);
      if (!actor) {
        throw new MeshNotFoundError(`Spawn actor "@${input.actorAgentId}" not found`);
      }
      if (!resolveMemberCapabilities(actor).canSpawn) {
        throw new MeshStoreError(
          'FORBIDDEN',
          `FORBIDDEN: member "@${input.actorAgentId}" lacks canSpawn permission`,
        );
      }
    }
    if (this.store.getMember(agentId)) {
      throw new MeshConflictError(`Mesh member "@${agentId}" already exists`);
    }
    const roleProfile: MeshRoleProfile = input.roleProfile ?? inferRoleProfileFromAgentId(agentId);
    const workspaceMode: MeshWorkspaceMode =
      input.workspaceMode ?? resolveWorkspaceModeForProfile(roleProfile);
    let { permissions } = buildMemberPermissions({
      agentId,
      roleProfile,
      ...(input.permissions ? { permissions: input.permissions } : {}),
      template: this.template,
    });
    const existingMembers = this.store.listMembers();
    const blackboxIsolated =
      this.template.id === 'forgekernel-blackbox' &&
      workspaceMode === 'isolated' &&
      isIsolatedWorkerAgent({ agentId, roleProfile, permissions });
    const otherIsolatedMembers = blackboxIsolated
      ? existingMembers.filter(
          (entry) => entry.agentId !== agentId && entry.workspaceMode === 'isolated',
        )
      : [];
    if (blackboxIsolated && otherIsolatedMembers.length > 0) {
      const mergedDenied = mergeDeniedReadPaths(
        permissions.deniedReadPaths,
        otherIsolatedMembers.map((entry) => entry.worktreePath),
      );
      if (mergedDenied.changed) {
        permissions = { ...permissions, deniedReadPaths: mergedDenied.deniedReadPaths };
      }
    }
    const parent = input.parentAgentId ? this.store.getMember(input.parentAgentId) : undefined;
    const projectRoot = this.options.defaultWorktreeRoot ?? parent?.worktreePath ?? process.cwd();
    let worktreePath: string;
    let branchId: string | undefined;
    if (workspaceMode === 'isolated') {
      const desiredBranch = input.branchId ?? `mesh/${this.projectId}/${agentId}`;
      const allocated = this.options.allocateWorktree
        ? await this.options.allocateWorktree({
            projectId: this.projectId,
            agentId,
            branchId: desiredBranch,
            ...(blackboxIsolated ? { fresh: true } : {}),
          })
        : await allocateDefaultMeshWorktree({
            projectRoot,
            agentId,
            branchId: desiredBranch,
            ...(blackboxIsolated ? { fresh: true } : {}),
          });
      worktreePath = allocated.worktreePath;
      branchId = allocated.branchId ?? desiredBranch;
    } else {
      worktreePath = projectRoot;
    }

    const memberInput: ProjectMemberInput = {
      agentId,
      displayName: input.displayName ?? agentId,
      roleSummary: input.roleSummary,
      roleProfile,
      workspaceMode,
      harnessPresetId:
        input.harnessPresetId ??
        this.options.defaultHarnessPresetId ??
        parent?.harnessPresetId ??
        'claude-code',
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      worktreePath,
      ...(branchId ? { branchId } : {}),
      state: 'waiting',
      statusLine: blackboxIsolated
        ? '黑盒新一代执行者（零源码隔离），等待启动'
        : '新加入，等待任务简报',
      permissions,
      ...(input.parentAgentId ? { parentAgentId: input.parentAgentId } : {}),
    };
    const member = this.store.upsertMember(memberInput);

    if (blackboxIsolated) {
      const newWorktreePath = normalizeDenyPath(worktreePath);
      for (const other of otherIsolatedMembers) {
        if (other.state === 'stopped') continue;
        const latest = this.store.getMember(other.agentId);
        if (!latest) continue;
        const merged = mergeDeniedReadPaths(latest.permissions.deniedReadPaths, [
          newWorktreePath,
        ]);
        if (!merged.changed) continue;
        this.store.updateMemberConfig(other.agentId, {
          permissions: { deniedReadPaths: merged.deniedReadPaths },
        });
      }
    }

    let briefBody = input.brief;
    if (blackboxIsolated) {
      for (const other of otherIsolatedMembers) {
        const raw = other.worktreePath;
        if (!raw) continue;
        const variants = Array.from(
          new Set([raw, raw.replace(/\\/g, '/'), raw.replace(/\//g, '\\')]),
        ).sort((a, b) => b.length - a.length);
        for (const variant of variants) {
          if (variant.length > 0) {
            briefBody = briefBody.split(variant).join('[隔离工作区]');
          }
        }
      }
    }

    const sender = input.actorAgentId ?? input.parentAgentId ?? 'user';
    const briefResult = this.postMessage({
      fromAgentId: sender,
      channel: 'direct',
      to: [agentId],
      subject: '任务简报',
      body: briefBody,
    });
    return { member, message: briefResult.message };
  }

  async stopMember(
    agentId: string,
    reason?: string,
    actorAgentId?: string,
  ): Promise<ProjectMember> {
    if (actorAgentId && actorAgentId !== 'user' && actorAgentId !== agentId) {
      const actor = this.store.getMember(actorAgentId);
      if (!actor) {
        throw new MeshNotFoundError(`Stop actor "@${actorAgentId}" not found`);
      }
      if (!resolveMemberCapabilities(actor).canSpawn) {
        throw new MeshStoreError(
          'FORBIDDEN',
          `FORBIDDEN: member "@${actorAgentId}" lacks canSpawn permission`,
        );
      }
    }
    const member = this.store.getMember(agentId);
    if (!member) {
      throw new MeshNotFoundError(`Mesh member "@${agentId}" not found`);
    }
    this.router.abortMember(agentId, reason ?? 'stopped');
    this.revokeAgentAccess(agentId);
    return this.store.updateMemberState(
      agentId,
      'stopped',
      reason !== undefined && reason.length > 0 ? { statusLine: reason } : {},
    );
  }

  removeMember(agentId: string): boolean {
    this.router.abortMember(agentId, 'removed');
    this.revokeAgentAccess(agentId);
    return this.store.removeMember(agentId);
  }

  updateMemberConfig(
    agentId: string,
    patch: MeshMemberConfigPatch,
    actorAgentId = 'user',
  ): ProjectMember {
    const target = this.store.getMember(agentId);
    if (!target) {
      throw new MeshNotFoundError(`Mesh member "@${agentId}" not found`);
    }
    if (actorAgentId !== 'user') {
      const actor = this.store.getMember(actorAgentId);
      if (!actor) {
        throw new MeshNotFoundError(`Config actor "@${actorAgentId}" not found`);
      }
      if (actor.agentId === agentId) {
        if (
          patch.roleProfile !== undefined ||
          patch.workspaceMode !== undefined ||
          patch.permissions !== undefined
        ) {
          throw new MeshStoreError(
            'FORBIDDEN',
            `FORBIDDEN: member "@${agentId}" cannot change its own roleProfile/workspaceMode/permissions`,
          );
        }
      } else if (!resolveMemberCapabilities(actor).canSpawn) {
        throw new MeshStoreError(
          'FORBIDDEN',
          `FORBIDDEN: member "@${actorAgentId}" lacks canSpawn permission to update "@${agentId}"`,
        );
      }
    }
    if (target.state === 'working') {
      throw new MeshConflictError(
        `Mesh member "@${agentId}" is working; wait for the current round to finish or stop it before changing configuration`,
      );
    }
    const storePatch: MeshMemberConfigPatch = { ...patch };
    if (patch.roleProfile !== undefined || patch.permissions !== undefined) {
      const roleProfile =
        patch.roleProfile ?? target.roleProfile ?? inferRoleProfileFromAgentId(agentId);
      const mergedPermissions = {
        ...target.permissions,
        ...(patch.permissions ?? {}),
      };
      if (patch.roleProfile !== undefined && patch.permissions === undefined) {
        // Switching role profile re-derives defaults while preserving explicit denied paths.
        const derived = buildMemberPermissions({
          agentId,
          roleProfile,
          ...(target.permissions.deniedReadPaths || target.permissions.deniedGlobs
            ? {
                permissions: {
                  ...(target.permissions.deniedReadPaths
                    ? { deniedReadPaths: [...target.permissions.deniedReadPaths] }
                    : {}),
                  ...(target.permissions.deniedGlobs
                    ? { deniedGlobs: [...target.permissions.deniedGlobs] }
                    : {}),
                },
              }
            : {}),
          template: this.template,
        });
        storePatch.permissions = derived.permissions;
      } else {
        const { permissions } = buildMemberPermissions({
          agentId,
          roleProfile,
          permissions: mergedPermissions,
          template: this.template,
        });
        storePatch.permissions = permissions;
      }
    }
    if (
      this.template.id === 'forgekernel-blackbox' &&
      (patch.roleProfile !== undefined ||
        patch.workspaceMode !== undefined ||
        patch.permissions !== undefined) &&
      storePatch.permissions !== undefined
    ) {
      const effectiveMember: ProjectMember = {
        ...target,
        ...(storePatch.roleProfile !== undefined
          ? { roleProfile: storePatch.roleProfile }
          : {}),
        ...(storePatch.workspaceMode !== undefined
          ? { workspaceMode: storePatch.workspaceMode }
          : {}),
        permissions: storePatch.permissions as ProjectMember['permissions'],
      };
      storePatch.permissions = this.mergeBlackboxWorktreeDenialsForMember(
        effectiveMember,
        storePatch.permissions as ProjectMember['permissions'],
      );
    }
    return this.store.updateMemberConfig(agentId, storePatch);
  }

  extendHops(options: { additionalHops?: number; reason?: string } = {}): {
    routerState: MeshRouterConfig;
    awakenedAgentIds: string[];
  } {
    return this.router.extendHops(options);
  }

  // -------------------------------------------------------------------------
  // Router controls
  // -------------------------------------------------------------------------

  getOutboundHop(agentId: string): number | undefined {
    return this.router.getOutboundHop(agentId);
  }

  noteAgentReply(agentId: string): void {
    this.router.noteAgentReply(agentId);
  }

  noteProgress(reason: string, agentId?: string): void {
    this.router.noteProgress(reason, agentId);
  }

  pauseAll(reason?: string): Promise<MeshRouterConfig> {
    return this.router.pauseAll(reason);
  }

  resumeAll(): Promise<MeshRouterConfig> {
    return this.router.resumeAll();
  }

  waitForIdle(timeoutMs?: number): Promise<void> {
    return timeoutMs === undefined
      ? this.router.waitForIdle()
      : this.router.waitForIdle(timeoutMs);
  }

  // -------------------------------------------------------------------------
  // Team tools, tokens & MCP endpoints
  // -------------------------------------------------------------------------

  getTeamToolset(agentId: string): TeamMcpToolset {
    let toolset = this.toolsets.get(agentId);
    if (!toolset) {
      toolset = new TeamMcpToolset(this, agentId, this.operatorToolService);
      this.toolsets.set(agentId, toolset);
    }
    return toolset;
  }

  async invokeTool(
    agentId: string,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.getTeamToolset(agentId).invoke(toolName, args);
  }

  getMemberToken(agentId: string): string {
    const existing = this.agentTokens.get(agentId);
    if (existing) return existing;
    if (!this.store.getMember(agentId)) {
      throw new MeshNotFoundError(`Mesh member "@${agentId}" not found`);
    }
    const token = `mesh-${crypto.randomBytes(24).toString('hex')}`;
    this.agentTokens.set(agentId, token);
    this.tokenToAgent.set(token, agentId);
    return token;
  }

  authenticateAgentToken(token: string): string | undefined {
    if (!token) return undefined;
    return this.tokenToAgent.get(token);
  }

  private revokeAgentAccess(agentId: string): void {
    const token = this.agentTokens.get(agentId);
    if (token) {
      this.agentTokens.delete(agentId);
      this.tokenToAgent.delete(token);
    }
    const endpoint = this.endpoints.get(agentId);
    if (endpoint) {
      this.endpoints.delete(agentId);
      void Promise.resolve(endpoint.revoke()).catch(() => undefined);
    }
  }

  getMemberEnv(agentId: string): Record<string, string> {
    const token = this.getMemberToken(agentId);
    const urlOption = this.options.daemonUrl;
    const daemonUrl = typeof urlOption === 'function' ? urlOption() : urlOption;
    const env: Record<string, string> = {
      MULTIOPS_PROJECT_ID: this.projectId,
      MULTIOPS_AGENT_ID: agentId,
      MULTIOPS_AGENT_TOKEN: token,
    };
    if (daemonUrl) env.MULTIOPS_DAEMON_URL = daemonUrl;
    if (this.options.cliPath) env.MULTIOPS_CLI_PATH = this.options.cliPath;
    const endpoint = this.ensureEndpoint(agentId);
    if (endpoint) env.MULTIOPS_TEAM_MCP_URL = endpoint.url;
    return env;
  }

  private ensureEndpoint(agentId: string): MeshToolSetEndpointLike | undefined {
    if (!this.options.mcpRelay) return undefined;
    const existing = this.endpoints.get(agentId);
    if (existing) return existing;
    const token = this.getMemberToken(agentId);
    const toolset = this.getTeamToolset(agentId);
    const endpoint = this.options.mcpRelay.mountToolSet({
      label: `team-${this.projectId}-${agentId}`,
      tools: toolset.tools,
      invoke: (toolName, args) => toolset.invoke(toolName, args),
      token,
      branchId: agentId,
    });
    this.endpoints.set(agentId, endpoint);
    return endpoint;
  }

  getMemberEndpoint(agentId: string): MeshToolSetEndpointLike | undefined {
    return this.ensureEndpoint(agentId);
  }

  /** Serialize the wakeup outcome summary for diagnostics. */
  describeWakeupOutcome(outcome: MeshWakeupOutcome): string {
    return `mesh wakeup ${outcome}`;
  }

  close(): void {
    this.router.dispose();
    for (const endpoint of Array.from(this.endpoints.values())) {
      void Promise.resolve(endpoint.revoke()).catch(() => undefined);
    }
    this.endpoints.clear();
    this.toolsets.clear();
    this.agentTokens.clear();
    this.tokenToAgent.clear();
    try {
      this.store.close();
    } catch {
      // Ignore close errors.
    }
  }
}

export type { MeshDelivery };
