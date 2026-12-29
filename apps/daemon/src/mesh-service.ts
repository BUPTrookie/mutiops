import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  allocateDefaultMeshWorktree,
  createDefaultMeshMembers,
  DEFAULT_MESH_MEMBERS,
  isOperatorToolName,
  ProjectAgentMesh,
  resolveMeshTemplate,
  type OperatorRuntimeOptions,
  type ResolvedMeshTemplate,
} from '@multiops/agent-mesh';
import type {
  MeshEvent,
  ProjectMember,
  RoleHarnessBinding,
  StandardAgentEvent,
  TaskMeta,
} from '@multiops/contracts';
import type { AgentHarnessInstance, AgentHarnessRegistry } from '@multiops/contracts';
import type { HttpMcpRelayServer } from '@multiops/ascend-toolchain';
import {
  MeshNotFoundError,
  MeshStore,
  MeshStoreError,
  MeshUnavailableError,
  MeshValidationError,
  type TaskWorkspaceLayout,
  type TaskWorkspaceManager,
} from '@multiops/workspace-manager';

export interface DaemonMeshServiceOptions {
  workspaceManager: TaskWorkspaceManager;
  harnessRegistry: AgentHarnessRegistry;
  mcpRelayServer: HttpMcpRelayServer;
  getDaemonUrl?: () => string | undefined;
  cliPath?: string;
  onEvent?: (projectId: string, event: MeshEvent) => void;
  operatorRuntimeFactory?: (input: {
    projectId: string;
    meta: TaskMeta;
    layout: TaskWorkspaceLayout;
    template: ResolvedMeshTemplate;
    store: MeshStore;
  }) => OperatorRuntimeOptions | undefined;
  resolveMemberHarness?: (input: {
    projectId: string;
    meta: TaskMeta;
    member: ProjectMember;
  }) => AgentHarnessInstance | undefined | Promise<AgentHarnessInstance | undefined>;
  onAgentStreamEvent?: (
    projectId: string,
    agentId: string,
    dispatchId: string,
    event: StandardAgentEvent,
  ) => void;
}

function roleForAgent(
  agentId: string,
  roleBindings: readonly RoleHarnessBinding[] = [],
): string {
  if (agentId === 'coordinator') return 'coordinator';
  if (agentId === 'leader' || agentId.startsWith('leader-')) return 'stage2_leader';
  if (agentId === 'spec' || agentId.startsWith('spec-')) return 'stage1_design';
  if (agentId.startsWith('verifier')) {
    return roleBindings.some((binding) => binding.role === 'stage3_verify')
      ? 'stage3_verify'
      : 'stage1_design';
  }
  if (
    agentId === 'executor' ||
    agentId.startsWith('executor-') ||
    agentId.startsWith('coder-') ||
    agentId === 'coder'
  ) {
    return 'stage2_subagent';
  }
  return 'stage2_subagent';
}

function mapMeshHttpError(err: unknown): { status: number; message: string } {
  if (err instanceof MeshStoreError) {
    const statusByCode: Record<MeshStoreError['code'], number> = {
      VALIDATION: 400,
      NOT_FOUND: 404,
      FORBIDDEN: 403,
      CONFLICT: 409,
      UNAVAILABLE: 503,
      CORRUPTED: 500,
    };
    return { status: statusByCode[err.code], message: err.message };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('FORBIDDEN')) return { status: 403, message };
  if (message.startsWith('Invalid arguments')) return { status: 400, message };
  if (message.startsWith('Unknown team tool')) return { status: 400, message };
  if (message.startsWith('Unknown mesh member')) return { status: 404, message };
  if (message.includes('is stopped and cannot call')) return { status: 403, message };
  return { status: 500, message };
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1_048_576): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > maxBytes) {
      throw new MeshValidationError('Request body too large');
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new MeshValidationError('Malformed JSON body');
  }
}

function setTeamApiCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-MultiOps-Agent-Id');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
}

function sendTeamJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function pickDefined(
  record: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (record[key] !== undefined) out[key] = record[key];
  }
  return out;
}

function mapTeamAction(
  action: string,
  record: Record<string, unknown>,
): { tool: string; args: Record<string, unknown> } | undefined {
  const canonical = action.replace(/-/g, '_');
  const nestedArgs =
    record.args && typeof record.args === 'object' && !Array.isArray(record.args)
      ? (record.args as Record<string, unknown>)
      : undefined;
  const isMergedTeamTool = canonical === 'team_msg' || canonical === 'team_manage';
  if (isOperatorToolName(canonical) || isMergedTeamTool) {
    const { action: _omitAction, args: _omitArgs, ...rest } = record;
    const merged: Record<string, unknown> = {
      ...rest,
      ...(nestedArgs ?? {}),
    };
    if (
      canonical === 'ascend_run' ||
      canonical === 'op_context' ||
      isMergedTeamTool
    ) {
      const subAction =
        (typeof rest.action === 'string' && rest.action.trim().length > 0
          ? rest.action.trim()
          : undefined) ??
        (nestedArgs && typeof nestedArgs.action === 'string' && nestedArgs.action.trim().length > 0
          ? nestedArgs.action.trim()
          : undefined);
      if (subAction !== undefined) merged.action = subAction;
    }
    return { tool: canonical, args: merged };
  }
  switch (canonical) {
    case 'roster':
      return { tool: 'team_roster', args: {} };
    case 'post':
      return {
        tool: 'team_post',
        args: pickDefined(record, ['body', 'subject', 'refs', 'replyToMessageId']),
      };
    case 'send':
      return {
        tool: 'team_send',
        args: pickDefined(record, ['to', 'body', 'subject', 'refs', 'replyToMessageId']),
      };
    case 'read':
      return { tool: 'team_read', args: pickDefined(record, ['scope', 'afterSeq', 'limit']) };
    case 'status':
      return { tool: 'team_status', args: pickDefined(record, ['statusLine']) };
    case 'ask_human':
    case 'askHuman':
      return { tool: 'team_ask_human', args: pickDefined(record, ['question', 'options']) };
    case 'spawn':
      return {
        tool: 'team_spawn',
        args: pickDefined(record, [
          'agentId',
          'displayName',
          'roleSummary',
          'roleProfile',
          'workspaceMode',
          'permissions',
          'harnessPresetId',
          'model',
          'reasoningEffort',
          'branchId',
          'brief',
        ]),
      };
    case 'switch_model':
    case 'switchModel':
      return {
        tool: 'team_switch_model',
        args: pickDefined(record, [
          'agentId',
          'harnessPresetId',
          'model',
          'reasoningEffort',
          'reason',
        ]),
      };
    case 'stop':
      return { tool: 'team_stop', args: pickDefined(record, ['agentId', 'reason']) };
    default:
      return undefined;
  }
}

/**
 * Hosts every project's `ProjectAgentMesh` inside the daemon and exposes the single
 * `/team-api/:projectId` HTTP endpoint used by the `multiops team` CLI fallback (Bearer token
 * per agent -> `team_*` tool dispatch).
 */
export class DaemonMeshService {
  private readonly workspaceManager: TaskWorkspaceManager;
  private readonly harnessRegistry: AgentHarnessRegistry;
  private readonly mcpRelayServer: HttpMcpRelayServer;
  private readonly getDaemonUrl?: () => string | undefined;
  private readonly cliPath?: string;
  private readonly onEvent?: (projectId: string, event: MeshEvent) => void;
  private readonly operatorRuntimeFactory?: DaemonMeshServiceOptions['operatorRuntimeFactory'];
  private readonly resolveMemberHarness?: DaemonMeshServiceOptions['resolveMemberHarness'];
  private readonly onAgentStreamEvent?: DaemonMeshServiceOptions['onAgentStreamEvent'];
  private readonly meshes = new Map<string, Promise<ProjectAgentMesh>>();
  private closed = false;

  constructor(options: DaemonMeshServiceOptions) {
    this.workspaceManager = options.workspaceManager;
    this.harnessRegistry = options.harnessRegistry;
    this.mcpRelayServer = options.mcpRelayServer;
    this.getDaemonUrl = options.getDaemonUrl;
    this.cliPath = options.cliPath;
    this.onEvent = options.onEvent;
    this.operatorRuntimeFactory = options.operatorRuntimeFactory;
    this.resolveMemberHarness = options.resolveMemberHarness;
    this.onAgentStreamEvent = options.onAgentStreamEvent;
  }

  /** Lazily load (and seed for mesh-mode projects) the mesh for a project. */
  getMesh(projectId: string): Promise<ProjectAgentMesh> {
    if (this.closed) {
      return Promise.reject(new MeshUnavailableError('Daemon mesh service is closed'));
    }
    if (!projectId || /[\\/:*?"<>|]/.test(projectId) || projectId === '.' || projectId === '..') {
      return Promise.reject(new MeshValidationError(`Invalid projectId "${projectId}"`));
    }
    const existing = this.meshes.get(projectId);
    if (existing) return existing;
    const created = this.createMesh(projectId);
    this.meshes.set(projectId, created);
    created.catch(() => {
      if (this.meshes.get(projectId) === created) {
        this.meshes.delete(projectId);
      }
    });
    return created;
  }

  private async createMesh(projectId: string): Promise<ProjectAgentMesh> {
    if (this.closed) {
      throw new MeshUnavailableError('Daemon mesh service is closed');
    }
    const layout = this.workspaceManager.getLayout(projectId);
    let meta: TaskMeta;
    try {
      meta = await this.workspaceManager.loadTaskMeta(projectId);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        throw new MeshNotFoundError(`Mesh project "${projectId}" not found`);
      }
      throw err;
    }
    const store = new MeshStore(layout, {
      onEvent: (event) => {
        this.onEvent?.(projectId, event);
      },
    });
    try {
      const roleBindings = meta.config.roleBindings;
      const bindingFor = (role: string): RoleHarnessBinding | undefined =>
        roleBindings.find((binding) => binding.role === role);
      const roleOfAgent: Record<string, string> = {
        coordinator: 'coordinator',
        spec: 'stage1_design',
        leader: 'stage2_leader',
        executor: 'stage2_subagent',
        coder: 'stage2_subagent',
      };
      const presetFor = (role: string): string | undefined => bindingFor(role)?.presetId;
      const mapByAgent = (
        pick: (binding: RoleHarnessBinding | undefined) => string | undefined,
      ): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const [agentId, role] of Object.entries(roleOfAgent)) {
          const value = pick(bindingFor(role));
          if (value) out[agentId] = value;
        }
        return out;
      };
      const defaultHarnessPresetId = presetFor('stage2_subagent') ?? 'claude-code';
      const worktreePath = meta.config.workspaceDir ?? layout.taskDir;
      const templateId = meta.config.meshTemplate ?? 'standard-operator';
      const configuredReferenceMode =
        meta.config.strategyOptions?.referenceMode === 'blackbox' ? 'blackbox' : 'source';
      const template = resolveMeshTemplate({
        templateId,
        referenceMode: templateId === 'forgekernel-whitebox' ? 'source' : configuredReferenceMode,
        frozenDir: layout.frozenDir,
        sealedDir: path.join(layout.stage2Dir, 'sealed'),
      });
      const operatorRuntime = this.operatorRuntimeFactory?.({
        projectId,
        meta,
        layout,
        template,
        store,
      });
      if (meta.config.executionMode === 'mesh' && store.listMembers().length === 0) {
        const isolatedWorktreeByAgent: Record<
          string,
          { worktreePath: string; branchId?: string }
        > = {};
        for (const spec of DEFAULT_MESH_MEMBERS) {
          if (spec.workspaceMode !== 'isolated') continue;
          const branchId = `mesh/${projectId}/${spec.agentId}`;
          isolatedWorktreeByAgent[spec.agentId] = await allocateDefaultMeshWorktree({
            projectRoot: worktreePath,
            agentId: spec.agentId,
            branchId,
          });
        }
        const defaultMembers = createDefaultMeshMembers({
          worktreePath,
          harnessPresetId: defaultHarnessPresetId,
          presetByAgent: {
            coordinator: presetFor('coordinator') ?? defaultHarnessPresetId,
            spec: presetFor('stage1_design') ?? defaultHarnessPresetId,
            leader: presetFor('stage2_leader') ?? defaultHarnessPresetId,
            executor: presetFor('stage2_subagent') ?? defaultHarnessPresetId,
            coder: presetFor('stage2_subagent') ?? defaultHarnessPresetId,
          },
          modelByAgent: mapByAgent((binding) => binding?.model),
          reasoningEffortByAgent: mapByAgent((binding) => binding?.reasoningEffort),
          template,
          isolatedWorktreeByAgent,
        });
        for (const member of defaultMembers) {
          store.upsertMember(member);
        }
      }
      return new ProjectAgentMesh({
        store,
        resolveHarness: (member) => this.resolveHarness(meta, member),
        mcpRelay: this.mcpRelayServer,
        daemonUrl: () => this.getDaemonUrl?.(),
        defaultWorktreeRoot: worktreePath,
        defaultHarnessPresetId,
        template,
        ...(this.cliPath ? { cliPath: this.cliPath } : {}),
        ...(operatorRuntime ? { operator: operatorRuntime } : {}),
        onAgentStreamEvent: (agentId, dispatchId, event) => {
          this.onAgentStreamEvent?.(projectId, agentId, dispatchId, event);
        },
      });
    } catch (err) {
      store.close();
      throw err;
    }
  }

  private async resolveHarness(
    meta: TaskMeta,
    member: ProjectMember,
  ): Promise<AgentHarnessInstance | undefined> {
    if (this.resolveMemberHarness) {
      try {
        const resolved = await this.resolveMemberHarness({
          projectId: meta.taskId,
          meta,
          member,
        });
        if (resolved) return resolved;
      } catch {
        // Fall back to the static registry below.
      }
    }
    const registry = this.harnessRegistry;
    const mappedRole = roleForAgent(member.agentId, meta.config.roleBindings);
    const binding: RoleHarnessBinding | undefined =
      meta.config.roleBindings.find((item) => item.role === mappedRole) ??
      meta.config.roleBindings.find((item) => item.role === 'stage2_subagent');
    const candidates = [member.harnessPresetId, binding?.instanceId, binding?.presetId];
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const found = registry.get(candidate);
        if (found) return found;
      } catch {
        // Try the next candidate.
      }
    }
    for (const role of [mappedRole, 'stage2_subagent', 'coordinator']) {
      try {
        const found = registry.resolveForRole(role);
        if (found) return found;
      } catch {
        // Try the next role.
      }
    }
    try {
      return registry.list()[0];
    } catch {
      return undefined;
    }
  }

  /**
   * Handle `POST /team-api/:projectId` for the `multiops team` CLI:
   * Bearer agent token authenticates the caller; `{ action, ... }` maps to a `team_*` tool.
   */
  async handleTeamApiRequest(
    projectId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    setTeamApiCors(res);
    let mesh: ProjectAgentMesh;
    try {
      mesh = await this.getMesh(projectId);
    } catch (err) {
      const mapped = mapMeshHttpError(err);
      sendTeamJson(res, mapped.status, { ok: false, error: mapped.message });
      return;
    }

    const authorization = req.headers.authorization;
    const tokenMatch =
      typeof authorization === 'string' ? /^Bearer\s+(.+)$/i.exec(authorization.trim()) : null;
    const token = tokenMatch?.[1]?.trim() ?? '';
    if (!token) {
      sendTeamJson(res, 401, {
        ok: false,
        error: 'Missing Authorization: Bearer <agent token>',
      });
      return;
    }
    const agentId = mesh.authenticateAgentToken(token);
    if (!agentId) {
      sendTeamJson(res, 401, { ok: false, error: 'Invalid agent token' });
      return;
    }
    const claimedHeader = req.headers['x-multiops-agent-id'];
    const claimed = Array.isArray(claimedHeader) ? claimedHeader[0] : claimedHeader;
    if (typeof claimed === 'string' && claimed.trim().length > 0 && claimed.trim() !== agentId) {
      sendTeamJson(res, 403, {
        ok: false,
        error: `Agent token belongs to "@${agentId}", not "${claimed.trim()}"`,
      });
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const mapped = mapMeshHttpError(err);
      sendTeamJson(res, mapped.status, { ok: false, error: mapped.message });
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendTeamJson(res, 400, { ok: false, error: 'Request body must be a JSON object' });
      return;
    }
    const record = body as Record<string, unknown>;
    const action = typeof record.action === 'string' ? record.action.trim() : '';
    const mapped = mapTeamAction(action, record);
    if (!mapped) {
      sendTeamJson(res, 400, {
        ok: false,
        error: `Unknown team action "${action || '(missing)'}"`,
      });
      return;
    }

    try {
      const result = await mesh.invokeTool(agentId, mapped.tool, mapped.args);
      sendTeamJson(res, 200, { ok: true, action, result });
    } catch (err) {
      const mappedError = mapMeshHttpError(err);
      sendTeamJson(res, mappedError.status, { ok: false, error: mappedError.message });
    }
  }

  async deleteMesh(projectId: string): Promise<void> {
    const pending = this.meshes.get(projectId);
    if (!pending) return;
    this.meshes.delete(projectId);
    try {
      const mesh = await pending;
      mesh.close();
    } catch {
      // Ignore meshes that failed to load.
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = Array.from(this.meshes.values());
    this.meshes.clear();
    for (const promise of pending) {
      try {
        const mesh = await promise;
        mesh.close();
      } catch {
        // Ignore meshes that failed to load.
      }
    }
  }
}
