import type { AgentRole, ProtocolDriverType, RuntimeProfile } from '@multiops/contracts';

export type SessionOwnershipState =
  | 'managed_running'
  | 'managed_idle'
  | 'handed_off_to_user'
  | 'closed';

export interface ManagedSessionRecord {
  dispatchId: string;
  parentDispatchId?: string;
  taskId?: string;
  branchId?: string;
  role: AgentRole | string;
  instanceId: string;
  presetId: string;
  protocolDriver: ProtocolDriverType;
  workingDirectory: string;
  providerSessionId?: string;
  ownershipState: SessionOwnershipState;
  nativeResumeCommand?: string;
  nativeResumeEnv?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface NativeResumeCommandResult {
  command: string;
  executable: string;
  args: string[];
  workingDirectory: string;
  env: Record<string, string>;
}

export interface RegisterDispatchInput {
  dispatchId: string;
  parentDispatchId?: string;
  taskId?: string;
  branchId?: string;
  role: AgentRole | string;
  instanceId: string;
  presetId: string;
  protocolDriver: ProtocolDriverType;
  workingDirectory: string;
  providerSessionId?: string;
  profile?: RuntimeProfile;
  envOverrides?: Record<string, string>;
}

function formatCliArg(token: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(token)) {
    return token;
  }
  return JSON.stringify(token);
}

/**
 * Build a native vendor CLI takeover command (e.g. `claude --resume <id>`,
 * `codex resume <id>`, `qodercli --resume <id>`, `codebuddy --resume <id>`)
 * from a RuntimeProfile and bound providerSessionId.
 */
export function buildNativeResumeCommand(
  profile: RuntimeProfile,
  providerSessionId: string,
  workingDirectory: string,
  envOverrides?: Record<string, string>,
): NativeResumeCommandResult | undefined {
  if (!providerSessionId) {
    return undefined;
  }
  const strategy = profile.resumeStrategy;
  if (!strategy || strategy.mode === 'none') {
    return undefined;
  }
  const executable = profile.executable ?? profile.profileId;
  if (!executable || profile.protocolDriver === 'direct-llm-api') {
    return undefined;
  }

  let args: string[];
  if (strategy.mode === 'thread-resume') {
    args = [strategy.flag ?? 'resume', providerSessionId];
  } else {
    args = [strategy.flag ?? '--resume', providerSessionId];
  }

  const env: Record<string, string> = {
    ...(profile.env ?? {}),
    ...(envOverrides ?? {}),
  };

  const command = [executable, ...args].map(formatCliArg).join(' ');
  return {
    command,
    executable,
    args,
    workingDirectory,
    env,
  };
}

export class SessionOwnershipError extends Error {
  readonly dispatchId: string;
  readonly currentState?: SessionOwnershipState;

  constructor(message: string, dispatchId: string, currentState?: SessionOwnershipState) {
    super(message);
    this.name = 'SessionOwnershipError';
    this.dispatchId = dispatchId;
    this.currentState = currentState;
  }
}

/**
 * Tracks logical dispatch ownership, parent-child session lineage, early providerSessionId
 * pinning, and mutual exclusion between host automation and native CLI user handoff.
 */
export class HarnessSessionRegistry {
  private readonly records = new Map<string, ManagedSessionRecord>();

  registerDispatch(input: RegisterDispatchInput): ManagedSessionRecord {
    if (this.records.has(input.dispatchId)) {
      throw new SessionOwnershipError(
        `Dispatch "${input.dispatchId}" is already registered`,
        input.dispatchId,
        this.records.get(input.dispatchId)?.ownershipState,
      );
    }
    const now = new Date().toISOString();
    const record: ManagedSessionRecord = {
      dispatchId: input.dispatchId,
      parentDispatchId: input.parentDispatchId,
      taskId: input.taskId,
      branchId: input.branchId,
      role: input.role,
      instanceId: input.instanceId,
      presetId: input.presetId,
      protocolDriver: input.protocolDriver,
      workingDirectory: input.workingDirectory,
      providerSessionId: input.providerSessionId,
      ownershipState: 'managed_running',
      createdAt: now,
      updatedAt: now,
    };

    if (input.providerSessionId && input.profile) {
      const nativeCmd = buildNativeResumeCommand(
        input.profile,
        input.providerSessionId,
        input.workingDirectory,
        input.envOverrides,
      );
      if (nativeCmd) {
        record.nativeResumeCommand = nativeCmd.command;
        if (Object.keys(nativeCmd.env).length > 0) {
          record.nativeResumeEnv = nativeCmd.env;
        }
      }
    }

    this.records.set(record.dispatchId, record);
    return { ...record };
  }

  /**
   * Bind the upstream providerSessionId as soon as the first session frame arrives,
   * immediately populating the native CLI resume command.
   */
  pinProviderSession(
    dispatchId: string,
    providerSessionId: string,
    profile?: RuntimeProfile,
    envOverrides?: Record<string, string>,
  ): ManagedSessionRecord {
    const existing = this.requireRecordRef(dispatchId);
    existing.providerSessionId = providerSessionId;
    existing.updatedAt = new Date().toISOString();

    if (profile) {
      const nativeCmd = buildNativeResumeCommand(
        profile,
        providerSessionId,
        existing.workingDirectory,
        envOverrides,
      );
      if (nativeCmd) {
        existing.nativeResumeCommand = nativeCmd.command;
        if (Object.keys(nativeCmd.env).length > 0) {
          existing.nativeResumeEnv = nativeCmd.env;
        }
      }
    }

    return { ...existing };
  }

  markRunning(dispatchId: string): ManagedSessionRecord {
    const existing = this.requireRecordRef(dispatchId);
    if (existing.ownershipState === 'handed_off_to_user' || existing.ownershipState === 'closed') {
      throw new SessionOwnershipError(
        `Cannot mark dispatch "${dispatchId}" as running while state is "${existing.ownershipState}"`,
        dispatchId,
        existing.ownershipState,
      );
    }
    existing.ownershipState = 'managed_running';
    existing.updatedAt = new Date().toISOString();
    return { ...existing };
  }

  markIdle(dispatchId: string): ManagedSessionRecord {
    const existing = this.requireRecordRef(dispatchId);
    if (existing.ownershipState === 'closed') {
      throw new SessionOwnershipError(
        `Cannot mark closed dispatch "${dispatchId}" as idle`,
        dispatchId,
        existing.ownershipState,
      );
    }
    if (existing.ownershipState === 'handed_off_to_user') {
      throw new SessionOwnershipError(
        `Cannot mark handed-off dispatch "${dispatchId}" as idle; call reclaimFromUser first`,
        dispatchId,
        existing.ownershipState,
      );
    }
    existing.ownershipState = 'managed_idle';
    existing.updatedAt = new Date().toISOString();
    return { ...existing };
  }

  markClosed(dispatchId: string): ManagedSessionRecord {
    const existing = this.requireRecordRef(dispatchId);
    existing.ownershipState = 'closed';
    existing.updatedAt = new Date().toISOString();
    return { ...existing };
  }

  /**
   * Hand off a managed_idle session to the user's native CLI terminal.
   * Refuses while managed_running to avoid concurrent writes corrupting provider session files.
   */
  handoffToUser(dispatchId: string): ManagedSessionRecord {
    const existing = this.requireRecordRef(dispatchId);
    if (existing.ownershipState !== 'managed_idle') {
      throw new SessionOwnershipError(
        `Cannot hand off dispatch "${dispatchId}" to user from state "${existing.ownershipState}" (must be "managed_idle")`,
        dispatchId,
        existing.ownershipState,
      );
    }
    existing.ownershipState = 'handed_off_to_user';
    existing.updatedAt = new Date().toISOString();
    return { ...existing };
  }

  /**
   * Reclaim session ownership back to the host after the user exits their native CLI session.
   */
  reclaimFromUser(dispatchId: string): ManagedSessionRecord {
    const existing = this.requireRecordRef(dispatchId);
    if (existing.ownershipState !== 'handed_off_to_user') {
      throw new SessionOwnershipError(
        `Cannot reclaim dispatch "${dispatchId}" from state "${existing.ownershipState}" (must be "handed_off_to_user")`,
        dispatchId,
        existing.ownershipState,
      );
    }
    existing.ownershipState = 'managed_idle';
    existing.updatedAt = new Date().toISOString();
    return { ...existing };
  }

  /**
   * Guard executed before dispatching/resuming on a managed session:
   * blocks execution when handed off to the user or closed.
   */
  assertCanExecute(dispatchId: string): ManagedSessionRecord {
    const existing = this.requireRecordRef(dispatchId);
    if (existing.ownershipState === 'handed_off_to_user') {
      throw new SessionOwnershipError(
        `Dispatch "${dispatchId}" is currently handed off to the user and cannot be executed by the host`,
        dispatchId,
        existing.ownershipState,
      );
    }
    if (existing.ownershipState === 'closed') {
      throw new SessionOwnershipError(
        `Dispatch "${dispatchId}" is closed and cannot be executed`,
        dispatchId,
        existing.ownershipState,
      );
    }
    return { ...existing };
  }

  get(dispatchId: string): ManagedSessionRecord | undefined {
    const rec = this.records.get(dispatchId);
    return rec ? { ...rec } : undefined;
  }

  require(dispatchId: string): ManagedSessionRecord {
    return { ...this.requireRecordRef(dispatchId) };
  }

  getChildren(parentDispatchId: string): ManagedSessionRecord[] {
    const children: ManagedSessionRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.parentDispatchId === parentDispatchId) {
        children.push({ ...rec });
      }
    }
    return children;
  }

  /**
   * Return the ancestor-to-self lineage chain [root, ..., dispatchId].
   */
  getLineage(dispatchId: string): ManagedSessionRecord[] {
    const chain: ManagedSessionRecord[] = [];
    const visited = new Set<string>();
    let current: ManagedSessionRecord | undefined = this.records.get(dispatchId);

    while (current) {
      if (visited.has(current.dispatchId)) {
        break;
      }
      visited.add(current.dispatchId);
      chain.unshift({ ...current });
      current = current.parentDispatchId
        ? this.records.get(current.parentDispatchId)
        : undefined;
    }
    return chain;
  }

  listByTask(taskId: string): ManagedSessionRecord[] {
    const matches: ManagedSessionRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.taskId === taskId) {
        matches.push({ ...rec });
      }
    }
    return matches;
  }

  list(): ManagedSessionRecord[] {
    return Array.from(this.records.values(), (rec) => ({ ...rec }));
  }

  /**
   * Restore a persisted ManagedSessionRecord from disk into the in-memory registry.
   */
  restore(record: ManagedSessionRecord): ManagedSessionRecord {
    const existing = this.records.get(record.dispatchId);
    if (existing) {
      return { ...existing };
    }
    const copy: ManagedSessionRecord = {
      ...record,
      ...(record.nativeResumeEnv ? { nativeResumeEnv: { ...record.nativeResumeEnv } } : {}),
    };
    this.records.set(copy.dispatchId, copy);
    return { ...copy };
  }

  private requireRecordRef(dispatchId: string): ManagedSessionRecord {
    const rec = this.records.get(dispatchId);
    if (!rec) {
      throw new SessionOwnershipError(
        `Unknown dispatch "${dispatchId}" in HarnessSessionRegistry`,
        dispatchId,
      );
    }
    return rec;
  }
}
