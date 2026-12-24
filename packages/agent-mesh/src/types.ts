import type {
  MeshDelivery,
  MeshMessage,
  MeshPostMessageInput,
  MeshRoleProfile,
  MeshWorkspaceMode,
  ProjectMember,
  ProjectMemberPermissions,
} from '@multiops/contracts';
import type { MeshMemberConfigPatch } from '@multiops/workspace-manager';
import type { ScopedMcpEndpoint } from '@multiops/contracts';

export type TeamReadScope = 'board' | 'inbox' | 'all';

export interface SpawnMemberInput {
  agentId: string;
  displayName?: string;
  roleSummary: string;
  roleProfile?: MeshRoleProfile;
  workspaceMode?: MeshWorkspaceMode;
  harnessPresetId?: string;
  model?: string;
  reasoningEffort?: string;
  branchId?: string;
  brief: string;
  parentAgentId?: string;
  /** Member or `'user'` performing the spawn; non-user actors must have `canSpawn`. */
  actorAgentId?: string;
  permissions?: Partial<ProjectMemberPermissions>;
}

export interface SpawnMemberResult {
  member: ProjectMember;
  message?: MeshMessage;
}

export interface TeamMeshApi {
  readonly projectId: string;
  listMembers(): ProjectMember[];
  getMember(agentId: string): ProjectMember | undefined;
  readMessages(
    agentId: string,
    scope: TeamReadScope,
    options?: { afterSeq?: number; limit?: number },
  ): MeshMessage[];
  postMessage(input: MeshPostMessageInput): { message: MeshMessage; deliveries: MeshDelivery[] };
  updateStatus(agentId: string, statusLine: string): ProjectMember;
  setWaiting(agentId: string, statusLine?: string): ProjectMember;
  spawnMember(input: SpawnMemberInput): Promise<SpawnMemberResult>;
  stopMember(agentId: string, reason?: string, actorAgentId?: string): Promise<ProjectMember>;
  updateMemberConfig?(
    agentId: string,
    patch: MeshMemberConfigPatch,
    actorAgentId?: string,
  ): ProjectMember;
  getOutboundHop(agentId: string): number | undefined;
  /** Mark that the currently running wakeup turn produced an explicit team reply. */
  noteAgentReply?(agentId: string): void;
}

export interface MeshToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MeshToolSetMountOptions {
  label?: string;
  endpointId?: string;
  tools: readonly MeshToolDescriptor[];
  invoke: (toolName: string, args: Record<string, unknown>) => unknown | Promise<unknown>;
  token?: string;
  branchId?: string;
  onRevoke?: (reason?: string) => void;
}

export interface MeshToolSetEndpointLike {
  readonly endpointId: string;
  readonly label?: string;
  readonly url: string;
  readonly bearerToken: string;
  readonly branchId: string;
  readonly allowedTools: readonly string[];
  readonly maxEvalQuota: number;
  readonly allowRag: boolean;
  invokeTool(call: {
    callId?: string;
    toolName: string;
    arguments: Record<string, unknown>;
  }): Promise<{
    ok: boolean;
    output?: unknown;
    textSummary?: string;
    errorCode?: string;
    errorMessage?: string;
    durationMs?: number;
  }>;
  revoke(reason?: string): Promise<void>;
}

/** Adapt a generic toolset endpoint to the `@multiops/contracts` `ScopedMcpEndpoint` shape. */
export function toScopedEndpoint(endpoint: MeshToolSetEndpointLike): ScopedMcpEndpoint {
  return {
    endpointId: endpoint.endpointId,
    url: endpoint.url,
    bearerToken: endpoint.bearerToken,
    branchId: endpoint.branchId,
    allowedTools: [...endpoint.allowedTools],
    maxEvalQuota: endpoint.maxEvalQuota,
    allowRag: endpoint.allowRag,
    async invokeTool(call) {
      const result = await endpoint.invokeTool(call);
      return {
        ok: result.ok,
        ...(result.output !== undefined ? { output: result.output } : {}),
        ...(result.textSummary !== undefined ? { textSummary: result.textSummary } : {}),
        ...(result.errorMessage !== undefined ? { errorMessage: result.errorMessage } : {}),
        ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
      };
    },
    revoke: () => endpoint.revoke(),
  };
}

/** Structural subset of `HttpMcpRelayServer` needed by the mesh package. */
export interface MeshMcpRelayLike {
  mountToolSet(options: MeshToolSetMountOptions): MeshToolSetEndpointLike;
}
