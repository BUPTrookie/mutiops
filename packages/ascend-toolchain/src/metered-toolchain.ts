import type { BudgetSnapshot, FrozenSpecContract } from '@multiops/contracts';
import type { BudgetTracker } from './budget.js';
import {
  ScopedMcpToolDispatcher,
  type McpRagPort,
  type McpRagQueryHandler,
} from './mcp-relay.js';
import type { NpuDeviceLeaseManager } from './npu-lease.js';
import type {
  AscendToolchainPort,
  BuildRequest,
  BuildResult,
  CleanBuildVerifyRequest,
  CleanBuildVerifyResult,
  InitProjectRequest,
  InitProjectResult,
  ProfileRequest,
  ProfileResult,
  VerifyRequest,
  VerifyResult,
} from './ports.js';

export interface MeteredToolchainServiceConfig {
  port: AscendToolchainPort;
  leaseManager: NpuDeviceLeaseManager;
  budget: BudgetTracker;
  ragQuery?: McpRagQueryHandler;
  ragPort?: McpRagPort;
  defaultPPeakOpsPerSec?: number;
  defaultBPeakBytesPerSec?: number;
}

export interface IssueBranchMcpRelayOptions {
  taskId: string;
  branchId: string;
  worktreePath: string;
  contract: FrozenSpecContract;
  maxEvalQuota: number;
  allowRag: boolean;
  ragPort?: McpRagPort;
  frozenDirPath?: string;
  baselineLatencyUs?: number;
  firstCandidateLatencyUs?: number;
  pPeakOpsPerSec?: number;
  bPeakBytesPerSec?: number;
}

function combineSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 0) {
    return undefined;
  }
  if (present.length === 1) {
    return present[0];
  }
  return AbortSignal.any(present);
}

/**
 * Host-enforced facade composing AscendToolchainPort, NpuDeviceLeaseManager, and BudgetTracker.
 * Automatically acquires exclusive NPU leases for device operations, meters evaluation budget B,
 * and issues scoped per-branch MCP tool dispatchers for Stage 2 hybrid execution.
 */
export class MeteredToolchainService {
  readonly port: AscendToolchainPort;
  readonly leaseManager: NpuDeviceLeaseManager;
  readonly budget: BudgetTracker;

  private readonly ragQuery?: McpRagQueryHandler;
  private readonly ragPort?: McpRagPort;
  private readonly defaultPPeakOpsPerSec?: number;
  private readonly defaultBPeakBytesPerSec?: number;
  private readonly issuedRelays = new Set<ScopedMcpToolDispatcher>();

  constructor(config: MeteredToolchainServiceConfig) {
    this.port = config.port;
    this.leaseManager = config.leaseManager;
    this.budget = config.budget;
    this.ragQuery = config.ragQuery;
    this.ragPort = config.ragPort;
    this.defaultPPeakOpsPerSec = config.defaultPPeakOpsPerSec;
    this.defaultBPeakBytesPerSec = config.defaultBPeakBytesPerSec;
  }

  initOperatorProject(req: InitProjectRequest): Promise<InitProjectResult> {
    return this.port.initOperatorProject({
      ...req,
      signal: combineSignals(req.signal, this.budget.wallClockSignal),
    });
  }

  build(req: BuildRequest): Promise<BuildResult> {
    return this.port.build({
      ...req,
      signal: combineSignals(req.signal, this.budget.wallClockSignal),
    });
  }

  async verifyAccuracyAndMemory(
    req: VerifyRequest,
    ownerTag = `verify:${req.contract.taskId}`,
  ): Promise<VerifyResult> {
    this.budget.consumeEval(1, `verify:${ownerTag}`);
    const signal = combineSignals(req.signal, this.budget.wallClockSignal);

    return this.leaseManager.withLease(
      ownerTag,
      (lease) =>
        this.port.verifyAccuracyAndMemory({
          ...req,
          deviceEnv: { ...req.deviceEnv, ...lease.env },
          signal,
        }),
      signal,
    );
  }

  async benchmarkAndProfile(
    req: ProfileRequest,
    ownerTag = `profile:${req.contract.taskId}`,
  ): Promise<ProfileResult> {
    this.budget.consumeEval(1, `profile:${ownerTag}`);
    const signal = combineSignals(req.signal, this.budget.wallClockSignal);

    return this.leaseManager.withLease(
      ownerTag,
      (lease) =>
        this.port.benchmarkAndProfile({
          ...req,
          pPeakOpsPerSec: req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec,
          bPeakBytesPerSec: req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec,
          deviceEnv: { ...req.deviceEnv, ...lease.env },
          signal,
        }),
      signal,
    );
  }

  async runCleanBuildVerification(
    req: CleanBuildVerifyRequest,
    ownerTag = `clean-build:${req.contract.taskId}`,
  ): Promise<CleanBuildVerifyResult> {
    this.budget.consumeEval(1, `clean-build:${ownerTag}`);
    const signal = combineSignals(req.signal, this.budget.wallClockSignal);

    return this.leaseManager.withLease(
      ownerTag,
      (lease) =>
        this.port.runCleanBuildVerification({
          ...req,
          pPeakOpsPerSec: req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec,
          bPeakBytesPerSec: req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec,
          deviceEnv: { ...req.deviceEnv, ...lease.env },
          signal,
        }),
      signal,
    );
  }

  /**
   * Issue a scoped MCP tool relay for a Stage 2 branch dispatch and register its branch ID
   * against the global `maxBranchesK` ceiling.
   */
  issueBranchMcpRelay(options: IssueBranchMcpRelayOptions): ScopedMcpToolDispatcher {
    this.budget.registerBranch(options.branchId);

    const dispatcher = new ScopedMcpToolDispatcher({
      taskId: options.taskId,
      branchId: options.branchId,
      worktreePath: options.worktreePath,
      contract: options.contract,
      maxEvalQuota: options.maxEvalQuota,
      allowRag: options.allowRag,
      port: this.port,
      leaseManager: this.leaseManager,
      budget: this.budget,
      ragQuery: this.ragQuery,
      ragPort: options.ragPort ?? this.ragPort,
      frozenDirPath: options.frozenDirPath,
      baselineLatencyUs: options.baselineLatencyUs,
      firstCandidateLatencyUs: options.firstCandidateLatencyUs,
      pPeakOpsPerSec: options.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec,
      bPeakBytesPerSec: options.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec,
    });

    this.issuedRelays.add(dispatcher);
    return dispatcher;
  }

  revokeAllRelays(reason = 'Host revoked all active branch MCP relays'): void {
    for (const relay of this.issuedRelays) {
      relay.revoke(reason);
    }
  }

  getBudgetSnapshot(): BudgetSnapshot {
    return this.budget.getSnapshot();
  }
}
