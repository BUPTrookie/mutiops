import crypto from 'node:crypto';
import type {
  MeshMessage,
  MeshRouterConfig,
  MeshWakeupOutcome,
  ProjectMember,
  StandardAgentEvent,
} from '@multiops/contracts';
import type { MeshStore } from '@multiops/workspace-manager';
import type {
  AgentHarnessInstance,
  AgentSessionHandle,
  AgentTaskEnvelope,
  ScopedMcpEndpoint,
} from '@multiops/stage2-spi';

export interface ReactiveAgentRouterOptions {
  store: MeshStore;
  resolveHarness: (
    member: ProjectMember,
  ) => AgentHarnessInstance | undefined | Promise<AgentHarnessInstance | undefined>;
  getMemberEndpoint?: (agentId: string) => ScopedMcpEndpoint | undefined;
  getMemberEnv?: (agentId: string) => Record<string, string>;
  idFactory?: (prefix: string) => string;
  onAgentStreamEvent?: (
    agentId: string,
    dispatchId: string,
    event: StandardAgentEvent,
  ) => void;
  /** Extra static brief section (e.g. team template guidance). */
  briefSection?: string;
  /** Dynamic brief builder (preferred over briefSection when provided). */
  briefBuilder?: (member: ProjectMember) => string;
}

interface RunningWakeup {
  agentId: string;
  messageIds: string[];
  abortController: AbortController;
  abortReason?: string;
  handle?: AgentSessionHandle;
  done: Promise<void>;
  humanOrigin: boolean;
  humanChannel?: 'board' | 'direct';
  replied: boolean;
}

interface PendingEntry {
  priority: boolean;
}

export function buildMeshStaticBrief(
  member: ProjectMember,
  projectId: string,
  extraSection?: string,
): string {
  const perms = member.permissions;
  const lines = [
    `# MultiOps Agent Mesh 成员简报`,
    ``,
    `- 项目：${projectId}`,
    `- Task ID: ${projectId}`,
    `- 你的身份：@${member.agentId}（${member.displayName}）`,
    `- 职责：${member.roleSummary || '项目成员'}`,
    `- 权限：canSpawn=${perms.canSpawn} / canFreezeSpec=${perms.canFreezeSpec} / canDeliver=${perms.canDeliver}`,
    ``,
    `## 协作方式`,
    `- 你是项目中的平等成员：与同伴通过公共留言板、定向消息、状态栏与任务简报协作。`,
    `- 原生 MCP 工具：team_roster / team_post / team_send / team_read / team_status / team_ask_human / team_spawn / team_stop。`,
    `- 若 MCP 工具不可用，可在 shell 使用 \`multiops team <roster|post|send|read|status|spawn|stop|ask-human> --json\`（环境变量 MULTIOPS_DAEMON_URL / MULTIOPS_PROJECT_ID / MULTIOPS_AGENT_ID / MULTIOPS_AGENT_TOKEN 已注入）。`,
    `- 公共板发言用 team_post（正文中 @agentId / @all / @user 自动唤醒对应成员）；定向沟通用 team_send。`,
    `- 进展变化用 team_status 更新一句话状态；需要人类决策时用 team_ask_human。`,
    `- 处理完本轮未读消息后直接输出简洁结论；如无需继续协作，不要空转等待。`,
  ];
  if (extraSection && extraSection.trim().length > 0) {
    lines.push('', extraSection.trim());
  }
  return lines.join('\n');
}

export function buildMeshPerTurnPrompt(
  roster: readonly ProjectMember[],
  messages: readonly MeshMessage[],
): string {
  const lines: string[] = [];
  lines.push('## 最新成员花名册');
  for (const member of roster) {
    const branch = member.branchId ? ` branch=${member.branchId}` : '';
    const model = member.model ? ` model=${member.model}` : '';
    const status = member.statusLine ? ` | ${member.statusLine}` : '';
    lines.push(
      `- @${member.agentId}（${member.displayName}，${member.roleSummary}）[${member.state}] unread=${member.unreadCount}${branch}${model}${status}`,
    );
  }
  lines.push('');
  lines.push(`## 本轮未读消息（${messages.length} 条）`);
  if (messages.length === 0) {
    lines.push('（无）');
  }
  for (const message of messages) {
    const subject = message.subject ? ` 主题：${message.subject}` : '';
    lines.push(
      `### [seq ${message.seq}] @${message.fromAgentId} → ${message.toAgentIds.map((id) => `@${id}`).join(' ')}（${message.channel}，hop=${message.hopCount}）${subject}`,
    );
    lines.push(message.body);
    if (message.refs.length > 0) {
      lines.push(
        `refs: ${message.refs.map((ref) => `${ref.kind}:${ref.id}${ref.label ? `(${ref.label})` : ''}`).join(', ')}`,
      );
    }
    lines.push('');
  }
  lines.push('请处理以上消息，并使用 team_* 工具向相关成员回复或同步进展（必要时 @user 汇报）。');
  return lines.join('\n');
}

/**
 * Reactive wakeup router for the Agent Mesh.
 *
 * - Human messages (`fromAgentId === 'user'`) reset hopCount to 0 and are scheduled first.
 * - Non-user messages at or above `maxAutoHops` trip the hop fuse: no wakeups, a `@user`
 *   system alert is posted to the board and `router.hop_limit_reached` is emitted.
 * - At most `maxConcurrentAgents` members run concurrently.
 * - Each member runs strictly serially; wakeups arriving while it is `working` are queued and
 *   merged into the next round processing all unread messages.
 * - Deliveries are acked only after a wakeup turn completes successfully.
 */
export class ReactiveAgentRouter {
  private readonly store: MeshStore;
  private readonly resolveHarness: ReactiveAgentRouterOptions['resolveHarness'];
  private readonly getMemberEndpoint?: (agentId: string) => ScopedMcpEndpoint | undefined;
  private readonly getMemberEnv?: (agentId: string) => Record<string, string>;
  private readonly idFactory: (prefix: string) => string;
  private readonly onAgentStreamEvent?: ReactiveAgentRouterOptions['onAgentStreamEvent'];
  private readonly briefSection?: string;
  private readonly briefBuilder?: (member: ProjectMember) => string;

  private readonly running = new Map<string, RunningWakeup>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly order: string[] = [];
  private readonly hopContext = new Map<string, number>();
  private readonly fuseMessageIds = new Set<string>();
  private readonly pendingProgressResetAgents = new Set<string>();
  private globalProgressReset = false;
  private readonly idleWaiters: Array<() => void> = [];
  private disposed = false;

  constructor(options: ReactiveAgentRouterOptions) {
    this.store = options.store;
    this.resolveHarness = options.resolveHarness;
    this.getMemberEndpoint = options.getMemberEndpoint;
    this.getMemberEnv = options.getMemberEnv;
    this.idFactory = options.idFactory ?? ((prefix) => `${prefix}-${crypto.randomUUID()}`);
    this.onAgentStreamEvent = options.onAgentStreamEvent;
    this.briefSection = options.briefSection;
    this.briefBuilder = options.briefBuilder;
  }

  /**
   * Record substantive progress (verified candidate, profile gain, spec freeze, sealing, ...).
   * The next hop for the agent (or globally when agentId is omitted) restarts from 1 and the
   * one-shot reset also bypasses the hop fuse; idle chatter without progress still fuses.
   */
  noteProgress(reason: string, agentId?: string): void {
    if (this.disposed) return;
    const normalizedReason = reason.trim().length > 0 ? reason.trim() : 'progress';
    if (agentId) {
      this.pendingProgressResetAgents.add(agentId);
      if (this.hopContext.has(agentId)) {
        this.hopContext.set(agentId, 1);
      }
    } else {
      this.globalProgressReset = true;
      for (const id of this.running.keys()) {
        if (this.hopContext.has(id)) this.hopContext.set(id, 1);
      }
    }
    try {
      this.store.appendEvent({
        kind: 'router.progress_reset',
        reason: normalizedReason,
        ...(agentId ? { agentId } : {}),
      });
    } catch {
      // Progress accounting is best-effort; never fail the calling tool.
    }
  }

  /** Mark the currently running turn as having produced an explicit team reply. */
  noteAgentReply(agentId: string): void {
    const run = this.running.get(agentId);
    if (run) run.replied = true;
  }

  /** Outbound hop count used by the member's currently running wakeup turn. */
  getOutboundHop(agentId: string): number | undefined {
    return this.hopContext.get(agentId);
  }

  /** Handle a newly posted mesh message (called by `ProjectAgentMesh.postMessage`). */
  onMessagePosted(message: MeshMessage): void {
    if (this.disposed) return;
    if (message.fromAgentId === 'system') {
      // System notices (e.g. hop-fuse alerts addressed to @user) never wake agents.
      this.maybeResolveIdle();
      return;
    }
    const targets = message.toAgentIds.filter(
      (id) => id !== 'user' && id !== 'system' && id !== message.fromAgentId,
    );
    if (targets.length === 0) {
      this.maybeResolveIdle();
      return;
    }
    let config: MeshRouterConfig;
    try {
      config = this.store.getRouterState();
    } catch {
      return;
    }
    const isAgentOrigin = message.fromAgentId !== 'user' && message.fromAgentId !== 'system';
    const progressBypass =
      this.globalProgressReset || this.pendingProgressResetAgents.has(message.fromAgentId);
    if (isAgentOrigin && message.hopCount >= config.maxAutoHops && !progressBypass) {
      this.triggerHopLimit(message.messageId, message.fromAgentId, targets, message.hopCount);
      this.maybeResolveIdle();
      return;
    }
    if (config.paused) {
      this.maybeResolveIdle();
      return;
    }
    for (const agentId of targets) {
      const member = this.store.getMember(agentId);
      if (!member) continue;
      if (member.state === 'stopped' || member.state === 'paused') continue;
      this.enqueue(agentId, 'message', message.fromAgentId === 'user');
    }
    this.maybeResolveIdle();
  }

  private triggerHopLimit(
    messageId: string,
    fromAgentId: string,
    toAgentIds: string[],
    hopCount: number,
  ): void {
    if (this.fuseMessageIds.has(messageId)) return;
    this.fuseMessageIds.add(messageId);
    this.store.appendEvent({
      kind: 'router.hop_limit_reached',
      fromAgentId,
      toAgentIds,
      hopCount,
    });
    this.store.postMessage({
      fromAgentId: 'system',
      channel: 'board',
      subject: '自动唤醒跳数熔断',
      body: `@user 检测到 Agent 自动唤醒达到上限（${hopCount} 跳，来自 ${fromAgentId} → ${toAgentIds.join(', ')}）。已停止自动唤醒，请人工介入后继续。`,
      requiresHumanReply: true,
    });
  }

  private enqueue(agentId: string, reason: 'message' | 'resume', priority: boolean): void {
    if (this.disposed) return;
    const existing = this.pending.get(agentId);
    if (existing) {
      if (priority && !existing.priority) {
        existing.priority = true;
        const idx = this.order.indexOf(agentId);
        if (idx > 0) {
          this.order.splice(idx, 1);
          this.order.unshift(agentId);
        }
      }
      return;
    }
    this.pending.set(agentId, { priority });
    if (priority) this.order.unshift(agentId);
    else this.order.push(agentId);
    let messageIds: string[] = [];
    try {
      messageIds = this.store.listUnreadForMember(agentId).map((message) => message.messageId);
      this.store.appendEvent({
        kind: 'router.wakeup_queued',
        agentId,
        reason,
        messageIds,
      });
    } catch {
      // Ignore event emission failures; scheduling still proceeds.
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.disposed) return;
    let config: MeshRouterConfig;
    try {
      config = this.store.getRouterState();
    } catch {
      return;
    }
    if (config.paused) {
      this.maybeResolveIdle();
      return;
    }
    while (this.running.size < config.maxConcurrentAgents) {
      const idx = this.order.findIndex((id) => !this.running.has(id));
      if (idx < 0) break;
      const agentId = this.order.splice(idx, 1)[0];
      if (!agentId) continue;
      this.pending.delete(agentId);
      let member: ProjectMember | undefined;
      try {
        member = this.store.getMember(agentId);
      } catch {
        continue;
      }
      if (!member || member.state === 'paused' || member.state === 'stopped') continue;
      this.startWakeup(agentId);
    }
    this.maybeResolveIdle();
  }

  private startWakeup(agentId: string): void {
    let unread: MeshMessage[];
    let config: MeshRouterConfig;
    try {
      unread = this.store.listUnreadForMember(agentId);
      config = this.store.getRouterState();
    } catch {
      return;
    }
    if (unread.length === 0) return;

    const hasHumanMessage = unread.some((message) => message.fromAgentId === 'user');
    const agentMessages = unread.filter(
      (message) => message.fromAgentId !== 'user' && message.fromAgentId !== 'system',
    );
    const maxIncomingHop = agentMessages.reduce(
      (max, message) => Math.max(max, message.hopCount),
      0,
    );
    const member = this.store.getMember(agentId);
    if (!member || member.state === 'paused' || member.state === 'stopped') return;

    const agentProgressReset = this.pendingProgressResetAgents.delete(agentId);
    const progressReset = agentProgressReset || this.globalProgressReset;
    if (progressReset) this.globalProgressReset = false;

    if (
      !progressReset &&
      !hasHumanMessage &&
      agentMessages.length > 0 &&
      maxIncomingHop >= config.maxAutoHops
    ) {
      const trigger = [...agentMessages]
        .filter((message) => message.hopCount === maxIncomingHop)
        .sort((a, b) => b.seq - a.seq)[0];
      if (trigger) {
        this.triggerHopLimit(trigger.messageId, trigger.fromAgentId, [agentId], maxIncomingHop);
      }
      return;
    }

    const messageIds = unread.map((message) => message.messageId);
    const outboundHop = progressReset ? 1 : (hasHumanMessage ? 0 : maxIncomingHop) + 1;
    this.hopContext.set(agentId, outboundHop);
    this.store.markDeliveriesDelivered(agentId, messageIds);
    this.store.updateMemberState(agentId, 'working');
    const humanMessage =
      unread.find((message) => message.fromAgentId === 'user' && message.channel === 'direct') ??
      unread.find((message) => message.fromAgentId === 'user');
    const abortController = new AbortController();
    const run: RunningWakeup = {
      agentId,
      messageIds,
      abortController,
      done: Promise.resolve(),
      humanOrigin: humanMessage !== undefined,
      ...(humanMessage ? { humanChannel: humanMessage.channel === 'direct' ? 'direct' as const : 'board' as const } : {}),
      replied: false,
    };
    this.running.set(agentId, run);
    this.store.appendEvent({ kind: 'router.wakeup_started', agentId, messageIds });
    run.done = this.executeWakeup(run, member, unread);
  }

  private async executeWakeup(
    run: RunningWakeup,
    member: ProjectMember,
    unread: MeshMessage[],
  ): Promise<void> {
    const { agentId } = run;
    let outcome: MeshWakeupOutcome = 'completed';
    let providerSessionId: string | undefined;
    let errorMessage: string | undefined;

    try {
      const harness = await this.resolveHarness(member);
      if (!harness) {
        throw new Error(
          `No harness available for member "@${agentId}" (preset "${member.harnessPresetId}")`,
        );
      }
      if (run.abortController.signal.aborted) {
        outcome = 'aborted';
      } else {
        const endpoint = this.getMemberEndpoint?.(agentId);
        const env = this.getMemberEnv?.(agentId) ?? {};
        const roster = this.store.listMembers();
        const dispatchId = this.idFactory('mesh-turn');
        const envelope: AgentTaskEnvelope = {
          dispatchId,
          role: 'stage2_subagent',
          workingDirectory: member.worktreePath,
          readOnlyPaths: [],
          ...(member.permissions.deniedReadPaths && member.permissions.deniedReadPaths.length > 0
            ? { deniedReadPaths: [...member.permissions.deniedReadPaths] }
            : {}),
          ...(member.permissions.deniedGlobs && member.permissions.deniedGlobs.length > 0
            ? { deniedGlobs: [...member.permissions.deniedGlobs] }
            : {}),
          permissionMode: 'workspace_write',
          ...(member.model ? { modelOverride: member.model } : {}),
          ...(member.providerSessionId ? { resumeSessionId: member.providerSessionId } : {}),
          staticBriefMarkdown: buildMeshStaticBrief(
            member,
            this.store.projectId,
            this.briefBuilder ? this.briefBuilder(member) : this.briefSection,
          ),
          perTurnPrompt: buildMeshPerTurnPrompt(roster, unread),
          mcpEndpoints: endpoint ? [endpoint] : [],
          envOverrides: env,
          abortSignal: run.abortController.signal,
        };

        const handle = await harness.execute(envelope);
        run.handle = handle;
        if (run.abortController.signal.aborted) {
          await handle.abort(run.abortReason ?? 'aborted').catch(() => undefined);
        }
        const onStream = this.onAgentStreamEvent;
        let eventsDone: Promise<void> | undefined;
        if (onStream && handle.events) {
          eventsDone = (async () => {
            try {
              for await (const event of handle.events) {
                try {
                  onStream(agentId, dispatchId, event);
                } catch {
                  // Ignore subscriber failures; streaming is best-effort.
                }
              }
            } catch {
              // Ignore event stream failures; result remains authoritative.
            }
          })();
        }
        const result = await handle.result;
        if (eventsDone) {
          await Promise.race([
            eventsDone,
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 250);
              if (typeof (timer as { unref?: () => void }).unref === 'function') {
                (timer as { unref: () => void }).unref();
              }
            }),
          ]);
        }
        if (result.providerSessionId) providerSessionId = result.providerSessionId;
        if (run.abortController.signal.aborted) {
          outcome = 'aborted';
        } else if (result.status === 'completed') {
          outcome = 'completed';
        } else if (result.status === 'interrupted') {
          outcome = 'aborted';
        } else if (result.status === 'timeout') {
          outcome = 'timeout';
        } else {
          outcome = 'failed';
        }
        if (outcome !== 'completed' && !errorMessage) {
          errorMessage = result.errorMessage ?? result.errorCode ?? `harness ${result.status}`;
        }
        if (outcome === 'completed') {
          this.store.markDeliveriesAcked(agentId, run.messageIds);
          if (run.humanOrigin && !run.replied) {
            const rawOutput = (result as { outputText?: unknown }).outputText;
            const text = typeof rawOutput === 'string' ? rawOutput.trim() : '';
            if (text.length > 0) {
              const maxLength = 4000;
              const bounded =
                text.length > maxLength ? `${text.slice(0, maxLength)}
…（内容已截断）` : text;
              const channel = run.humanChannel ?? 'board';
              this.store.postMessage({
                fromAgentId: agentId,
                channel,
                ...(channel === 'direct' ? { to: ['user'] } : { subject: '成员回复' }),
                body: channel === 'direct' ? bounded : `@user ${bounded}`,
              });
            }
          }
        }
      }
    } catch (err) {
      if (run.abortController.signal.aborted) {
        outcome = 'aborted';
      } else {
        outcome = 'failed';
      }
      errorMessage = err instanceof Error ? err.message : String(err);
    } finally {
      this.running.delete(agentId);
      this.hopContext.delete(agentId);
      try {
        const current = this.store.getMember(agentId);
        if (current && current.state !== 'stopped' && current.state !== 'paused') {
          if (outcome === 'completed' || outcome === 'aborted') {
            this.store.updateMemberState(
              agentId,
              'waiting',
              providerSessionId ? { providerSessionId } : {},
            );
          } else {
            this.store.updateMemberState(
              agentId,
              'error',
              providerSessionId ? { providerSessionId } : {},
            );
          }
        }
        this.store.appendEvent({
          kind: 'router.wakeup_completed',
          agentId,
          outcome,
          ...(providerSessionId ? { providerSessionId } : {}),
          ...(errorMessage ? { error: errorMessage } : {}),
        });
      } catch {
        // Store may have been closed during shutdown.
      }
      try {
        this.schedule();
      } catch {
        this.maybeResolveIdle();
      }
    }
  }

  /** Abort a single member's active wakeup (used by `team_stop` / remove). */
  abortMember(agentId: string, reason: string): void {
    const run = this.running.get(agentId);
    if (!run) return;
    run.abortReason = reason;
    run.abortController.abort(reason);
    void run.handle?.abort(reason).catch(() => undefined);
  }

  /** Pause all automatic wakeups and immediately abort every active session. */
  async pauseAll(reason?: string): Promise<MeshRouterConfig> {
    const config = this.store.setRouterPaused(true, reason);
    this.pending.clear();
    this.order.length = 0;
    const runs = Array.from(this.running.values());
    for (const run of runs) {
      run.abortReason = run.abortReason ?? reason ?? 'paused';
      run.abortController.abort(run.abortReason);
      const handle = run.handle;
      if (handle) {
        void handle.abort(run.abortReason).catch(() => undefined);
      }
      try {
        const member = this.store.getMember(run.agentId);
        if (member && member.state === 'working') {
          this.store.updateMemberState(run.agentId, 'paused');
        }
      } catch {
        // Ignore state update failures during pause.
      }
    }
    if (runs.length > 0) {
      await Promise.race([
        Promise.allSettled(runs.map((run) => run.done)),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          if (typeof (timer as { unref?: () => void }).unref === 'function') {
            (timer as { unref: () => void }).unref();
          }
        }),
      ]);
    }
    this.maybeResolveIdle();
    return this.store.getRouterState();
  }

  /** Unpause and rescan every member with unread messages to continue processing. */
  async resumeAll(): Promise<MeshRouterConfig> {
    this.store.setRouterPaused(false);
    const members = this.store.listMembers();
    for (const member of members) {
      if (member.state === 'stopped') continue;
      if (
        member.state === 'paused' ||
        (member.state === 'working' && !this.running.has(member.agentId))
      ) {
        this.store.updateMemberState(member.agentId, 'waiting');
      }
    }
    for (const member of this.store.listMembers()) {
      if (member.state === 'stopped') continue;
      if (this.running.has(member.agentId)) continue;
      const unread = this.store.listUnreadForMember(member.agentId);
      if (unread.length > 0) {
        this.enqueue(member.agentId, 'resume', false);
      }
    }
    this.maybeResolveIdle();
    return this.store.getRouterState();
  }

  isIdle(): boolean {
    return this.running.size === 0 && this.order.length === 0 && this.pending.size === 0;
  }

  getRunningAgentIds(): string[] {
    return Array.from(this.running.keys());
  }

  waitForIdle(timeoutMs = 15_000): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const waiter = (): void => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        const idx = this.idleWaiters.indexOf(waiter);
        if (idx >= 0) this.idleWaiters.splice(idx, 1);
        reject(new Error(`Mesh router was not idle after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }
      this.idleWaiters.push(waiter);
    });
  }

  private maybeResolveIdle(): void {
    if (!this.isIdle()) return;
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const waiter of waiters) waiter();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pending.clear();
    this.order.length = 0;
    for (const run of Array.from(this.running.values())) {
      run.abortReason = 'disposed';
      run.abortController.abort('disposed');
      void run.handle?.abort('disposed').catch(() => undefined);
    }
    this.maybeResolveIdle();
  }
}
