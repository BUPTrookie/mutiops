import { z, type ZodTypeAny } from 'zod';
import { MeshMessageRefSchema } from '@multiops/contracts';
import type {
  MeshDelivery,
  MeshIsolationLevel,
  MeshMessage,
  MeshMessageRef,
  MeshRoleProfile,
  MeshWorkspaceMode,
  ProjectMember,
  ProjectMemberPermissions,
} from '@multiops/contracts';
import type { MeshMemberConfigPatch } from '@multiops/workspace-manager';
import type {
  MeshToolDescriptor,
  SpawnMemberResult,
  TeamMeshApi,
  TeamReadScope,
} from './types.js';
import type { OperatorToolProvider } from './operator-tools.js';
import { resolveMemberCapabilities } from './defaults.js';

function parseToolArgs<T>(schema: ZodTypeAny, args: unknown, label: string): T {
  const result = schema.safeParse(args ?? {});
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid arguments for ${label}: ${detail}`);
  }
  return result.data as T;
}

function tool(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
): MeshToolDescriptor {
  return { name, description, inputSchema };
}

const TEAM_TOOL_DESCRIPTORS: readonly MeshToolDescriptor[] = [
  tool('team_roster', '查看当前项目全部成员、角色职责、实时状态与未读计数。', {
    type: 'object',
    additionalProperties: false,
    properties: {},
  }),
  tool('team_post', '在项目公共留言板发言；正文中 @agentId / @all / @user 会自动唤醒对应成员。', {
    type: 'object',
    additionalProperties: false,
    required: ['body'],
    properties: {
      body: { type: 'string', minLength: 1, description: '留言正文，可包含 @agentId 提及。' },
      subject: { type: 'string', minLength: 1, description: '可选主题。' },
      refs: {
        type: 'array',
        description: '可选引用（file/commit/branch/artifact/verify_result/spec）。',
        items: {
          type: 'object',
          required: ['kind', 'id'],
          properties: {
            kind: {
              type: 'string',
              enum: ['file', 'commit', 'branch', 'artifact', 'verify_result', 'spec'],
            },
            id: { type: 'string', minLength: 1 },
            label: { type: 'string', minLength: 1 },
          },
        },
      },
      replyToMessageId: { type: 'string', minLength: 1, description: '可选：回复某条消息。' },
    },
  }),
  tool('team_send', '向指定成员发送定向消息（direct），自动唤醒收件人。', {
    type: 'object',
    additionalProperties: false,
    required: ['to', 'body'],
    properties: {
      to: {
        description: '收件成员 agentId（单个或数组），也可使用 user。',
        anyOf: [
          { type: 'string', minLength: 1 },
          { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
        ],
      },
      body: { type: 'string', minLength: 1 },
      subject: { type: 'string', minLength: 1 },
      refs: {
        type: 'array',
        items: {
          type: 'object',
          required: ['kind', 'id'],
          properties: {
            kind: {
              type: 'string',
              enum: ['file', 'commit', 'branch', 'artifact', 'verify_result', 'spec'],
            },
            id: { type: 'string', minLength: 1 },
            label: { type: 'string', minLength: 1 },
          },
        },
      },
      replyToMessageId: { type: 'string', minLength: 1 },
    },
  }),
  tool('team_read', '只读拉取公共留言板（board）或自己的收件箱（inbox），不会隐式确认已读。', {
    type: 'object',
    additionalProperties: false,
    properties: {
      scope: { type: 'string', enum: ['board', 'inbox', 'all'], default: 'all' },
      afterSeq: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1 },
    },
  }),
  tool('team_status', '更新自己的单行状态栏（statusLine），让其他成员看到当前进展。', {
    type: 'object',
    additionalProperties: false,
    required: ['statusLine'],
    properties: {
      statusLine: { type: 'string', description: '一句话进展状态。' },
    },
  }),
  tool('team_ask_human', '向 @user 发送高优求助/确认请求，并将自己置为等待人工回复。', {
    type: 'object',
    additionalProperties: false,
    required: ['question'],
    properties: {
      question: { type: 'string', minLength: 1 },
      options: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        description: '可选选项列表。',
      },
    },
  }),
  tool('team_spawn', '动态招募新成员：按 roleProfile/workspaceMode 分配工作区（isolated 独立 worktree / inherit 共享根目录）、加入花名册并发送任务简报唤醒。', {
    type: 'object',
    additionalProperties: false,
    required: ['agentId', 'roleSummary', 'brief'],
    properties: {
      agentId: { type: 'string', minLength: 1 },
      displayName: { type: 'string', minLength: 1 },
      roleSummary: { type: 'string', minLength: 1 },
      roleProfile: {
        type: 'string',
        enum: ['coordinator', 'spec', 'leader', 'coder', 'verifier', 'profiler', 'custom'],
        description: '角色画像（缺省按 agentId 前缀推断）。',
      },
      workspaceMode: {
        type: 'string',
        enum: ['inherit', 'isolated'],
        description: '工作区模式：coder 默认 isolated 独立 worktree，其余默认 inherit 共享根目录。',
      },
      permissions: {
        type: 'object',
        additionalProperties: false,
        description: '可选权限覆写（未提供的能力位按 roleProfile 默认值补齐）。',
        properties: {
          canSpawn: { type: 'boolean' },
          canFreezeSpec: { type: 'boolean' },
          canDeliver: { type: 'boolean' },
          canInitWorkspace: { type: 'boolean' },
          canBuildVerify: { type: 'boolean' },
          canSealBaseline: { type: 'boolean' },
          canRecordRag: { type: 'boolean' },
          workspaceWrite: { type: 'boolean' },
          isolationLevel: { type: 'string', enum: ['trusted', 'blackbox'] },
          deniedReadPaths: { type: 'array', items: { type: 'string', minLength: 1 } },
          deniedGlobs: { type: 'array', items: { type: 'string', minLength: 1 } },
        },
      },
      harnessPresetId: { type: 'string', minLength: 1 },
      model: { type: 'string', minLength: 1 },
      reasoningEffort: { type: 'string', minLength: 1 },
      branchId: { type: 'string', minLength: 1 },
      brief: { type: 'string', minLength: 1 },
    },
  }),
  tool('team_switch_model', '在线切换成员（或自己）的 Harness 预设/模型/思考强度，无需重建工作区；切换 Harness 会清空旧 providerSessionId。', {
    type: 'object',
    additionalProperties: false,
    required: ['agentId'],
    properties: {
      agentId: { type: 'string', minLength: 1, description: '目标成员 agentId。' },
      harnessPresetId: { type: 'string', minLength: 1 },
      model: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
        description: '模型覆盖；传 null 或 "" 清空为默认模型。',
      },
      reasoningEffort: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
        description: '思考强度；传 null 或 "" 清空为默认。',
      },
      reason: { type: 'string', minLength: 1 },
    },
  }),
  tool('team_stop', '停止一个已完成任务的成员（abort 进行中的会话并置为 stopped）。', {
    type: 'object',
    additionalProperties: false,
    required: ['agentId'],
    properties: {
      agentId: { type: 'string', minLength: 1 },
      reason: { type: 'string', minLength: 1 },
    },
  }),
];

const TeamPostArgsSchema = z.object({
  body: z.string().min(1),
  subject: z.string().min(1).optional(),
  refs: z.array(MeshMessageRefSchema).optional(),
  replyToMessageId: z.string().min(1).optional(),
});

const TeamSendArgsSchema = z.object({
  to: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .transform((value) => (Array.isArray(value) ? value : [value])),
  body: z.string().min(1),
  subject: z.string().min(1).optional(),
  refs: z.array(MeshMessageRefSchema).optional(),
  replyToMessageId: z.string().min(1).optional(),
});

const TeamReadArgsSchema = z.object({
  scope: z.enum(['board', 'inbox', 'all']).default('all'),
  afterSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
});

const TeamStatusArgsSchema = z.object({
  statusLine: z.string(),
});

const TeamAskHumanArgsSchema = z.object({
  question: z.string().min(1),
  options: z.array(z.string().min(1)).optional(),
});

const TeamPermissionPatchSchema = z.object({
  canSpawn: z.boolean().optional(),
  canFreezeSpec: z.boolean().optional(),
  canDeliver: z.boolean().optional(),
  canInitWorkspace: z.boolean().optional(),
  canBuildVerify: z.boolean().optional(),
  canSealBaseline: z.boolean().optional(),
  canRecordRag: z.boolean().optional(),
  workspaceWrite: z.boolean().optional(),
  isolationLevel: z.enum(['trusted', 'blackbox']).optional(),
  deniedReadPaths: z.array(z.string().min(1)).optional(),
  deniedGlobs: z.array(z.string().min(1)).optional(),
});

const TeamSpawnArgsSchema = z.object({
  agentId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  roleSummary: z.string().min(1),
  roleProfile: z.enum(['coordinator', 'spec', 'leader', 'coder', 'verifier', 'profiler', 'custom']).optional(),
  workspaceMode: z.enum(['inherit', 'isolated']).optional(),
  permissions: TeamPermissionPatchSchema.optional(),
  harnessPresetId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  reasoningEffort: z.string().min(1).optional(),
  branchId: z.string().min(1).optional(),
  brief: z.string().min(1),
});

const TeamSwitchModelArgsSchema = z.object({
  agentId: z.string().min(1),
  harnessPresetId: z.string().min(1).optional(),
  model: z.union([z.string(), z.null()]).optional(),
  reasoningEffort: z.union([z.string(), z.null()]).optional(),
  reason: z.string().min(1).optional(),
});

const TeamStopArgsSchema = z.object({
  agentId: z.string().min(1),
  reason: z.string().min(1).optional(),
});

export interface TeamRosterEntry {
  agentId: string;
  displayName: string;
  roleSummary: string;
  roleProfile: MeshRoleProfile;
  workspaceMode: MeshWorkspaceMode;
  harnessPresetId: string;
  model?: string;
  reasoningEffort?: string;
  branchId?: string;
  parentAgentId?: string;
  state: ProjectMember['state'];
  statusLine: string;
  unreadCount: number;
}

function rosterEntry(member: ProjectMember): TeamRosterEntry {
  const capabilities = resolveMemberCapabilities(member);
  return {
    agentId: member.agentId,
    displayName: member.displayName,
    roleSummary: member.roleSummary,
    roleProfile: capabilities.roleProfile,
    workspaceMode: capabilities.workspaceMode,
    harnessPresetId: member.harnessPresetId,
    ...(member.model ? { model: member.model } : {}),
    ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}),
    ...(member.branchId ? { branchId: member.branchId } : {}),
    ...(member.parentAgentId ? { parentAgentId: member.parentAgentId } : {}),
    state: member.state,
    statusLine: member.statusLine,
    unreadCount: member.unreadCount,
  };
}

/**
 * Native collaboration MCP tools (`team_*`) exposed to every mesh member.
 * Mounted as a per-member HTTP MCP endpoint and shared with `multiops team` via `/team-api`.
 */
export class TeamMcpToolset {
  readonly agentId: string;
  readonly tools: readonly MeshToolDescriptor[];

  constructor(
    private readonly mesh: TeamMeshApi,
    agentId: string,
    private readonly operator?: OperatorToolProvider,
  ) {
    this.agentId = agentId;
    this.tools = operator
      ? [...TEAM_TOOL_DESCRIPTORS, ...operator.listDescriptors(agentId)]
      : TEAM_TOOL_DESCRIPTORS;
  }

  async invoke(toolName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const member = this.mesh.getMember(this.agentId);
    if (!member) {
      throw new Error(`Unknown mesh member "@${this.agentId}"`);
    }
    if (member.state === 'stopped') {
      throw new Error(`Mesh member "@${this.agentId}" is stopped and cannot call team tools`);
    }
    if (this.operator?.hasTool(toolName)) {
      return this.operator.invoke(this.agentId, member, toolName, args);
    }
    switch (toolName) {
      case 'team_roster':
        return this.teamRoster();
      case 'team_post':
        return this.teamPost(args);
      case 'team_send':
        return this.teamSend(args);
      case 'team_read':
        return this.teamRead(args);
      case 'team_status':
        return this.teamStatus(args);
      case 'team_ask_human':
        return this.teamAskHuman(args);
      case 'team_spawn':
        return this.teamSpawn(args);
      case 'team_switch_model':
        return this.teamSwitchModel(args);
      case 'team_stop':
        return this.teamStop(args);
      default:
        throw new Error(`Unknown team tool "${toolName}"`);
    }
  }

  private teamRoster(): { members: TeamRosterEntry[] } {
    return { members: this.mesh.listMembers().map(rosterEntry) };
  }

  private outboundAgentHop(): number {
    return this.mesh.getOutboundHop(this.agentId) ?? 1;
  }

  private teamPost(args: Record<string, unknown>) {
    const input = parseToolArgs<z.infer<typeof TeamPostArgsSchema>>(
      TeamPostArgsSchema,
      args,
      'team_post',
    );
    const result = this.mesh.postMessage({
      fromAgentId: this.agentId,
      channel: 'board',
      body: input.body,
      ...(input.subject ? { subject: input.subject } : {}),
      ...(input.refs ? { refs: input.refs as MeshMessageRef[] } : {}),
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      hopCount: this.outboundAgentHop(),
    });
    this.mesh.noteAgentReply?.(this.agentId);
    return result;
  }

  private teamSend(args: Record<string, unknown>) {
    const input = parseToolArgs<z.infer<typeof TeamSendArgsSchema>>(
      TeamSendArgsSchema,
      args,
      'team_send',
    );
    const result = this.mesh.postMessage({
      fromAgentId: this.agentId,
      channel: 'direct',
      to: input.to,
      body: input.body,
      ...(input.subject ? { subject: input.subject } : {}),
      ...(input.refs ? { refs: input.refs as MeshMessageRef[] } : {}),
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      hopCount: this.outboundAgentHop(),
    });
    this.mesh.noteAgentReply?.(this.agentId);
    return result;
  }

  private teamRead(
    args: Record<string, unknown>,
  ): { scope: TeamReadScope; messages: MeshMessage[]; unreadCount: number } {
    const input = parseToolArgs<z.infer<typeof TeamReadArgsSchema>>(
      TeamReadArgsSchema,
      args,
      'team_read',
    );
    const messages = this.mesh.readMessages(this.agentId, input.scope, {
      ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    const member = this.mesh.getMember(this.agentId);
    return {
      scope: input.scope,
      messages,
      unreadCount: member?.unreadCount ?? 0,
    };
  }

  private teamStatus(args: Record<string, unknown>) {
    const input = parseToolArgs<z.infer<typeof TeamStatusArgsSchema>>(
      TeamStatusArgsSchema,
      args,
      'team_status',
    );
    const member = this.mesh.updateStatus(this.agentId, input.statusLine);
    return {
      agentId: member.agentId,
      state: member.state,
      statusLine: member.statusLine,
      updatedAt: member.updatedAt,
    };
  }

  private teamAskHuman(args: Record<string, unknown>) {
    const input = parseToolArgs<z.infer<typeof TeamAskHumanArgsSchema>>(
      TeamAskHumanArgsSchema,
      args,
      'team_ask_human',
    );
    const optionsText =
      input.options && input.options.length > 0
        ? `\n\n请选择：\n${input.options.map((option, index) => `${index + 1}. ${option}`).join('\n')}`
        : '';
    const result = this.mesh.postMessage({
      fromAgentId: this.agentId,
      channel: 'direct',
      to: ['user'],
      subject: '需要人工确认',
      body: `${input.question}${optionsText}`,
      requiresHumanReply: true,
      hopCount: this.mesh.getOutboundHop(this.agentId) ?? 0,
    });
    this.mesh.noteAgentReply?.(this.agentId);
    this.mesh.setWaiting(this.agentId, '等待用户回复');
    return result;
  }

  private async teamSpawn(args: Record<string, unknown>): Promise<SpawnMemberResult> {
    const input = parseToolArgs<z.infer<typeof TeamSpawnArgsSchema>>(
      TeamSpawnArgsSchema,
      args,
      'team_spawn',
    );
    const caller = this.mesh.getMember(this.agentId);
    const callerCapabilities = caller ? resolveMemberCapabilities(caller) : undefined;
    if (!callerCapabilities?.canSpawn) {
      throw new Error(
        `FORBIDDEN: member "@${this.agentId}" lacks canSpawn permission to recruit members`,
      );
    }
    return this.mesh.spawnMember({
      ...input,
      ...(input.roleProfile ? { roleProfile: input.roleProfile as MeshRoleProfile } : {}),
      ...(input.workspaceMode ? { workspaceMode: input.workspaceMode as MeshWorkspaceMode } : {}),
      ...(input.permissions
        ? {
            permissions: input.permissions as Partial<ProjectMemberPermissions> & {
              isolationLevel?: MeshIsolationLevel;
            },
          }
        : {}),
      parentAgentId: this.agentId,
      actorAgentId: this.agentId,
    });
  }

  private teamSwitchModel(args: Record<string, unknown>): { member: ProjectMember } {
    const input = parseToolArgs<z.infer<typeof TeamSwitchModelArgsSchema>>(
      TeamSwitchModelArgsSchema,
      args,
      'team_switch_model',
    );
    const caller = this.mesh.getMember(this.agentId);
    if (!caller) {
      throw new Error(`Unknown mesh member "@${this.agentId}"`);
    }
    if (input.agentId !== this.agentId && !resolveMemberCapabilities(caller).canSpawn) {
      throw new Error(
        `FORBIDDEN: member "@${this.agentId}" lacks canSpawn permission to switch config for "@${input.agentId}"`,
      );
    }
    if (!this.mesh.updateMemberConfig) {
      throw new Error('Mesh runtime does not support updateMemberConfig');
    }
    const patch: MeshMemberConfigPatch = {
      ...(input.harnessPresetId !== undefined ? { harnessPresetId: input.harnessPresetId } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.reasoningEffort !== undefined
        ? { reasoningEffort: input.reasoningEffort }
        : {}),
    };
    const member = this.mesh.updateMemberConfig(input.agentId, patch, this.agentId);
    return { member };
  }

  private async teamStop(args: Record<string, unknown>): Promise<{ member: ProjectMember }> {
    const input = parseToolArgs<z.infer<typeof TeamStopArgsSchema>>(
      TeamStopArgsSchema,
      args,
      'team_stop',
    );
    const caller = this.mesh.getMember(this.agentId);
    if (!caller) {
      throw new Error(`Unknown mesh member "@${this.agentId}"`);
    }
    if (input.agentId !== this.agentId && !resolveMemberCapabilities(caller).canSpawn) {
      throw new Error(
        `FORBIDDEN: member "@${this.agentId}" lacks canSpawn permission to stop "@${input.agentId}"`,
      );
    }
    const member = await this.mesh.stopMember(input.agentId, input.reason, this.agentId);
    return { member };
  }
}

export function listTeamToolDescriptors(): readonly MeshToolDescriptor[] {
  return TEAM_TOOL_DESCRIPTORS;
}

export type { MeshDelivery };
