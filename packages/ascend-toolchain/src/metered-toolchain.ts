import type {
  BudgetSnapshot,
  BinaryInspectionResult,
  FrozenSpecContract,
  PairedBenchmarkResult,
  SealedBuildResult,
  SealedRef,
} from '@multiops/contracts';
import { buildWaivedBinaryInspection } from './artifact-inspector.js';
import type { BudgetTracker } from './budget.js';
import {
  ScopedMcpToolDispatcher,
  type McpRagPort,
  type McpRagQueryHandler,
} from './mcp-relay.js';
import type { NpuDeviceLeaseManager } from './npu-lease.js';
import type {
  ArtifactIdentity,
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
  /** Optional durable ledger for `eval.execute` outbox accounting. */
  evalLedger?: EvalOperationLedger;
}

export type {
  EvalOperationKind,
  EvalOperationLedger,
  EvalOperationRecord,
} from './eval-operation.js';
import {
  newEvalOperationId,
  runChargedOperation,
  type EvalOperationKind,
  type EvalOperationLedger,
} from './eval-operation.js';

export interface VerifyWithFidelityOptions {
  smokeOnly?: boolean;
  maxRung?: 'rung1_smoke' | 'rung2_full_verify';
  enableMultiFidelity?: boolean;
  timeoutMs?: number;
  operationId?: string;
}

export interface VerifyWithFidelityResult {
  ok: boolean;
  smoke?: VerifyResult;
  full: VerifyResult;
  achievedRung: 'rung1_smoke' | 'rung2_full_verify';
  evalsConsumed: number;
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

function artifactIdentityOf(result: VerifyResult): ArtifactIdentity | undefined {
  const accuracy = result.verificationEvidence?.accuracy;
  if (accuracy === undefined) {
    return undefined;
  }
  return {
    ...(accuracy.artifactSha256 !== undefined ? { artifactSha256: accuracy.artifactSha256 } : {}),
    ...(accuracy.sourceSha256 !== undefined ? { sourceSha256: accuracy.sourceSha256 } : {}),
    ...(accuracy.manifestSha256 !== undefined ? { manifestSha256: accuracy.manifestSha256 } : {}),
    ...(accuracy.abiVersion !== undefined ? { abiVersion: accuracy.abiVersion } : {}),
    ...(result.verificationEvidence?.sanitizer?.artifactSha256 !== undefined
      ? { sanitizerArtifactSha256: result.verificationEvidence.sanitizer.artifactSha256 }
      : {}),
  };
}

function identityMismatch(
  expected: ArtifactIdentity,
  actual: ArtifactIdentity | undefined,
): boolean {
  if (actual === undefined) {
    return true;
  }
  return (
    (expected.artifactSha256 !== undefined &&
      expected.artifactSha256 !== actual.artifactSha256) ||
    (expected.sourceSha256 !== undefined && expected.sourceSha256 !== actual.sourceSha256) ||
    (expected.manifestSha256 !== undefined &&
      expected.manifestSha256 !== actual.manifestSha256) ||
    (expected.abiVersion !== undefined && expected.abiVersion !== actual.abiVersion) ||
    (expected.sanitizerArtifactSha256 !== undefined &&
      expected.sanitizerArtifactSha256 !== actual.sanitizerArtifactSha256)
  );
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
  private readonly evalLedger?: EvalOperationLedger;
  private readonly issuedRelays = new Set<ScopedMcpToolDispatcher>();

  constructor(config: MeteredToolchainServiceConfig) {
    this.port = config.port;
    this.leaseManager = config.leaseManager;
    this.budget = config.budget;
    this.ragQuery = config.ragQuery;
    this.ragPort = config.ragPort;
    this.defaultPPeakOpsPerSec = config.defaultPPeakOpsPerSec;
    this.defaultBPeakBytesPerSec = config.defaultBPeakBytesPerSec;
    this.evalLedger = config.evalLedger;
  }

  private nextOperationId(kind: EvalOperationKind, ownerTag: string, explicit?: string): string {
    if (explicit !== undefined && explicit.length > 0) {
      return explicit;
    }
    return newEvalOperationId(kind, ownerTag);
  }

  private withChargedOperation<T>(
    operationId: string,
    kind: EvalOperationKind,
    ownerTag: string,
    signal: AbortSignal | undefined,
    fn: (lease: { env: Readonly<Record<string, string>> }) => Promise<T>,
  ): Promise<T> {
    return runChargedOperation({
      operationId,
      kind,
      ownerTag,
      budget: this.budget,
      leaseManager: this.leaseManager,
      ...(this.evalLedger !== undefined ? { evalLedger: this.evalLedger } : {}),
      ...(signal !== undefined ? { signal } : {}),
      fn,
    });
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

  async buildSealedRelease(
    req: BuildRequest,
    opts?: { stripDebug?: boolean },
  ): Promise<SealedBuildResult> {
    if (!this.port.buildSealedRelease) {
      return {
        ok: false,
        buildLog: '',
        reason: 'Sealed-release build is not supported by the configured toolchain',
      };
    }
    return this.port.buildSealedRelease(
      { ...req, signal: combineSignals(req.signal, this.budget.wallClockSignal) },
      opts,
    );
  }

  async inspectArtifact(
    soPath: string,
    opts?: { allowDisasm?: boolean },
  ): Promise<BinaryInspectionResult> {
    if (!this.port.inspectArtifact) {
      return buildWaivedBinaryInspection(
        'Artifact inspection is not supported by the configured toolchain',
      );
    }
    return this.port.inspectArtifact(soPath, opts);
  }

  async benchmarkAgainstSealed(
    req: ProfileRequest,
    sealed: SealedRef,
    opts?: { refInJob?: boolean; order?: Array<'ref' | 'candidate'> },
    ownerTag = `profile:${req.contract.taskId}`,
  ): Promise<ProfileResult & { paired: PairedBenchmarkResult }> {
    const signal = combineSignals(req.signal, this.budget.wallClockSignal);
    const operationId = this.nextOperationId('profile', ownerTag, req.operationId);
    return this.withChargedOperation(operationId, 'profile', ownerTag, signal, async (lease) => {
      const enriched = {
        ...req,
        pPeakOpsPerSec: req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec,
        bPeakBytesPerSec: req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec,
        deviceEnv: { ...req.deviceEnv, ...lease.env },
        signal,
      };
      if (this.port.benchmarkAgainstSealed) {
        return this.port.benchmarkAgainstSealed(enriched, sealed, opts);
      }
      const profile = await this.port.benchmarkAndProfile(enriched);
      const sorted = [...profile.samplesUs].sort((a, b) => a - b);
      const candidateLatencyUs =
        profile.primaryShapeLatencyUs ?? sorted[Math.floor(sorted.length / 2)] ?? 1;
      const refLatencyUs = sealed.referenceLatencyUs ?? candidateLatencyUs;
      const order = opts?.order ?? ['ref', 'candidate', 'candidate', 'ref'];
      return {
        ...profile,
        paired: {
          refLatencyUs,
          candidateLatencyUs,
          ratio: refLatencyUs / candidateLatencyUs,
          spreadPct: 0,
          order,
          refSamplesUs: order.filter((entry) => entry === 'ref').map(() => refLatencyUs),
          candidateSamplesUs: order
            .filter((entry) => entry === 'candidate')
            .map(() => candidateLatencyUs),
          confirmed: false,
        },
      };
    });
  }

  async verifyAccuracyAndMemory(
    req: VerifyRequest,
    ownerTag = `verify:${req.contract.taskId}`,
  ): Promise<VerifyResult> {
    const signal = combineSignals(req.signal, this.budget.wallClockSignal);
    const operationId = this.nextOperationId('verify', ownerTag, req.operationId);
    return this.withChargedOperation(operationId, 'verify', ownerTag, signal, (lease) =>
      this.port.verifyAccuracyAndMemory({
        ...req,
        deviceEnv: { ...req.deviceEnv, ...lease.env },
        signal,
      }),
    );
  }

  /**
   * Multi-fidelity verification under one admission and one NPU lease: R1 smoke, then R2
   * full only when R1 passes. A non-multi-fidelity call performs a single full verify.
   */
  async verifyWithFidelity(
    req: VerifyRequest,
    options: VerifyWithFidelityOptions = {},
    ownerTag = `verify:${req.contract.taskId}`,
  ): Promise<VerifyWithFidelityResult> {
    const signal = combineSignals(req.signal, this.budget.wallClockSignal);
    const operationId = this.nextOperationId('verify', ownerTag, options.operationId ?? req.operationId);
    const multiFidelity = options.enableMultiFidelity !== false && options.smokeOnly !== true;
    return this.withChargedOperation(operationId, 'verify_fidelity', ownerTag, signal, async (lease) => {
      const smoke = multiFidelity
        ? await this.port.verifyAccuracyAndMemory({
            ...req,
            smokeOnly: true,
            skipSanitizer: true,
            maxRung: 'rung1_smoke',
            deviceEnv: { ...req.deviceEnv, ...lease.env },
            signal,
          })
        : undefined;
      if (
        smoke !== undefined &&
        (!smoke.ok || !smoke.accuracy.passed || !smoke.sanitizer.zeroError)
      ) {
        return {
          ok: false,
          smoke,
          full: smoke,
          achievedRung: 'rung1_smoke' as const,
          evalsConsumed: 1,
        };
      }
      let expectedIdentity: ArtifactIdentity | undefined;
      if (smoke !== undefined) {
        expectedIdentity = artifactIdentityOf(smoke);
        if (
          expectedIdentity === undefined ||
          expectedIdentity.sourceSha256 === undefined ||
          expectedIdentity.manifestSha256 === undefined
        ) {
          return {
            ok: false,
            smoke,
            full: smoke,
            achievedRung: 'rung1_smoke' as const,
            evalsConsumed: 1,
          };
        }
      }
      const full = await this.port.verifyAccuracyAndMemory({
        ...req,
        smokeOnly: false,
        maxRung: 'rung2_full_verify',
        ...(expectedIdentity !== undefined
          ? { expectedArtifactIdentity: expectedIdentity }
          : {}),
        deviceEnv: { ...req.deviceEnv, ...lease.env },
        signal,
      });
      const identityOk =
        expectedIdentity === undefined ||
        !identityMismatch(expectedIdentity, artifactIdentityOf(full));
      return {
        ok: full.ok && full.accuracy.passed && full.sanitizer.zeroError && identityOk,
        ...(smoke !== undefined ? { smoke } : {}),
        full,
        achievedRung: 'rung2_full_verify' as const,
        evalsConsumed: 1,
      };
    });
  }

  async benchmarkAndProfile(
    req: ProfileRequest,
    ownerTag = `profile:${req.contract.taskId}`,
  ): Promise<ProfileResult> {
    const signal = combineSignals(req.signal, this.budget.wallClockSignal);
    const operationId = this.nextOperationId('profile', ownerTag, req.operationId);
    return this.withChargedOperation(operationId, 'profile', ownerTag, signal, (lease) =>
      this.port.benchmarkAndProfile({
        ...req,
        pPeakOpsPerSec: req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec,
        bPeakBytesPerSec: req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec,
        deviceEnv: { ...req.deviceEnv, ...lease.env },
        signal,
      }),
    );
  }

  async runCleanBuildVerification(
    req: CleanBuildVerifyRequest,
    ownerTag = `clean-build:${req.contract.taskId}`,
  ): Promise<CleanBuildVerifyResult> {
    const signal = combineSignals(req.signal, this.budget.wallClockSignal);
    const operationId = this.nextOperationId('clean_build', ownerTag, req.operationId);
    return this.withChargedOperation(operationId, 'clean_build', ownerTag, signal, (lease) =>
      this.port.runCleanBuildVerification({
        ...req,
        pPeakOpsPerSec: req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec,
        bPeakBytesPerSec: req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec,
        deviceEnv: { ...req.deviceEnv, ...lease.env },
        signal,
      }),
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
      ...(this.evalLedger !== undefined ? { evalLedger: this.evalLedger } : {}),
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
