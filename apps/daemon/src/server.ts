import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DefaultAgentHarnessRegistry,
  HarnessDriverRegistry,
  HarnessSessionRegistry,
  discoverHarnessesAndModels,
  discoverHarnessesAndModelsAsync,
  listBuiltinPresets,
  resolveHarnessExecutable,
  resolveRuntimeProfile,
  SessionOwnershipError,
  type ManagedSessionRecord,
} from '@multiops/agent-harness';
import {
  HttpMcpRelayServer,
  NpuDeviceLeaseManager,
  VERIFICATION_REPORT_FILENAME,
  VerificationReportSchema,
  buildCaseManifest,
  type AscendToolchainPort,
  type CorrectnessObservation,
  type CorrectnessObserver,
  type CorrectnessProfile,
  type VerificationReport,
} from '@multiops/ascend-toolchain';
import {
  BestCandidatePointerSchema,
  FrozenSpecContractSchema,
  TaskMetaSchema,
  type BestCandidatePointer,
  type AgentHarnessInstance,
  type AgentHarnessRegistry,
  type AgentRole,
  type DetectedHarnessInfo,
  type HardwareMechanismEntry,
  type MechanismProbeResult,
  type MeshCandidateRecord,
  type RoleHarnessBinding,
  type RuntimeProfile,
  type TaskCheckpoint,
  type TaskMeta,
} from '@multiops/contracts';
import type { OperatorLifecycleUpdate } from '@multiops/agent-mesh';
import {
  hasKernelLanguage,
  listKernelLanguages,
  validateKernelLanguageOptions,
} from '@multiops/kernel-language';
import {
  buildHardwareMechanismReviewPrompt,
  createEmbeddingProviderFromEnv,
  LocalHybridRagEngine,
  parseHardwareMechanismReviewOutput,
  type LlmMechanismReviewer,
  type MechanismProbeRunner,
} from '@multiops/rag-engine';
import {
  MeshStoreError,
  MeshUnavailableError,
  readJsonFile,
  TaskWorkspaceManager,
  type TaskWorkspaceLayout,
} from '@multiops/workspace-manager';
import { WebSocketServer, type WebSocket } from 'ws';
import { ZodError, type ZodType } from 'zod';
import {
  buildEnvironmentFingerprint,
  createToolchainPortFromConfig,
  DaemonConfigSchema,
  expandHomePath,
  getDefaultDaemonConfig,
  type DaemonConfig,
  type DaemonConfigInput,
} from './config.js';
import { DaemonMeshService } from './mesh-service.js';
import {
  wrapHarnessRegistryWithSessionTracking,
  wrapHarnessWithSessionTracking,
  type ActiveSessionStartInfo,
  type SessionNotificationAction,
  type SessionTrackingWrapperOptions,
} from './session-tracking-harness.js';
import {
  JSON_RPC_ERROR_CODES,
  JSON_RPC_VERSION,
  JsonRpcRequestSchema,
  NOTIFICATION_METHODS,
  RPC_METHOD_SCHEMAS,
  RPC_METHODS,
  type MeshSpecDetail,
  type RpcMethod,
  type TaskSummary,
} from './rpc-protocol.js';
import {
  SessionStore,
  standardEventToTranscriptPayload,
  summarizeEnvelopeUserMessage,
  type AppendTranscriptInput,
  type SessionTranscriptEntry,
} from './session-store.js';
import {
  listTaskDir,
  PathContainmentError,
  readTaskFile,
  ReadOnlyTaskPathError,
  searchTaskFiles,
  TaskFsGitError,
  TaskFsInvalidTargetError,
  writeTaskFile,
} from './task-fs.js';
import { createNativeFolderPicker, type FolderPicker } from './native-folder-picker.js';

export const DAEMON_VERSION = '0.1.0';

export interface MultiOpsDaemonServerOptions {
  config?: DaemonConfigInput | DaemonConfig;
  workspaceManager?: TaskWorkspaceManager;
  ragEngine?: LocalHybridRagEngine;
  toolchainPort?: AscendToolchainPort;
  leaseManager?: NpuDeviceLeaseManager;
  harnessRegistry?: AgentHarnessRegistry;
  sessionRegistry?: HarnessSessionRegistry;
  mcpRelayServer?: HttpMcpRelayServer;
  /** Directory containing a built renderer (`index.html`); defaults to `apps/desktop/dist/renderer`. */
  rendererDir?: string;
  /** Native folder picker; injectable so tests never open a real desktop dialog. */
  folderPicker?: FolderPicker;
}

export interface DaemonListenAddress {
  host: string;
  port: number;
  httpUrl: string;
  wsUrl: string;
  mcpRelayUrl?: string;
}

class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

interface WsClientContext {
  ws: WebSocket;
  subscriptions: Map<string, () => void>;
  postSendHooks: Array<() => void>;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function meshAgentIdFromEnvelope(envelope: {
  envOverrides?: Record<string, string>;
}): string | undefined {
  const raw = envelope.envOverrides?.MULTIOPS_AGENT_ID;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

/** Projection reads that can fail transiently while a checkpoint is being renamed into place. */
const TASK_SUMMARY_TRANSIENT_READ_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  setCorsHeaders(res);
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

const STATIC_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
};

/** Built renderer directory for a daemon launched from either `src/` or `dist/`. */
export function resolveDefaultRendererDir(): string {
  return fileURLToPath(new URL('../../desktop/dist/renderer/', import.meta.url));
}

async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error('Request body exceeds maximum size');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    throw new SyntaxError('Empty JSON request body');
  }
  return JSON.parse(raw) as unknown;
}

async function listDirectoryRoots(): Promise<string[]> {
  if (process.platform !== 'win32') {
    return ['/'];
  }
  const drives: string[] = [];
  await Promise.all(
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async (letter) => {
      const root = `${letter}:\\`;
      try {
        const stat = await fs.stat(root);
        if (stat.isDirectory()) drives.push(root);
      } catch {
        // Drive does not exist or is not readable.
      }
    }),
  );
  return drives.sort();
}

function sanitizeTaskSlug(name: string): string {
  const cleaned = name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return cleaned.length > 0 ? cleaned.slice(0, 24) : 'op';
}

function canonicalizeJsonValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(canonicalizeJsonValue);
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      const child = (val as Record<string, unknown>)[key];
      if (child !== undefined) {
        out[key] = canonicalizeJsonValue(child);
      }
    }
    return out;
  }
  return val;
}

function computeProfileFingerprint(profile: RuntimeProfile): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalizeJsonValue(profile)))
    .digest('hex')
    .slice(0, 16);
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function numericArrayField(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))) return undefined;
  return value.map((entry) => entry as number);
}

async function loadFrozenCaseShapes(
  layout: TaskWorkspaceLayout,
): Promise<{ cases: Array<{ caseId: string; shape: number[] }>; fallbackShape: number[] }> {
  let fallbackShape: number[] = [1];
  try {
    const contractRaw = await fs.readFile(path.join(layout.frozenDir, 'spec_contract.json'), 'utf8');
    const contract = FrozenSpecContractSchema.parse(JSON.parse(contractRaw));
    const contractShape =
      contract.outputs[0]?.targetShapes?.[0] ?? contract.inputs[0]?.targetShapes?.[0];
    if (contractShape && contractShape.length > 0) fallbackShape = [...contractShape];
    const testCasesRaw = await fs.readFile(
      path.join(layout.frozenDir, contract.frozenFiles.testCasesRelPath),
      'utf8',
    );
    const manifest = buildCaseManifest(JSON.parse(testCasesRaw), contract);
    const cases = manifest.cases
      .map((entry) => ({
        caseId: entry.caseId,
        shape: [...(entry.outputs[0]?.shape ?? fallbackShape)],
      }))
      .filter((entry) => entry.shape.length > 0);
    return { cases, fallbackShape };
  } catch {
    return { cases: [], fallbackShape };
  }
}

function createEvidenceCorrectnessObserver(params: {
  candidate: MeshCandidateRecord;
  layout: TaskWorkspaceLayout;
}): CorrectnessObserver {
  const { candidate, layout } = params;
  const evidence = asPlainRecord(candidate.verificationEvidence) ?? {};
  const correctness = asPlainRecord(evidence.correctness) ?? {};
  const accuracy = asPlainRecord(evidence.accuracy) ?? {};
  const sanitizer = asPlainRecord(evidence.sanitizer) ?? {};
  const evidenceProfiles = asPlainRecord(correctness.profiles) ?? asPlainRecord(evidence.profiles) ?? {};
  let shapesPromise: ReturnType<typeof loadFrozenCaseShapes> | undefined;
  let repeatProbeCalls = 0;
  const profileOrder: readonly CorrectnessProfile[] = [
    'base',
    'repeat',
    'seed1',
    'seed2',
    'tiny_amp',
    'spikes',
    'zero_block',
    'const_rows',
  ];
  const profileCaseIndex: Record<CorrectnessProfile, number> = {
    base: 0,
    repeat: 0,
    seed1: 1,
    seed2: 2,
    tiny_amp: 1,
    spikes: 2,
    zero_block: 0,
    const_rows: 1,
  };

  return async (profile: CorrectnessProfile): Promise<CorrectnessObservation> => {
    const profileEvidence = asPlainRecord(evidenceProfiles[profile]) ?? {};
    const sources = [profileEvidence, correctness, accuracy, evidence];
    const pickNumber = (keys: readonly string[]): number | undefined => {
      for (const source of sources) {
        for (const key of keys) {
          const value = source[key];
          if (typeof value === 'number' && Number.isFinite(value)) return value;
        }
      }
      return undefined;
    };
    const pickBoolean = (keys: readonly string[]): boolean | undefined => {
      for (const source of sources) {
        for (const key of keys) {
          const value = source[key];
          if (typeof value === 'boolean') return value;
        }
      }
      return undefined;
    };
    const pickString = (keys: readonly string[]): string | undefined => {
      for (const source of sources) {
        for (const key of keys) {
          const value = source[key];
          if (typeof value === 'string' && value.length > 0) return value;
        }
      }
      return undefined;
    };

    const failureReasons: string[] = [];
    if (accuracy.status === 'failed' || accuracy.passed === false) {
      failureReasons.push('accuracy evidence reports failure');
    }
    if (sanitizer.status === 'failed' || sanitizer.passed === false) {
      failureReasons.push('sanitizer evidence reports failure');
    }
    if (correctness.verdict === 'Alarm' || evidence.verdict === 'Alarm') {
      failureReasons.push('evidence reports correctness Alarm');
    }
    if (pickBoolean(['forceAlarm', 'alarm', 'failed']) === true) {
      failureReasons.push('explicit alarm flag in verification evidence');
    }
    if (failureReasons.length > 0) {
      throw new Error(`candidate ${candidate.candidateId}: ${failureReasons.join('; ')}`);
    }

    const { cases, fallbackShape } = await (shapesPromise ??= loadFrozenCaseShapes(layout));
    const index = profileCaseIndex[profile] ?? 0;
    const selectedCase =
      cases.length > 0
        ? cases[Math.min(index, cases.length - 1)]
        : { caseId: `case-${index}`, shape: fallbackShape };
    const defaultShape = selectedCase?.shape ?? fallbackShape;
    const expectedShape =
      numericArrayField(profileEvidence.expectedShape) ??
      numericArrayField(correctness.expectedShape) ??
      numericArrayField(evidence.expectedShape) ??
      [...defaultShape];
    let shape =
      numericArrayField(profileEvidence.shape) ??
      numericArrayField(correctness.shape) ??
      numericArrayField(accuracy.shape) ??
      numericArrayField(evidence.shape) ??
      [...expectedShape];
    if (pickBoolean(['shapeMismatch', 'shapeMismatched']) === true) {
      shape = [...expectedShape, 1];
    }

    const casesList = Array.isArray(accuracy.cases) ? accuracy.cases : [];
    const caseNan = casesList.some((entry) => {
      const row = asPlainRecord(entry);
      if (!row) return false;
      return (
        row.hasNanOrInf === true ||
        (typeof row.nanCount === 'number' && row.nanCount > 0) ||
        (typeof row.infCount === 'number' && row.infCount > 0)
      );
    });
    let nanCount =
      pickNumber(['nanCount']) ??
      (caseNan ||
      pickBoolean(['hasNanOrInf', 'hasNan', 'nanDetected', 'injectNan']) === true
        ? 1
        : 0);
    if (!Number.isFinite(nanCount) || nanCount < 0) nanCount = 0;
    let infCount =
      pickNumber(['infCount']) ??
      (pickBoolean(['hasInf', 'infDetected', 'injectInf']) === true ? 1 : 0);
    if (!Number.isFinite(infCount) || infCount < 0) infCount = 0;

    const constantFlag =
      pickBoolean([
        'isConstantOutput',
        'constantOutput',
        'constantOutputDetected',
        'hardcodedOutput',
        'emptyKernel',
      ]) === true;
    const isConstantOutput = constantFlag ? true : undefined;

    const maxAbsError = pickNumber(['maxAbsError', 'worstMaxAbsError']);
    const maxRelError = pickNumber(['maxRelError', 'worstMaxRelError']);
    const nonDeterministic =
      pickBoolean(['nonDeterministic', 'non_deterministic', 'nondeterministic']) === true ||
      correctness.repeatDeterministic === false ||
      evidence.repeatDeterministic === false;

    const checksumsRecord =
      asPlainRecord(correctness.checksums) ??
      asPlainRecord(profileEvidence.checksums) ??
      asPlainRecord(evidence.checksums);
    const overrideChecksum =
      pickString(['checksum']) ??
      (typeof checksumsRecord?.[profile] === 'string'
        ? (checksumsRecord[profile] as string)
        : undefined);
    let checksum: string;
    if (overrideChecksum) {
      checksum = overrideChecksum;
    } else if (Array.isArray(checksumsRecord?.[profile]) && (checksumsRecord[profile] as unknown[]).length > 0) {
      const list = checksumsRecord[profile] as unknown[];
      const idx = profile === 'repeat' ? repeatProbeCalls : 0;
      checksum = String(list[idx % list.length]);
    } else {
      if (profile === 'repeat') repeatProbeCalls += 1;
      const seed = JSON.stringify({
        candidateId: candidate.candidateId,
        profile,
        caseId: selectedCase?.caseId ?? `case-${index}`,
        sourceSha256: accuracy.sourceSha256 ?? accuracy.artifactSha256 ?? null,
        nanCount,
        infCount,
        constantFlag,
        nonDeterministic: profile === 'repeat' && nonDeterministic ? repeatProbeCalls : 0,
      });
      checksum = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
    }

    return {
      profile,
      shape,
      expectedShape,
      checksum,
      nanCount,
      infCount,
      ...(isConstantOutput !== undefined ? { isConstantOutput } : {}),
      ...(maxAbsError !== undefined ? { maxAbsError } : {}),
      ...(maxRelError !== undefined ? { maxRelError } : {}),
    };
  };
}

function createDaemonHwReviewer(params: {
  resolveHarness: () => AgentHarnessInstance | undefined;
  layout: TaskWorkspaceLayout;
}): LlmMechanismReviewer {
  const { resolveHarness, layout } = params;
  return async (entry: HardwareMechanismEntry) => {
    const reviewedAt = new Date().toISOString();
    let harness: AgentHarnessInstance | undefined;
    try {
      harness = resolveHarness();
    } catch {
      harness = undefined;
    }
    if (!harness) {
      return {
        reviewer: 'llm',
        verdict: 'quarantined',
        operatorAgnostic: false,
        zeroSourceLeak: false,
        evidenceSufficient: false,
        reason: 'no independent reviewer harness is available',
        reviewedAt,
      };
    }
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort('mechanism review timeout'), 30_000);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    try {
      const handle = await harness.execute({
        dispatchId: `mechanism-review-${entry.id}-${Date.now()}`,
        role: 'stage3_verify',
        workingDirectory: layout.taskDir,
        readOnlyPaths: [layout.frozenDir],
        permissionMode: 'read_only',
        staticBriefMarkdown: 'You are an independent hardware mechanism reviewer. Return strict JSON only.',
        perTurnPrompt: buildHardwareMechanismReviewPrompt(entry),
        abortSignal: abortController.signal,
      });
      const result = await handle.result;
      return parseHardwareMechanismReviewOutput(result.outputText ?? '');
    } catch (err) {
      return {
        reviewer: 'llm',
        verdict: 'quarantined',
        operatorAgnostic: false,
        zeroSourceLeak: false,
        evidenceSufficient: false,
        reason: err instanceof Error ? err.message : String(err),
        reviewedAt: new Date().toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

function splitProbeCommand(
  command: string,
): { file: string; args: string[] } | undefined {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote !== undefined) return undefined;
  if (current.length > 0) tokens.push(current);
  const file = tokens[0];
  if (!file) return undefined;
  return { file, args: tokens.slice(1) };
}

function createDaemonHwProbeRunner(params: {
  meta: TaskMeta;
  layout: TaskWorkspaceLayout;
}): MechanismProbeRunner {
  const { meta, layout } = params;
  return async (entry: HardwareMechanismEntry): Promise<MechanismProbeResult | undefined> => {
    const command = typeof entry.probeCommand === 'string' ? entry.probeCommand.trim() : '';
    if (entry.probeResult && !command) {
      return entry.probeResult;
    }
    const device = meta.environment?.npuDeviceName ?? 'local';
    const cannVersion = entry.cannVersion || meta.environment?.cannVersion || 'unknown';
    if (!command) {
      return {
        probeId: `probe-${entry.id}-static`,
        passed: true,
        command: 'no-probe (static lint + independent LLM review)',
        device,
        cannVersion,
        metrics: {},
        logExcerpt:
          'No probeCommand supplied; lint passed and independent LLM review continues normally.',
        executedAt: new Date().toISOString(),
      };
    }
    if (/^mock(?:-probe)?(?:\s|$)/i.test(command)) {
      return {
        probeId: `probe-${entry.id}-mock`,
        passed: true,
        command,
        device,
        cannVersion,
        metrics: { improvementPct: 0 },
        logExcerpt: `Mock probe accepted: ${command}`,
        executedAt: new Date().toISOString(),
      };
    }
    const parsed =
      command.length > 1024 || /[;&|<>`$\u0000\r\n]/.test(command)
        ? undefined
        : splitProbeCommand(command);
    if (!parsed) {
      return {
        probeId: `probe-${entry.id}-rejected`,
        passed: false,
        command,
        device,
        cannVersion,
        metrics: { rejected: 1 },
        logExcerpt:
          'probeCommand rejected by controlled probe policy: shell chaining/redirection/substitution is forbidden.',
        executedAt: new Date().toISOString(),
      };
    }
    return await new Promise<MechanismProbeResult>((resolve) => {
      const startedMs = Date.now();
      execFile(
        parsed.file,
        parsed.args,
        {
          cwd: layout.taskDir,
          timeout: 10_000,
          maxBuffer: 256 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const durationMs = Math.max(1, Date.now() - startedMs);
          const rawOut = `${typeof stdout === 'string' ? stdout : ''}${typeof stderr === 'string' && stderr.length > 0 ? `\n[stderr]\n${stderr}` : ''}`.trim();
          const errorCode = (error as { code?: unknown } | null)?.code;
          const exitCode = error
            ? typeof errorCode === 'number'
              ? errorCode
              : 1
            : 0;
          const excerpt = rawOut.length > 2000 ? rawOut.slice(-2000) : rawOut;
          resolve({
            probeId: `probe-${entry.id}-${startedMs}`,
            passed: !error,
            command,
            device,
            cannVersion,
            metrics: { durationMs, exitCode },
            ...(excerpt.length > 0 ? { logExcerpt: excerpt } : {}),
            executedAt: new Date().toISOString(),
          });
        },
      );
    });
  };
}

function meshMemberRole(
  agentId: string,
  roleBindings: readonly RoleHarnessBinding[] = [],
): AgentRole {
  if (agentId === 'coordinator') return 'coordinator';
  if (agentId === 'leader' || agentId.startsWith('leader-')) return 'stage2_leader';
  if (agentId === 'spec' || agentId.startsWith('spec-')) return 'stage1_design';
  if (agentId.startsWith('verifier')) {
    return roleBindings.some((binding) => binding.role === 'stage3_verify')
      ? 'stage3_verify'
      : 'stage1_design';
  }
  return 'stage2_subagent';
}

/**
 * Mutable, collision-free harness registry delegating to a base registry and pooling
 * task-specific RoleHarnessBindings by `(instanceId, profileFingerprint)` and `(taskId, role)`.
 */
class DynamicTaskHarnessRegistry {
  private readonly pooledInstances = new Map<string, AgentHarnessInstance>();
  private readonly taskRoleInstances = new Map<
    string,
    { fingerprint: string; instance: AgentHarnessInstance }
  >();

  constructor(
    private readonly base: AgentHarnessRegistry,
    private readonly driverRegistry: HarnessDriverRegistry,
    private readonly customProfiles: readonly RuntimeProfile[],
    private readonly trackingOptions: SessionTrackingWrapperOptions,
    private readonly resolveProfile: (binding: RoleHarnessBinding) => RuntimeProfile,
  ) {}

  private getOrCreatePooledInstance(
    instanceId: string,
    profile: RuntimeProfile,
    fingerprint: string,
  ): AgentHarnessInstance {
    const baseMatch = this.base.get(instanceId);
    if (baseMatch?.profile && computeProfileFingerprint(baseMatch.profile) === fingerprint) {
      return baseMatch;
    }

    const poolKey = `${instanceId}::${fingerprint}`;
    const existing = this.pooledInstances.get(poolKey);
    if (existing) {
      return existing;
    }

    const raw = this.driverRegistry.createInstance(instanceId, profile);
    const wrapped = wrapHarnessWithSessionTracking(raw, this.trackingOptions);
    this.pooledInstances.set(poolKey, wrapped);
    return wrapped;
  }

  registerBindingsIfAbsent(bindings: readonly RoleHarnessBinding[]): void {
    for (const binding of bindings) {
      const profile = this.resolveProfile(binding);
      const fingerprint = computeProfileFingerprint(profile);
      this.getOrCreatePooledInstance(binding.instanceId, profile, fingerprint);
    }
  }

  /** Instantiate (or reuse) a harness for an arbitrary binding, e.g. dynamically spawned mesh members. */
  instantiateBinding(binding: RoleHarnessBinding): AgentHarnessInstance {
    const profile = this.resolveProfile(binding);
    const fingerprint = computeProfileFingerprint(profile);
    return this.getOrCreatePooledInstance(binding.instanceId, profile, fingerprint);
  }

  resolveForTaskRole(taskMeta: TaskMeta, role: string): AgentHarnessInstance {
    const binding = taskMeta.config.roleBindings.find((b) => b.role === role);
    if (!binding) {
      return this.base.resolveForRole(role);
    }

    const profile = this.resolveProfile(binding);
    const fingerprint = computeProfileFingerprint(profile);
    const taskRoleKey = `${taskMeta.taskId}::${role}`;
    const cached = this.taskRoleInstances.get(taskRoleKey);
    if (cached && cached.fingerprint === fingerprint && cached.instance.instanceId === binding.instanceId) {
      return cached.instance;
    }

    const instance = this.getOrCreatePooledInstance(binding.instanceId, profile, fingerprint);
    this.taskRoleInstances.set(taskRoleKey, { fingerprint, instance });
    return instance;
  }

  resolveForRole(role: string): AgentHarnessInstance {
    return this.base.resolveForRole(role);
  }

  get(instanceId: string): AgentHarnessInstance | undefined {
    const fromBase = this.base.get(instanceId);
    if (fromBase) {
      return fromBase;
    }
    const prefix = `${instanceId}::`;
    for (const [key, inst] of this.pooledInstances.entries()) {
      if (key.startsWith(prefix)) {
        return inst;
      }
    }
    return undefined;
  }

  require(instanceId: string): AgentHarnessInstance {
    const found = this.get(instanceId);
    if (!found) {
      throw new Error(`No AgentHarnessInstance registered with id "${instanceId}"`);
    }
    return found;
  }

  list(): readonly AgentHarnessInstance[] {
    const seen = new Set<AgentHarnessInstance>(this.base.list());
    for (const inst of this.pooledInstances.values()) {
      seen.add(inst);
    }
    return Array.from(seen);
  }
}
/**
 * Headless MultiOps Daemon Server exposing HTTP (`/health`, `/rpc`, `/team-api/:projectId`) and
 * WebSocket (`/ws`) JSON-RPC 2.0 APIs for pure Agent Mesh projects, cross-harness session
 * management, NPU device leasing, local hybrid RAG, and static Desktop hosting.
 */
export class MultiOpsDaemonServer {
  readonly config: DaemonConfig;
  readonly workspaceManager: TaskWorkspaceManager;
  readonly ragEngine: LocalHybridRagEngine;
  readonly toolchainPort: AscendToolchainPort;
  readonly leaseManager: NpuDeviceLeaseManager;
  readonly sessionRegistry: HarnessSessionRegistry;
  readonly sessionStore: SessionStore;
  readonly harnessRegistry: AgentHarnessRegistry;
  readonly mcpRelayServer: HttpMcpRelayServer;
  readonly meshService: DaemonMeshService;

  private readonly dynamicHarnessRegistry?: DynamicTaskHarnessRegistry;
  private readonly activeSessionHandles = new Map<string, ActiveSessionStartInfo>();
  private readonly sessionPersistQueues = new Map<string, Promise<void>>();
  private readonly checkpointSyncQueues = new Map<string, Promise<void>>();
  private readonly wsClients = new Set<WsClientContext>();
  private detectedHarnessesCache?: { at: number; result: DetectedHarnessInfo[] };
  private harnessWarmInFlight?: Promise<void>;
  private harnessDiscoveryStopped = false;
  private harnessDiscoveryGeneration = 0;

  private httpServer?: http.Server;
  private wss?: WebSocketServer;
  private address?: DaemonListenAddress;
  private readonly rendererDir: string;
  private readonly folderPicker: FolderPicker;
  private startedAtMs = Date.now();
  private initialized = false;
  private closing = false;

  constructor(options: MultiOpsDaemonServerOptions = {}) {
    this.config = options.config
      ? DaemonConfigSchema.parse(options.config)
      : getDefaultDaemonConfig();
    this.rendererDir = path.resolve(options.rendererDir ?? resolveDefaultRendererDir());
    this.folderPicker = options.folderPicker ?? createNativeFolderPicker();

    this.workspaceManager =
      options.workspaceManager ?? new TaskWorkspaceManager(this.config.homeDir);

    this.ragEngine =
      options.ragEngine ??
      new LocalHybridRagEngine({
        storeDir: path.join(this.config.homeDir, 'rag_store'),
        embeddingProvider: createEmbeddingProviderFromEnv(),
      });

    this.toolchainPort =
      options.toolchainPort ?? createToolchainPortFromConfig(this.config);

    this.leaseManager =
      options.leaseManager ??
      new NpuDeviceLeaseManager({ deviceIds: this.config.npuDeviceIds });

    this.sessionRegistry = options.sessionRegistry ?? new HarnessSessionRegistry();
    this.sessionStore = new SessionStore(this.config.homeDir);
    this.mcpRelayServer = options.mcpRelayServer ?? new HttpMcpRelayServer();

    const onSessionChange = (action: SessionNotificationAction, session: ManagedSessionRecord) => {
      this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
        action,
        session,
      });
      if (session.taskId) {
        this.schedulePersistTaskSessions(session.taskId);
      }
    };

    const onSessionStarted = async (info: ActiveSessionStartInfo) => {
      this.activeSessionHandles.set(info.dispatchId, info);
      const meshAgentId = meshAgentIdFromEnvelope(info.envelope);
      const isInteractive = info.envelope.staticBriefMarkdown.includes('Mode: interactive_followup');
      const content = isInteractive
        ? info.envelope.perTurnPrompt.trim()
        : summarizeEnvelopeUserMessage(info.envelope.perTurnPrompt);
      await this.appendAndBroadcastSessionEntry({
        dispatchId: info.dispatchId,
        taskId: info.taskId,
        role: meshAgentId ? `mesh:${meshAgentId}` : info.role,
        kind: 'user_message',
        content,
        meta: {
          instanceId: info.harness.instanceId,
          presetId: info.harness.presetId,
          protocolDriver: info.harness.protocolDriver,
          ...(meshAgentId ? { meshAgentId } : {}),
          ...(isInteractive ? { interactiveFollowup: true } : {}),
        },
      });
    };

    const onAgentEvent = async (info: {
      dispatchId: string;
      taskId?: string;
      role: string;
      event: Parameters<typeof standardEventToTranscriptPayload>[0];
    }) => {
      const mapped = standardEventToTranscriptPayload(info.event);
      const meshAgentId = this.meshAgentIdForDispatch(info.dispatchId);
      await this.appendAndBroadcastSessionEntry({
        dispatchId: info.dispatchId,
        taskId: info.taskId,
        role: meshAgentId ? `mesh:${meshAgentId}` : info.role,
        kind: mapped.kind,
        content: mapped.content,
        meta: { ...mapped.meta, ...(meshAgentId ? { meshAgentId } : {}) },
      });
    };

    const onSessionEnded = (dispatchId: string, handle: ActiveSessionStartInfo['handle']) => {
      const current = this.activeSessionHandles.get(dispatchId);
      if (current && current.handle === handle) {
        this.activeSessionHandles.delete(dispatchId);
      }
    };

    const trackingOptions: SessionTrackingWrapperOptions = {
      sessionRegistry: this.sessionRegistry,
      onSessionChange,
      onSessionStarted,
      onAgentEvent,
      onSessionEnded,
    };

    if (options.harnessRegistry) {
      this.harnessRegistry = wrapHarnessRegistryWithSessionTracking(
        options.harnessRegistry,
        trackingOptions,
      );
    } else {
      const driverRegistry = new HarnessDriverRegistry();
      const executionBindings = this.config.defaultRoleBindings.map((binding) =>
        this.bindExecutionExecutable(binding),
      );
      const baseRegistry = new DefaultAgentHarnessRegistry(executionBindings, {
        driverRegistry,
        customProfiles: this.config.customProfiles,
      });
      const wrappedBase = wrapHarnessRegistryWithSessionTracking(baseRegistry, trackingOptions);
      this.dynamicHarnessRegistry = new DynamicTaskHarnessRegistry(
        wrappedBase,
        driverRegistry,
        this.config.customProfiles,
        trackingOptions,
        (binding) => this.resolveExecutionProfile(binding),
      );
      this.harnessRegistry = this.dynamicHarnessRegistry;
    }

    this.meshService = new DaemonMeshService({
      workspaceManager: this.workspaceManager,
      harnessRegistry: this.harnessRegistry,
      mcpRelayServer: this.mcpRelayServer,
      getDaemonUrl: () => this.address?.httpUrl,
      cliPath: fileURLToPath(new URL('./cli.js', import.meta.url)),
      onEvent: (projectId, event) => {
        this.broadcastNotification(NOTIFICATION_METHODS.EVENT_MESH, { projectId, event });
      },
      operatorRuntimeFactory: ({ projectId, meta, layout, template, store }) => {
        const hwLlmReviewer = createDaemonHwReviewer({
          resolveHarness: () => this.resolveMeshReviewerHarness(meta),
          layout,
        });
        const hwProbeRunner = createDaemonHwProbeRunner({ meta, layout });
        const correctnessObserverForCandidate = (candidate: MeshCandidateRecord) =>
          createEvidenceCorrectnessObserver({ candidate, layout });
        const fallbackCorrectnessObserver: CorrectnessObserver = (profile) => {
          const candidates = store.listCandidates();
          const candidate = store.getBestCandidate() ?? candidates[candidates.length - 1];
          if (!candidate) {
            return Promise.resolve({
              profile,
              shape: [1],
              expectedShape: [1],
              checksum: `no-candidate:${profile}`,
              nanCount: 0,
              infCount: 0,
            });
          }
          return correctnessObserverForCandidate(candidate)(profile);
        };
        return {
          taskMeta: meta,
          layout,
          toolchain: this.toolchainPort,
          template,
          ragEngine: this.ragEngine,
          leaseManager: this.leaseManager,
          hwLlmReviewer,
          hwProbeRunner,
          correctnessObserver: fallbackCorrectnessObserver,
          correctnessObserverForCandidate,
          onLifecycleChange: (update) =>
            this.syncCheckpointFromMeshLifecycle(projectId, meta, update),
        };
      },
      resolveMemberHarness: ({ projectId, meta, member }) => {
        const dynamic = this.dynamicHarnessRegistry;
        if (!dynamic) return undefined;
        try {
          const role = meshMemberRole(member.agentId, meta.config.roleBindings);
          const binding = meta.config.roleBindings.find((item) => item.role === role);
          const matchesModel = (member.model ?? undefined) === (binding?.model ?? undefined);
          const matchesEffort =
            (member.reasoningEffort ?? undefined) === (binding?.reasoningEffort ?? undefined);
          const matchesPreset =
            !binding ||
            member.harnessPresetId === binding.presetId ||
            (!binding.presetId && Boolean(binding.customProfile));
          const isDefaultMember = [
            'coordinator',
            'spec',
            'leader',
            'executor',
            'coder-1',
          ].includes(member.agentId);
          if (binding && isDefaultMember && matchesModel && matchesEffort && matchesPreset) {
            return dynamic.resolveForTaskRole(meta, role);
          }
          const dynamicBinding = this.bindExecutionExecutable({
            role,
            instanceId: `mesh-${projectId}-${member.agentId}`,
            ...(member.harnessPresetId
              ? { presetId: member.harnessPresetId }
              : binding?.presetId
                ? { presetId: binding.presetId }
                : binding?.customProfile
                  ? { customProfile: binding.customProfile }
                  : { presetId: 'claude-code' }),
            ...(member.model ? { model: member.model } : {}),
            ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}),
          });
          return dynamic.instantiateBinding(dynamicBinding);
        } catch {
          return undefined;
        }
      },
    });
    // Prime the synchronous snapshot so the first SYSTEM_INFO is a cheap cache read;
    // live CLI probes still warm in the background after RPC traffic starts.
    this.detectedHarnessesCache = {
      at: Date.now(),
      result: discoverHarnessesAndModels(this.harnessProfilesForDiscovery(), {
        homeDir: this.discoveryUserHomeDir(),
        cacheFilePath: this.harnessModelsCacheFilePath(),
      }),
    };
  }

  private meshAgentIdForDispatch(dispatchId: string): string | undefined {
    const envelope = this.activeSessionHandles.get(dispatchId)?.envelope;
    return envelope ? meshAgentIdFromEnvelope(envelope) : undefined;
  }

  private resolveMeshReviewerHarness(meta: TaskMeta): AgentHarnessInstance | undefined {
    const roles = ['stage1_design', 'stage2_leader', 'coordinator', 'stage3_verify'] as const;
    for (const role of roles) {
      const binding = meta.config.roleBindings.find((item) => item.role === role);
      if (this.dynamicHarnessRegistry && binding) {
        try {
          return this.dynamicHarnessRegistry.resolveForTaskRole(meta, role);
        } catch {
          // Try the next role/binding.
        }
      }
      if (binding) {
        try {
          const taskAware = this.harnessRegistry as AgentHarnessRegistry & {
            resolveForTaskRole?: (taskMeta: TaskMeta, roleName: string) => AgentHarnessInstance;
          };
          if (typeof taskAware.resolveForTaskRole === 'function') {
            const instance = taskAware.resolveForTaskRole(meta, role);
            if (instance) return instance;
          }
        } catch {
          // Fall through to direct binding lookup.
        }
        try {
          const bound = this.harnessRegistry.get(binding.instanceId);
          if (bound) return bound;
        } catch {
          // Fall through to role resolution.
        }
      }
      try {
        const instance = this.harnessRegistry.resolveForRole(role);
        if (instance) return instance;
      } catch {
        // Try the next role.
      }
    }
    return undefined;
  }

  /**
   * Initialize backing stores (directories, RAG index, HTTP MCP relay) and bind HTTP + WebSocket server.
   */
  async start(opts: { host?: string; port?: number } = {}): Promise<DaemonListenAddress> {
    if (this.address) {
      return this.address;
    }

    this.closing = false;
    this.harnessDiscoveryStopped = false;
    this.harnessDiscoveryGeneration += 1;
    this.startedAtMs = Date.now();
    await this.ensureInitialized();

    if (!this.mcpRelayServer.getAddress()) {
      await this.mcpRelayServer.start({ host: '127.0.0.1', port: 0 });
    }

    const host = opts.host ?? this.config.host;
    const port = opts.port ?? this.config.port;

    const httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    const wss = new WebSocketServer({
      server: httpServer,
      path: '/ws',
    });

    wss.on('connection', (ws) => {
      this.handleWsConnection(ws);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, host);
    });

    const bound = httpServer.address() as AddressInfo | null;
    if (!bound) {
      wss.close();
      httpServer.close();
      throw new Error('MultiOpsDaemonServer failed to acquire bound TCP address');
    }

    const publicHost =
      bound.address === '0.0.0.0' || bound.address === '::' ? '127.0.0.1' : bound.address;

    this.httpServer = httpServer;
    this.wss = wss;
    this.address = {
      host: publicHost,
      port: bound.port,
      httpUrl: `http://${publicHost}:${bound.port}`,
      wsUrl: `ws://${publicHost}:${bound.port}/ws`,
      mcpRelayUrl: this.mcpRelayServer.getAddress()?.baseUrl,
    };

    return this.address;
  }
  /**
   * Ensure home directories, RAG index, and persisted sessions are initialized.
   */
  async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await fs.mkdir(path.join(this.config.homeDir, 'tasks'), { recursive: true });
    await this.ragEngine.initialize({ seedDefaultSpecs: true });
    await this.sessionStore.restoreAllSessions(this.sessionRegistry, this.config.customProfiles);
    this.initialized = true;
  }

  /**
   * Alias for `ensureInitialized()` to support explicit lifecycle initialization.
   */
  async initialize(): Promise<void> {
    return this.ensureInitialized();
  }

  /**
   * Invoke any JSON-RPC method directly in-process (useful for embedding or testing).
   */
  async invokeMethod<T = unknown>(method: string, params?: unknown): Promise<T> {
    await this.ensureInitialized();
    return (await this.dispatchRpcMethod(method, params, undefined)) as T;
  }

  /**
   * Gracefully shut down active sessions, WebSocket clients, HTTP server, Agent Meshes,
   * and the local HTTP MCP relay server.
   */
  async close(): Promise<void> {
    if (this.closing && !this.httpServer && !this.wss) {
      return;
    }
    this.closing = true;
    this.harnessDiscoveryStopped = true;

    for (const active of Array.from(this.activeSessionHandles.values())) {
      await active.handle.abort('Daemon shutting down').catch(() => undefined);
    }
    if (this.sessionPersistQueues.size > 0) {
      await Promise.allSettled(Array.from(this.sessionPersistQueues.values()));
    }
    if (this.checkpointSyncQueues.size > 0) {
      await Promise.allSettled(Array.from(this.checkpointSyncQueues.values()));
    }

    for (const client of Array.from(this.wsClients)) {
      for (const unsub of client.subscriptions.values()) {
        unsub();
      }
      client.subscriptions.clear();
      try {
        client.ws.close(1001, 'Daemon shutting down');
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.wsClients.clear();

    if (this.wss) {
      const wss = this.wss;
      this.wss = undefined;
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (this.httpServer) {
      const httpServer = this.httpServer;
      this.httpServer = undefined;
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        if (typeof httpServer.closeAllConnections === 'function') {
          httpServer.closeAllConnections();
        }
      });
    }

    this.address = undefined;
    await this.meshService.close().catch(() => undefined);
    await this.mcpRelayServer.close().catch(() => undefined);
  }

  // ---------------------------------------------------------------------------
  // HTTP & WebSocket Transport Handling
  // ---------------------------------------------------------------------------

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0] ?? '/';
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      setCorsHeaders(res);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/health') {
      const health = this.buildHealthPayload();
      sendJson(res, 200, health);
      return;
    }

    if (pathname === '/rpc') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST, OPTIONS');
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          jsonrpc: JSON_RPC_VERSION,
          id: null,
          error: {
            code: JSON_RPC_ERROR_CODES.PARSE_ERROR,
            message: err instanceof Error ? err.message : 'Parse error',
          },
        });
        return;
      }

      const response = await this.processJsonRpcMessage(parsedBody, undefined);
      if (response === undefined) {
        setCorsHeaders(res);
        res.statusCode = 202;
        res.end();
        return;
      }
      sendJson(res, 200, response);
      return;
    }

    if (pathname.startsWith('/team-api/')) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST, OPTIONS');
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      let projectId: string;
      try {
        projectId = decodeURIComponent(pathname.slice('/team-api/'.length));
      } catch {
        sendJson(res, 400, { ok: false, error: 'Malformed project id' });
        return;
      }
      if (!projectId || projectId.includes('/')) {
        sendJson(res, 400, { ok: false, error: 'Invalid project id' });
        return;
      }
      await this.meshService.handleTeamApiRequest(projectId, req, res);
      return;
    }

    if (
      (method === 'GET' || method === 'HEAD') &&
      pathname !== '/health' &&
      pathname !== '/rpc' &&
      pathname !== '/ws'
    ) {
      if (await this.tryServeStatic(pathname, method, res)) {
        return;
      }
    }

    sendJson(res, 404, { error: 'Not Found' });
  }

  /**
   * Serve the built renderer from `rendererDir`. Returns false when no build exists or the
   * path names a missing asset so the caller can keep the historical JSON 404 behavior.
   */
  private async tryServeStatic(
    pathname: string,
    method: string,
    res: ServerResponse,
  ): Promise<boolean> {
    const rootDir = this.rendererDir;
    const indexFile = path.join(rootDir, 'index.html');
    const hasBuild = await fs
      .stat(indexFile)
      .then((stat) => stat.isFile())
      .catch(() => false);
    if (!hasBuild) {
      return false;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, { error: 'Malformed URL encoding' });
      return true;
    }
    if (decoded.includes('\0')) {
      sendJson(res, 400, { error: 'Malformed path' });
      return true;
    }

    const relative = decoded.replace(/^\/+/, '');
    const resolved = path.resolve(rootDir, relative);
    if (
      resolved !== rootDir &&
      !resolved.startsWith(rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`)
    ) {
      sendJson(res, 403, { error: 'Forbidden' });
      return true;
    }

    let target = relative.length > 0 ? resolved : indexFile;
    let stat = await fs.stat(target).catch(() => undefined);
    if (stat?.isDirectory()) {
      target = path.join(target, 'index.html');
      stat = await fs.stat(target).catch(() => undefined);
    }
    if (!stat?.isFile()) {
      const ext = path.extname(relative).toLowerCase();
      if (ext !== '' && ext !== '.html') {
        return false;
      }
      target = indexFile;
    }

    const body = await fs.readFile(target).catch(() => undefined);
    if (!body) {
      sendJson(res, 404, { error: 'Not Found' });
      return true;
    }

    const contentType = STATIC_CONTENT_TYPES[path.extname(target).toLowerCase()];
    res.statusCode = 200;
    res.setHeader(
      'Content-Type',
      contentType ?? 'application/octet-stream',
    );
    res.setHeader('Content-Length', body.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (method === 'HEAD') {
      res.end();
      return true;
    }
    res.end(body);
    return true;
  }

  private handleWsConnection(ws: WebSocket): void {
    const ctx: WsClientContext = {
      ws,
      subscriptions: new Map(),
      postSendHooks: [],
    };
    this.wsClients.add(ctx);

    ws.on('message', (data) => {
      void (async () => {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(text);
        } catch (err) {
          this.sendWsJson(ws, {
            jsonrpc: JSON_RPC_VERSION,
            id: null,
            error: {
              code: JSON_RPC_ERROR_CODES.PARSE_ERROR,
              message: err instanceof Error ? err.message : 'Invalid JSON',
            },
          });
          return;
        }

        const response = await this.processJsonRpcMessage(parsedBody, ctx);
        if (response !== undefined) {
          this.sendWsJson(ws, response);
        }
        while (ctx.postSendHooks.length > 0) {
          const hook = ctx.postSendHooks.shift()!;
          hook();
        }
      })();
    });

    const cleanup = () => {
      for (const unsub of ctx.subscriptions.values()) {
        unsub();
      }
      ctx.subscriptions.clear();
      this.wsClients.delete(ctx);
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  private sendWsJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private broadcastNotification(method: string, params: unknown): void {
    const frame = JSON.stringify({
      jsonrpc: JSON_RPC_VERSION,
      method,
      params,
    });
    for (const client of this.wsClients) {
      if (client.ws.readyState === client.ws.OPEN) {
        client.ws.send(frame);
      }
    }
  }

  private async processJsonRpcMessage(
    raw: unknown,
    wsClient: WsClientContext | undefined,
  ): Promise<unknown | undefined> {
    const parsedReq = JsonRpcRequestSchema.safeParse(raw);
    if (!parsedReq.success) {
      const maybeId =
        typeof raw === 'object' && raw !== null && 'id' in raw
          ? ((raw as { id?: unknown }).id as string | number | null | undefined) ?? null
          : null;
      return {
        jsonrpc: JSON_RPC_VERSION,
        id: maybeId,
        error: {
          code: JSON_RPC_ERROR_CODES.INVALID_REQUEST,
          message: 'Invalid JSON-RPC 2.0 request',
          data: parsedReq.error.issues,
        },
      };
    }

    const req = parsedReq.data;
    const isNotification = req.id === undefined;

    try {
      const result = await this.dispatchRpcMethod(req.method, req.params, wsClient, req.id);
      if (isNotification) {
        return undefined;
      }
      return {
        jsonrpc: JSON_RPC_VERSION,
        id: req.id ?? null,
        result,
      };
    } catch (err) {
      if (isNotification) {
        return undefined;
      }
      const mapped = this.mapErrorToRpc(err);
      return {
        jsonrpc: JSON_RPC_VERSION,
        id: req.id ?? null,
        error: mapped,
      };
    }
  }
  private mapErrorToRpc(err: unknown): { code: number; message: string; data?: unknown } {
    if (err instanceof RpcError) {
      return {
        code: err.code,
        message: err.message,
        ...(err.data !== undefined ? { data: err.data } : {}),
      };
    }
    if (err instanceof ZodError) {
      return {
        code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        message: `Invalid params: ${err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        data: err.issues,
      };
    }
    if (err instanceof SessionOwnershipError) {
      return {
        code: JSON_RPC_ERROR_CODES.CONFLICT,
        message: err.message,
        data: { dispatchId: err.dispatchId, currentState: err.currentState },
      };
    }
    if (err instanceof PathContainmentError) {
      return {
        code: JSON_RPC_ERROR_CODES.FORBIDDEN,
        message: err.message,
        data: { kind: 'path_containment', relPath: err.relPath },
      };
    }
    if (err instanceof ReadOnlyTaskPathError) {
      return {
        code: JSON_RPC_ERROR_CODES.FORBIDDEN,
        message: err.message,
        data: { kind: 'read_only', relPath: err.relPath },
      };
    }
    if (err instanceof TaskFsInvalidTargetError) {
      return {
        code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        message: err.message,
        data: { kind: 'invalid_target', relPath: err.relPath },
      };
    }
    if (err instanceof TaskFsGitError) {
      return {
        code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        message: err.message,
        data: { kind: 'git_diff_error', command: err.command },
      };
    }
    if (err instanceof MeshStoreError) {
      const data = { kind: 'mesh', meshCode: err.code };
      switch (err.code) {
        case 'NOT_FOUND':
          return { code: JSON_RPC_ERROR_CODES.NOT_FOUND, message: err.message, data };
        case 'CONFLICT':
          return { code: JSON_RPC_ERROR_CODES.CONFLICT, message: err.message, data };
        case 'VALIDATION':
          return { code: JSON_RPC_ERROR_CODES.INVALID_PARAMS, message: err.message, data };
        case 'FORBIDDEN':
          return { code: JSON_RPC_ERROR_CODES.FORBIDDEN, message: err.message, data };
        case 'UNAVAILABLE':
          return { code: JSON_RPC_ERROR_CODES.INVALID_STATE, message: err.message, data };
        case 'CORRUPTED':
          return { code: JSON_RPC_ERROR_CODES.INTERNAL_ERROR, message: err.message, data };
      }
    }
    if (err instanceof Error && err.message.startsWith('FORBIDDEN:')) {
      return { code: JSON_RPC_ERROR_CODES.FORBIDDEN, message: err.message };
    }
    if (err instanceof Error && err.message.startsWith('Invalid arguments')) {
      return { code: JSON_RPC_ERROR_CODES.INVALID_PARAMS, message: err.message };
    }
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return {
        code: JSON_RPC_ERROR_CODES.NOT_FOUND,
        message: err.message,
      };
    }
    return {
      code: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  private harnessProfilesForDiscovery(): ReturnType<typeof listBuiltinPresets> {
    const customIds = new Set(this.config.customProfiles.map((p) => p.profileId));
    return [
      ...listBuiltinPresets().filter((p) => !customIds.has(p.profileId)),
      ...this.config.customProfiles,
    ];
  }

  private discoveryUserHomeDir(): string {
    return this.config.userHomeDir ?? os.homedir();
  }

  private harnessModelsCacheFilePath(): string {
    return path.join(this.config.homeDir, 'harness-models-cache.json');
  }

  /** Resolve registry/PATH-only CLIs so selecting a detected harness can actually spawn it. */
  private resolveExecutionProfile(binding: RoleHarnessBinding): RuntimeProfile {
    const profile = resolveRuntimeProfile(binding, this.config.customProfiles);
    if (binding.executableOverride || !profile.executable) {
      return profile;
    }
    if (path.isAbsolute(profile.executable)) {
      return profile;
    }
    const resolved = resolveHarnessExecutable(profile.executable, {
      homeDir: this.discoveryUserHomeDir(),
    });
    return resolved ? { ...profile, executable: resolved } : profile;
  }

  private bindExecutionExecutable(binding: RoleHarnessBinding): RoleHarnessBinding {
    if (binding.executableOverride) return binding;
    const baseProfile = resolveRuntimeProfile(binding, this.config.customProfiles);
    const profile = this.resolveExecutionProfile(binding);
    if (
      !profile.executable ||
      profile.executable === baseProfile.executable
    ) {
      return binding;
    }
    return { ...binding, executableOverride: profile.executable };
  }

  private getDetectedHarnesses(forceRefresh = false): DetectedHarnessInfo[] {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.detectedHarnessesCache !== undefined &&
      now - this.detectedHarnessesCache.at < 30_000
    ) {
      this.scheduleHarnessWarm();
      return structuredClone(this.detectedHarnessesCache.result);
    }
    const result = discoverHarnessesAndModels(this.harnessProfilesForDiscovery(), {
      homeDir: this.discoveryUserHomeDir(),
      cacheFilePath: this.harnessModelsCacheFilePath(),
      forceRefresh,
    });
    this.detectedHarnessesCache = { at: now, result };
    this.scheduleHarnessWarm();
    return structuredClone(result);
  }

  private scheduleHarnessWarm(): void {
    if (this.harnessDiscoveryStopped || this.closing) return;
    setImmediate(() => {
      void this.warmDetectedHarnessesInBackground();
    });
  }

  private warmDetectedHarnessesInBackground(): Promise<void> {
    if (this.harnessDiscoveryStopped || this.closing) {
      return Promise.resolve();
    }
    if (this.harnessWarmInFlight) return this.harnessWarmInFlight;
    const generation = this.harnessDiscoveryGeneration;
    const run = discoverHarnessesAndModelsAsync(
      this.harnessProfilesForDiscovery(),
      {
        homeDir: this.discoveryUserHomeDir(),
        cacheFilePath: this.harnessModelsCacheFilePath(),
        shouldPersistCache: () =>
          !this.harnessDiscoveryStopped && !this.closing,
      },
    )
      .then((result) => {
        if (
          this.harnessDiscoveryStopped ||
          this.closing ||
          generation !== this.harnessDiscoveryGeneration
        ) {
          return;
        }
        this.detectedHarnessesCache = { at: Date.now(), result };
      })
      .catch(() => undefined)
      .finally(() => {
        this.harnessWarmInFlight = undefined;
      });
    this.harnessWarmInFlight = run;
    return run;
  }

  private async refreshDetectedHarnessesAsync(
    forceRefresh = true,
  ): Promise<DetectedHarnessInfo[]> {
    const generation = ++this.harnessDiscoveryGeneration;
    const result = await discoverHarnessesAndModelsAsync(
      this.harnessProfilesForDiscovery(),
      {
        homeDir: this.discoveryUserHomeDir(),
        cacheFilePath: this.harnessModelsCacheFilePath(),
        forceRefresh,
        shouldPersistCache: () =>
          !this.harnessDiscoveryStopped && !this.closing,
      },
    );
    if (
      !this.harnessDiscoveryStopped &&
      !this.closing &&
      generation === this.harnessDiscoveryGeneration
    ) {
      this.detectedHarnessesCache = { at: Date.now(), result };
    }
    return structuredClone(result);
  }
  // ---------------------------------------------------------------------------
  // RPC Dispatcher & Method Implementations
  // ---------------------------------------------------------------------------

  private async dispatchRpcMethod(
    method: string,
    rawParams: unknown,
    wsClient: WsClientContext | undefined,
    _rpcId?: string | number | null,
  ): Promise<unknown> {
    if (!(method in RPC_METHOD_SCHEMAS)) {
      throw new RpcError(JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }

    const typedMethod = method as RpcMethod;
    const schemaEntry = RPC_METHOD_SCHEMAS[typedMethod];
    const params = schemaEntry.params.parse(rawParams);

    switch (typedMethod) {
      case RPC_METHODS.SYSTEM_HEALTH: {
        return this.buildHealthPayload();
      }

      case RPC_METHODS.SYSTEM_INFO: {
        const builtin = listBuiltinPresets();
        const customIds = new Set(this.config.customProfiles.map((p) => p.profileId));
        const harnessPresets = [
          ...builtin.filter((p) => !customIds.has(p.profileId)),
          ...this.config.customProfiles,
        ];

        return {
          homeDir: this.config.homeDir,
          toolchainMode: this.config.toolchainMode,
          npuDeviceIds: [...this.config.npuDeviceIds].sort((a, b) => a - b),
          npuPool: this.leaseManager.getStatus(),
          harnessPresets,
          ragStats: this.ragEngine.getStats(),
          defaultRoleBindings: this.config.defaultRoleBindings,
          defaultBudgetLimit: this.config.defaultBudgetLimit,
          detectedHarnesses: this.getDetectedHarnesses(),
          kernelLanguages: listKernelLanguages().map((descriptor) => ({
            id: descriptor.id,
            displayName: descriptor.displayName,
            revision: descriptor.revision,
            description: descriptor.description,
            invocationAdapter: descriptor.invocation.adapter,
            sanitizerMode: descriptor.sanitizer.mode,
            sealingMode: descriptor.sealing.mode,
            runtimeProfileId: descriptor.runtimeProfileId,
            isDefault: descriptor.id === 'ascendc',
          })),
        };
      }

      case RPC_METHODS.SYSTEM_REFRESH_HARNESSES: {
        return {
          detectedHarnesses: await this.refreshDetectedHarnessesAsync(true),
        };
      }

      case RPC_METHODS.SYSTEM_LIST_DIRECTORIES: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SYSTEM_LIST_DIRECTORIES]['params']['parse']
        >;
        const requested = p.path?.trim()
          ? path.resolve(expandHomePath(p.path.trim()))
          : this.config.homeDir;
        let stat;
        try {
          stat = await fs.stat(requested);
        } catch (err) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            `Directory not found: ${requested}`,
            err instanceof Error ? err.message : String(err),
          );
        }
        if (!stat.isDirectory()) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            `Not a directory: ${requested}`,
          );
        }
        let entries;
        try {
          entries = await fs.readdir(requested, { withFileTypes: true });
        } catch (err) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            `Directory is not readable: ${requested}`,
            err instanceof Error ? err.message : String(err),
          );
        }
        const directories = entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({
            name: entry.name,
            path: path.join(requested, entry.name),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const parent = path.dirname(requested);
        return {
          currentPath: requested,
          ...(parent !== requested ? { parentPath: parent } : {}),
          roots: await listDirectoryRoots(),
          directories,
        };
      }

      case RPC_METHODS.SYSTEM_PICK_DIRECTORY: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SYSTEM_PICK_DIRECTORY]['params']['parse']
        >;
        const result = await this.folderPicker({
          ...(p.initialPath !== undefined ? { initialPath: p.initialPath } : {}),
          ...(p.title !== undefined ? { title: p.title } : {}),
        });
        const selected = result.path?.trim() ? path.resolve(expandHomePath(result.path.trim())) : null;
        return {
          path: selected,
          cancelled: result.cancelled || selected === null,
        };
      }

      case RPC_METHODS.RAG_MECHANISMS_LIST: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.RAG_MECHANISMS_LIST]['params']['parse']
        >;
        return {
          mechanisms: this.ragEngine.listHardwareMechanisms({
            ...(p.status !== undefined ? { status: p.status } : {}),
          }),
        };
      }

      case RPC_METHODS.RAG_MECHANISMS_OVERRIDE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.RAG_MECHANISMS_OVERRIDE]['params']['parse']
        >;
        return {
          mechanism: await this.ragEngine.overrideHardwareMechanismStatus(
            p.id,
            p.status,
            p.reason,
            p.reviewer ?? 'human',
          ),
        };
      }
      case RPC_METHODS.TASK_LIST: {
        const tasks = await this.listAllTasksSafe();
        return { tasks };
      }
      case RPC_METHODS.TASK_GET: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_GET]['params']['parse']
        >;
        const meta = await this.loadTaskMetaTolerant(p.taskId);
        const checkpoint = await this.loadCheckpointTolerant(p.taskId, meta);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const frozenSpec = await this.readOptionalJson(
          path.join(layout.frozenDir, 'spec_contract.json'),
          FrozenSpecContractSchema,
        );
        const deliveryReport = await this.readOptionalJson(
          path.join(layout.deliveryDir, VERIFICATION_REPORT_FILENAME),
          VerificationReportSchema,
        );
        const tokenUsage = await this.sessionStore.aggregateTaskTokenUsage(p.taskId);
        return {
          taskId: meta.taskId,
          isActive: this.isTaskActive(p.taskId),
          meta,
          checkpoint,
          ...(frozenSpec && checkpoint.state !== 'S1_SPEC_DESIGNING' ? { frozenSpec } : {}),
          ...(deliveryReport ? { deliveryReport } : {}),
          tokenUsage,
        };
      }

      case RPC_METHODS.TASK_DELETE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_DELETE]['params']['parse']
        >;
        await this.loadTaskMetaTolerant(p.taskId);
        if (this.isTaskActive(p.taskId)) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.CONFLICT,
            `Task "${p.taskId}" is active and cannot be deleted`,
          );
        }
        const layout = this.workspaceManager.getLayout(p.taskId);
        await this.meshService.deleteMesh(p.taskId);
        for (const session of this.sessionRegistry.listByTask(p.taskId)) {
          if (session.ownershipState === 'closed') continue;
          try {
            const closed = this.sessionRegistry.markClosed(session.dispatchId);
            this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
              action: 'closed',
              session: closed,
            });
          } catch {
            // Ignore sessions that cannot transition.
          }
        }
        await fs.rm(layout.taskDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
        return { taskId: p.taskId, deleted: true };
      }

      case RPC_METHODS.TASK_UPDATE_ROLE_BINDING: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_UPDATE_ROLE_BINDING]['params']['parse']
        >;
        const meta = await this.workspaceManager.updateTaskMeta(p.taskId, (current) => {
          const index = current.config.roleBindings.findIndex(
            (binding) => binding.role === p.role,
          );
          if (index < 0) {
            throw new RpcError(
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              `Role "${p.role}" is not configured for task "${p.taskId}"`,
            );
          }
          const nextBinding: RoleHarnessBinding = {
            ...current.config.roleBindings[index]!,
          };
          if (p.model !== undefined) {
            const model = p.model.trim();
            if (model) nextBinding.model = model;
            else delete nextBinding.model;
          }
          if (p.reasoningEffort !== undefined) {
            const reasoningEffort = p.reasoningEffort.trim();
            if (reasoningEffort) nextBinding.reasoningEffort = reasoningEffort;
            else delete nextBinding.reasoningEffort;
          }
          const roleBindings = [...current.config.roleBindings];
          roleBindings[index] = nextBinding;
          return {
            ...current,
            config: { ...current.config, roleBindings },
          };
        });
        return { taskId: p.taskId, meta };
      }
      case RPC_METHODS.TASK_CREATE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_CREATE]['params']['parse']
        >;
        const taskId =
          p.taskId ??
          `task-${sanitizeTaskSlug(p.operatorName)}-${crypto.randomUUID().slice(0, 6)}`;

        let workspaceDir: string | undefined;
        if (p.workspaceDir !== undefined) {
          const expanded = expandHomePath(p.workspaceDir.trim());
          if (expanded.trim().length === 0) {
            throw new RpcError(
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              'workspaceDir must not resolve to an empty path',
            );
          }
          workspaceDir = path.resolve(expanded);
          await fs.mkdir(workspaceDir, { recursive: true });
          const stat = await fs.stat(workspaceDir);
          if (!stat.isDirectory()) {
            throw new RpcError(
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              `workspaceDir is not a directory: ${workspaceDir}`,
            );
          }
        }

        const roleBindings = p.roleBindings ?? this.config.defaultRoleBindings;
        if (this.dynamicHarnessRegistry) {
          this.dynamicHarnessRegistry.registerBindingsIfAbsent(roleBindings);
        }
        const kernelLanguage = p.kernelLanguage ?? 'ascendc';
        if (!hasKernelLanguage(kernelLanguage)) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            `Unknown kernel language "${kernelLanguage}" (available: ${listKernelLanguages()
              .map((descriptor) => descriptor.id)
              .join(', ')})`,
          );
        }
        try {
          validateKernelLanguageOptions(kernelLanguage, p.kernelLanguageOptions);
        } catch (err) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            err instanceof Error ? err.message : String(err),
          );
        }

        const createdAt = new Date().toISOString();
        const taskMeta: TaskMeta = TaskMetaSchema.parse({
          schemaVersion: '1.0',
          taskId,
          operatorName: p.operatorName,
          requirementPrompt: p.requirementPrompt,
          ...(p.initialInputs ? { initialInputs: p.initialInputs } : {}),
          config: {
            executionMode: 'mesh',
            meshTemplate: p.meshTemplate ?? 'standard-operator',
            kernelLanguage,
            ...(p.kernelLanguageOptions !== undefined
              ? { kernelLanguageOptions: p.kernelLanguageOptions }
              : {}),
            ...(p.competitorBaselines !== undefined
              ? { competitorBaselines: p.competitorBaselines }
              : {}),
            ...(p.strategyOptions !== undefined ? { strategyOptions: p.strategyOptions } : {}),
            roleBindings,
            ...(workspaceDir !== undefined ? { workspaceDir } : {}),
            budgetLimit: p.budgetLimit ?? this.config.defaultBudgetLimit,
            deliveryMode: { kind: 'budget_optimal' },
            enableRag: p.enableRag ?? true,
          },
          environment: buildEnvironmentFingerprint(this.config),
          createdAt,
        });
        const checkpoint = this.createInitialCheckpoint(taskMeta.taskId, createdAt);
        await this.workspaceManager.createTaskWorkspace(taskMeta, checkpoint);
        try {
          await this.meshService.getMesh(taskMeta.taskId);
        } catch (err) {
          if (!(err instanceof MeshUnavailableError)) throw err;
        }
        return {
          taskId: taskMeta.taskId,
          meta: taskMeta,
          checkpoint,
        };
      }

      case RPC_METHODS.TASK_FS_LIST_DIR: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_FS_LIST_DIR]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const result = await listTaskDir(layout.taskDir, p.relPath);
        return {
          taskId: p.taskId,
          ...result,
        };
      }

      case RPC_METHODS.TASK_FS_SEARCH_FILES: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_FS_SEARCH_FILES]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const result = await searchTaskFiles(layout.taskDir, {
          query: p.query,
          scope: p.scope,
          limit: p.limit,
        });
        return {
          taskId: p.taskId,
          ...result,
        };
      }

      case RPC_METHODS.TASK_FS_READ_FILE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_FS_READ_FILE]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const result = await readTaskFile(layout.taskDir, p.relPath, p.maxBytes);
        return {
          taskId: p.taskId,
          ...result,
        };
      }

      case RPC_METHODS.TASK_FS_WRITE_FILE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_FS_WRITE_FILE]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const result = await writeTaskFile(layout.taskDir, p.relPath, p.content);
        return {
          taskId: p.taskId,
          ...result,
        };
      }
      case RPC_METHODS.SESSION_LIST: {
        const p = params as
          | { taskId?: string }
          | undefined;
        const sessions = p?.taskId
          ? this.sessionRegistry.listByTask(p.taskId)
          : this.sessionRegistry.list();
        return { sessions };
      }

      case RPC_METHODS.SESSION_GET_TRANSCRIPT: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SESSION_GET_TRANSCRIPT]['params']['parse']
        >;
        const session = this.sessionRegistry.get(p.dispatchId);
        if (!session) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `Unknown session dispatchId "${p.dispatchId}"`,
          );
        }
        if (p.taskId && session.taskId && session.taskId !== p.taskId) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `Session "${p.dispatchId}" does not belong to task "${p.taskId}"`,
          );
        }
        const entries = await this.sessionStore.readTranscript(
          p.taskId ?? session.taskId,
          p.dispatchId,
          p.afterIndex,
          { session },
        );
        return { session, entries };
      }
      case RPC_METHODS.SESSION_ABORT: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SESSION_ABORT]['params']['parse']
        >;
        const session = this.sessionRegistry.get(p.dispatchId);
        if (!session) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `Unknown session dispatchId "${p.dispatchId}"`,
          );
        }
        const reason = p.reason ?? 'Aborted by user';
        const active = this.activeSessionHandles.get(p.dispatchId);
        if (!active) {
          if (session.ownershipState === 'managed_running') {
            const idle = this.sessionRegistry.markIdle(p.dispatchId);
            this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
              action: 'updated',
              session: idle,
            });
            if (idle.taskId) {
              await this.persistTaskSessionsNow(idle.taskId);
            }
          }
          return {
            aborted: false,
            dispatchId: p.dispatchId,
            session: this.sessionRegistry.require(p.dispatchId),
          };
        }

        await active.handle.abort(reason).catch(() => undefined);
        await Promise.race([
          active.handle.result.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1000)),
        ]);

        await this.appendAndBroadcastSessionEntry({
          dispatchId: p.dispatchId,
          taskId: session.taskId,
          role: session.role,
          kind: 'status',
          content: `Session aborted: ${reason}`,
          meta: { eventType: 'session.aborted', aborted: true, reason },
        });

        const current = this.sessionRegistry.require(p.dispatchId);
        if (current.ownershipState === 'managed_running') {
          const idle = this.sessionRegistry.markIdle(p.dispatchId);
          this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
            action: 'updated',
            session: idle,
          });
          if (idle.taskId) {
            await this.persistTaskSessionsNow(idle.taskId);
          }
        }
        if (this.activeSessionHandles.get(p.dispatchId)?.handle === active.handle) {
          this.activeSessionHandles.delete(p.dispatchId);
        }

        return {
          aborted: true,
          dispatchId: p.dispatchId,
          session: this.sessionRegistry.require(p.dispatchId),
        };
      }

      case RPC_METHODS.RAG_QUERY: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.RAG_QUERY]['params']['parse']
        >;
        if (p.kind === 'static_specs') {
          const snippets = await this.ragEngine.queryStaticSpecs({
            queryText: p.queryText,
            operatorCategory: p.operatorCategory,
            dtypes: p.dtypes,
            topK: p.topK,
            ...(p.kernelLanguage ? { kernelLanguage: p.kernelLanguage } : {}),
          });
          return { kind: p.kind, snippets };
        }
        if (p.kind === 'anti_patterns') {
          const snippets = await this.ragEngine.queryAntiPatterns({
            queryText: p.queryText,
            operatorCategory: p.operatorCategory,
            dominantUnit: p.dominantUnit,
            bottleneckType: p.bottleneckType,
            topK: p.topK,
            includeAntiPatterns: p.includeAntiPatterns,
            ...(p.kernelLanguage ? { kernelLanguage: p.kernelLanguage } : {}),
          });
          return { kind: p.kind, snippets };
        }
        const refactorCases = await this.ragEngine.queryRefactorCases({
          queryText: p.queryText,
          operatorCategory: p.operatorCategory,
          dominantUnit: p.dominantUnit,
          bottleneckType: p.bottleneckType,
          topK: p.topK,
          includeAntiPatterns: p.includeAntiPatterns,
          ...(p.kernelLanguage ? { kernelLanguage: p.kernelLanguage } : {}),
        });
        return { kind: p.kind, refactorCases };
      }

      case RPC_METHODS.RAG_STATS: {
        return this.ragEngine.getStats();
      }
      case RPC_METHODS.MESH_SNAPSHOT: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.MESH_SNAPSHOT]['params']['parse']
        >;
        const mesh = await this.meshService.getMesh(p.projectId);
        const snapshot = await mesh.snapshot({
          ...(p.afterSeq !== undefined ? { afterSeq: p.afterSeq } : {}),
          ...(p.limit !== undefined ? { limit: p.limit } : {}),
        });
        const specDetail = await this.readSpecDetail(p.projectId);
        return specDetail ? { ...snapshot, specDetail } : snapshot;
      }

      case RPC_METHODS.MESH_ROSTER: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.MESH_ROSTER]['params']['parse']
        >;
        const mesh = await this.meshService.getMesh(p.projectId);
        return { projectId: p.projectId, members: mesh.roster() };
      }

      case RPC_METHODS.MESH_POST: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.MESH_POST]['params']['parse']
        >;
        const mesh = await this.meshService.getMesh(p.projectId);
        return mesh.postMessage({
          fromAgentId: p.fromAgentId ?? 'user',
          channel: p.channel,
          body: p.body,
          ...(p.subject !== undefined ? { subject: p.subject } : {}),
          ...(p.to !== undefined ? { to: p.to } : {}),
          ...(p.refs !== undefined ? { refs: p.refs } : {}),
          ...(p.replyToMessageId !== undefined ? { replyToMessageId: p.replyToMessageId } : {}),
          ...(p.requiresHumanReply !== undefined
            ? { requiresHumanReply: p.requiresHumanReply }
            : {}),
        });
      }

      case RPC_METHODS.MESH_MEMBER_SPAWN: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.MESH_MEMBER_SPAWN]['params']['parse']
        >;
        const mesh = await this.meshService.getMesh(p.projectId);
        const result = await mesh.spawnMember({
          agentId: p.agentId,
          ...(p.displayName !== undefined ? { displayName: p.displayName } : {}),
          roleSummary: p.roleSummary,
          ...(p.roleProfile !== undefined ? { roleProfile: p.roleProfile } : {}),
          ...(p.workspaceMode !== undefined ? { workspaceMode: p.workspaceMode } : {}),
          ...(p.harnessPresetId !== undefined ? { harnessPresetId: p.harnessPresetId } : {}),
          ...(p.model !== undefined ? { model: p.model } : {}),
          ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
          ...(p.branchId !== undefined ? { branchId: p.branchId } : {}),
          brief: p.brief,
          ...(p.parentAgentId !== undefined ? { parentAgentId: p.parentAgentId } : {}),
          actorAgentId: p.actorAgentId ?? 'user',
          ...(p.permissions !== undefined ? { permissions: p.permissions } : {}),
        });
        return {
          member: result.member,
          ...(result.message ? { message: result.message } : {}),
        };
      }

      case RPC_METHODS.MESH_MEMBER_STOP: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.MESH_MEMBER_STOP]['params']['parse']
        >;
        const mesh = await this.meshService.getMesh(p.projectId);
        const member = await mesh.stopMember(p.agentId, p.reason, p.actorAgentId ?? 'user');
        return { member };
      }

      case RPC_METHODS.MESH_MEMBER_UPDATE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.MESH_MEMBER_UPDATE]['params']['parse']
        >;
        const mesh = await this.meshService.getMesh(p.projectId);
        const member = mesh.updateMemberConfig(
          p.agentId,
          {
            ...(p.harnessPresetId !== undefined ? { harnessPresetId: p.harnessPresetId } : {}),
            ...(p.model !== undefined ? { model: p.model } : {}),
            ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
            ...(p.roleProfile !== undefined ? { roleProfile: p.roleProfile } : {}),
            ...(p.workspaceMode !== undefined ? { workspaceMode: p.workspaceMode } : {}),
            ...(p.permissions !== undefined ? { permissions: p.permissions } : {}),
          },
          p.actorAgentId ?? 'user',
        );
        return { member };
      }

      case RPC_METHODS.MESH_ROUTER_EXTEND: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.MESH_ROUTER_EXTEND]['params']['parse']
        >;
        const mesh = await this.meshService.getMesh(p.projectId);
        const result = mesh.extendHops({
          ...(p.additionalHops !== undefined ? { additionalHops: p.additionalHops } : {}),
          ...(p.reason !== undefined ? { reason: p.reason } : {}),
        });
        return {
          projectId: p.projectId,
          routerState: result.routerState,
          awakenedAgentIds: result.awakenedAgentIds,
        };
      }

      case RPC_METHODS.MESH_PAUSE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.MESH_PAUSE]['params']['parse']
        >;
        const mesh = await this.meshService.getMesh(p.projectId);
        const routerState = await mesh.pauseAll(p.reason);
        return { projectId: p.projectId, routerState };
      }

      case RPC_METHODS.MESH_RESUME: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.MESH_RESUME]['params']['parse']
        >;
        const mesh = await this.meshService.getMesh(p.projectId);
        const routerState = await mesh.resumeAll();
        return { projectId: p.projectId, routerState };
      }
      case RPC_METHODS.SUBSCRIBE_TASK: {
        if (!wsClient) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_REQUEST,
            'subscribe.task is only supported over WebSocket (/ws)',
          );
        }
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SUBSCRIBE_TASK]['params']['parse']
        >;
        await this.loadTaskMetaTolerant(p.taskId);

        const existingUnsub = wsClient.subscriptions.get(p.taskId);
        if (existingUnsub) {
          existingUnsub();
          wsClient.subscriptions.delete(p.taskId);
        }
        wsClient.subscriptions.set(p.taskId, () => undefined);

        return {
          subscribed: true,
          taskId: p.taskId,
          afterSeq: p.afterSeq,
        };
      }

      case RPC_METHODS.UNSUBSCRIBE_TASK: {
        if (!wsClient) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_REQUEST,
            'unsubscribe.task is only supported over WebSocket (/ws)',
          );
        }
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.UNSUBSCRIBE_TASK]['params']['parse']
        >;
        const unsub = wsClient.subscriptions.get(p.taskId);
        if (unsub) {
          unsub();
          wsClient.subscriptions.delete(p.taskId);
          return { unsubscribed: true, taskId: p.taskId };
        }
        return { unsubscribed: false, taskId: p.taskId };
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Internal Helpers
  // ---------------------------------------------------------------------------

  private buildHealthPayload() {
    return {
      ok: !this.closing,
      status: this.closing ? ('shutting_down' as const) : ('ready' as const),
      uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
      version: DAEMON_VERSION,
      toolchainMode: this.config.toolchainMode,
      activeTaskCount: this.activeSessionHandles.size,
      wsClientCount: this.wsClients.size,
      mcpRelayActiveEndpoints: this.mcpRelayServer.getActiveEndpointCount(),
      ...(this.mcpRelayServer.getAddress()?.baseUrl
        ? { mcpRelayUrl: this.mcpRelayServer.getAddress()!.baseUrl }
        : {}),
    };
  }

  private isTaskActive(taskId: string): boolean {
    for (const info of this.activeSessionHandles.values()) {
      if (info.taskId === taskId) return true;
    }
    try {
      return this.sessionRegistry
        .listByTask(taskId)
        .some((session) => session.ownershipState === 'managed_running');
    } catch {
      return false;
    }
  }

  private createInitialCheckpoint(taskId: string, updatedAt?: string): TaskCheckpoint {
    return {
      schemaVersion: '1.0',
      taskId,
      lastSeq: 0,
      stageRevision: 0,
      state: 'S1_SPEC_DESIGNING',
      budgetUsage: { evalsUsed: 0, wallClockElapsedMs: 0, branchesCreated: 0 },
      evalLedgerBaseUsed: 0,
      reworkAttempt: 0,
      updatedAt: updatedAt ?? new Date().toISOString(),
    };
  }

  private normalizeLegacyTaskMeta(taskId: string, raw: Record<string, unknown>): TaskMeta {
    const rawConfig = asPlainRecord(raw.config) ?? {};
    const pickString = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim().length > 0 ? value : undefined;
    const pickIso = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined;
      const parsed = Date.parse(value);
      return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
    };
    const rawBudget = asPlainRecord(rawConfig.budgetLimit);
    const budgetLimit =
      rawBudget &&
      typeof rawBudget.maxEvals === 'number' &&
      typeof rawBudget.maxWallClockMs === 'number' &&
      typeof rawBudget.maxBranchesK === 'number'
        ? {
            maxEvals: rawBudget.maxEvals,
            maxWallClockMs: rawBudget.maxWallClockMs,
            maxBranchesK: rawBudget.maxBranchesK,
          }
        : this.config.defaultBudgetLimit;
    const executionMode = 'mesh' as const;
    const meshTemplateValue = pickString(rawConfig.meshTemplate);
    const meshTemplate =
      meshTemplateValue === 'standard-operator' ||
      meshTemplateValue === 'forgekernel-blackbox' ||
      meshTemplateValue === 'forgekernel-whitebox'
        ? meshTemplateValue
        : 'standard-operator';
    const kernelLanguage = pickString(rawConfig.kernelLanguage) ?? 'ascendc';
    const roleBindingsRaw = Array.isArray(rawConfig.roleBindings)
      ? rawConfig.roleBindings
      : undefined;
    const deliveryMode = asPlainRecord(rawConfig.deliveryMode) ?? { kind: 'budget_optimal' };
    const candidate = {
      schemaVersion: '1.0',
      taskId,
      operatorName: pickString(raw.operatorName) ?? taskId,
      requirementPrompt: typeof raw.requirementPrompt === 'string' ? raw.requirementPrompt : '',
      ...(Array.isArray(raw.initialInputs) ? { initialInputs: raw.initialInputs } : {}),
      config: {
        executionMode,
        meshTemplate,
        stage2StrategyId:
          pickString(rawConfig.stage2StrategyId) ?? 'leader-subagent-dual-loop',
        kernelLanguage,
        roleBindings: roleBindingsRaw ?? this.config.defaultRoleBindings,
        ...(pickString(rawConfig.workspaceDir)
          ? { workspaceDir: pickString(rawConfig.workspaceDir) }
          : {}),
        budgetLimit,
        deliveryMode,
        enableRag: typeof rawConfig.enableRag === 'boolean' ? rawConfig.enableRag : true,
        ...(typeof rawConfig.enableOuterLoop === 'boolean'
          ? { enableOuterLoop: rawConfig.enableOuterLoop }
          : {}),
        ...(typeof rawConfig.stagnationWindowW === 'number'
          ? { stagnationWindowW: rawConfig.stagnationWindowW }
          : {}),
        ...(typeof rawConfig.parallelBranches === 'number'
          ? { parallelBranches: rawConfig.parallelBranches }
          : {}),
        ...(typeof rawConfig.enableMultiFidelity === 'boolean'
          ? { enableMultiFidelity: rawConfig.enableMultiFidelity }
          : {}),
        ...(typeof rawConfig.enableFailureTriage === 'boolean'
          ? { enableFailureTriage: rawConfig.enableFailureTriage }
          : {}),
        ...(typeof rawConfig.enableCrossBranchCrossover === 'boolean'
          ? { enableCrossBranchCrossover: rawConfig.enableCrossBranchCrossover }
          : {}),
        ...(typeof rawConfig.maxDebugRetries === 'number'
          ? { maxDebugRetries: rawConfig.maxDebugRetries }
          : {}),
        ...(typeof rawConfig.enableM0AuditOnGreen === 'boolean'
          ? { enableM0AuditOnGreen: rawConfig.enableM0AuditOnGreen }
          : {}),
        ...(typeof rawConfig.enableCompanionPackageExemption === 'boolean'
          ? { enableCompanionPackageExemption: rawConfig.enableCompanionPackageExemption }
          : {}),
        ...(asPlainRecord(rawConfig.strategyOptions)
          ? { strategyOptions: rawConfig.strategyOptions }
          : {}),
        ...(typeof rawConfig.enableStageSkills === 'boolean'
          ? { enableStageSkills: rawConfig.enableStageSkills }
          : {}),
        ...(asPlainRecord(rawConfig.stageSkills) ? { stageSkills: rawConfig.stageSkills } : {}),
        ...(pickString(rawConfig.skillLibraryDir)
          ? { skillLibraryDir: pickString(rawConfig.skillLibraryDir) }
          : {}),
        ...(asPlainRecord(rawConfig.kernelLanguageOptions)
          ? { kernelLanguageOptions: rawConfig.kernelLanguageOptions }
          : {}),
        ...(Array.isArray(rawConfig.competitorBaselines)
          ? { competitorBaselines: rawConfig.competitorBaselines }
          : {}),
      },
      environment: asPlainRecord(raw.environment) ?? buildEnvironmentFingerprint(this.config),
      createdAt: pickIso(raw.createdAt) ?? new Date(0).toISOString(),
    };
    const firstAttempt = TaskMetaSchema.safeParse(candidate);
    if (firstAttempt.success) return firstAttempt.data;
    const fallback = TaskMetaSchema.safeParse({
      schemaVersion: '1.0',
      taskId,
      operatorName: pickString(raw.operatorName) ?? taskId,
      requirementPrompt: typeof raw.requirementPrompt === 'string' ? raw.requirementPrompt : '',
      config: {
        executionMode,
        meshTemplate,
        kernelLanguage,
        roleBindings: this.config.defaultRoleBindings,
        budgetLimit: this.config.defaultBudgetLimit,
        deliveryMode: { kind: 'budget_optimal' },
        enableRag: true,
      },
      environment: buildEnvironmentFingerprint(this.config),
      createdAt: pickIso(raw.createdAt) ?? new Date(0).toISOString(),
    });
    if (fallback.success) return fallback.data;
    throw firstAttempt.error;
  }

  private async loadTaskMetaTolerant(taskId: string): Promise<TaskMeta> {
    try {
      const meta = await this.workspaceManager.loadTaskMeta(taskId);
      if (meta.config.executionMode === 'mesh') return meta;
      const layout = this.workspaceManager.getLayout(taskId);
      const raw = asPlainRecord(JSON.parse(await fs.readFile(layout.taskMetaFile, 'utf8')));
      return raw
        ? this.normalizeLegacyTaskMeta(taskId, raw)
        : { ...meta, config: { ...meta.config, executionMode: 'mesh' } };
    } catch (err) {
      const layout = this.workspaceManager.getLayout(taskId);
      let raw: Record<string, unknown> | undefined;
      try {
        raw = asPlainRecord(JSON.parse(await fs.readFile(layout.taskMetaFile, 'utf8')));
      } catch {
        raw = undefined;
      }
      if (!raw) throw err;
      return this.normalizeLegacyTaskMeta(taskId, raw);
    }
  }

  private async loadCheckpointTolerant(taskId: string, meta: TaskMeta): Promise<TaskCheckpoint> {
    try {
      return await this.workspaceManager.loadCheckpoint(taskId);
    } catch {
      return this.createInitialCheckpoint(taskId, meta.createdAt);
    }
  }

  /** Project every task directory into a `task.list` row (see `readTaskSummary` for skips). */
  private async listAllTasksSafe(): Promise<TaskSummary[]> {
    const tasksDir = path.join(this.config.homeDir, 'tasks');
    let entries;
    try {
      entries = await fs.readdir(tasksDir, { withFileTypes: true });
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const summaries: TaskSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const summary = await this.readTaskSummary(entry.name);
      if (summary !== undefined) {
        summaries.push(summary);
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  /**
   * Build one `task.list` row from `task.json` + `checkpoint.json`, tolerating historical
   * task metadata shapes as well as transient atomic-rename read collisions on Windows.
   */
  private async readTaskSummary(taskId: string): Promise<TaskSummary | undefined> {
    const attempts = 3;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        let meta: TaskMeta | undefined;
        try {
          meta = await this.workspaceManager.loadTaskMeta(taskId);
          if (meta.config.executionMode !== 'mesh') {
            const layout = this.workspaceManager.getLayout(taskId);
            const raw = asPlainRecord(
              JSON.parse(await fs.readFile(layout.taskMetaFile, 'utf8')),
            );
            meta = raw
              ? this.normalizeLegacyTaskMeta(taskId, raw)
              : { ...meta, config: { ...meta.config, executionMode: 'mesh' } };
          }
        } catch (err) {
          if (isErrnoException(err) && err.code === 'ENOENT') {
            return undefined;
          }
          const layout = this.workspaceManager.getLayout(taskId);
          let raw: Record<string, unknown> | undefined;
          try {
            raw = asPlainRecord(JSON.parse(await fs.readFile(layout.taskMetaFile, 'utf8')));
          } catch {
            raw = undefined;
          }
          if (!raw) return undefined;
          meta = this.normalizeLegacyTaskMeta(taskId, raw);
        }

        let checkpoint: TaskCheckpoint | undefined;
        try {
          checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
        } catch (err) {
          if (isErrnoException(err) && TASK_SUMMARY_TRANSIENT_READ_CODES.has(err.code ?? '')) {
            throw err;
          }
          checkpoint = undefined;
        }
        const createdAt = meta.createdAt;
        const updatedAt = checkpoint?.updatedAt ?? createdAt;
        const deliveryProjection =
          checkpoint?.state !== 'S7_DELIVERED'
            ? await this.readDeliveryReportProjection(taskId)
            : undefined;
        const projectedState =
          deliveryProjection !== undefined
            ? 'S7_DELIVERED'
            : (checkpoint?.state ?? 'S1_SPEC_DESIGNING');
        const bestCandidate =
          checkpoint?.bestCandidate ?? deliveryProjection?.bestCandidate;
        return {
          taskId: meta.taskId,
          operatorName: meta.operatorName,
          state: projectedState,
          stageRevision: checkpoint?.stageRevision ?? 0,
          executionMode: meta.config.executionMode,
          meshTemplate: meta.config.meshTemplate,
          kernelLanguage: meta.config.kernelLanguage,
          isActive: this.isTaskActive(taskId),
          budgetUsage: checkpoint?.budgetUsage ?? {
            evalsUsed: 0,
            wallClockElapsedMs: 0,
            branchesCreated: 0,
          },
          budgetLimit: meta.config.budgetLimit,
          ...(bestCandidate ? { bestCandidate } : {}),
          ...(meta.config.workspaceDir ? { workspaceDir: meta.config.workspaceDir } : {}),
          createdAt,
          updatedAt,
        };
      } catch (err) {
        const transient =
          isErrnoException(err) && TASK_SUMMARY_TRANSIENT_READ_CODES.has(err.code ?? '');
        if (!transient || attempt === attempts) {
          return undefined;
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 15));
      }
    }
    return undefined;
  }

  private async readDeliveryReportProjection(
    taskId: string,
  ): Promise<{ bestCandidate?: BestCandidatePointer } | undefined> {
    try {
      const layout = this.workspaceManager.getLayout(taskId);
      const reportPath = path.join(layout.deliveryDir, VERIFICATION_REPORT_FILENAME);
      const raw = await fs.readFile(reportPath, 'utf8');
      const report = asPlainRecord(JSON.parse(raw));
      if (!report) return undefined;
      const candidateId =
        typeof report.candidateId === 'string' && report.candidateId.trim().length > 0
          ? report.candidateId.trim()
          : undefined;
      if (!candidateId) return undefined;
      let bestCandidate: BestCandidatePointer | undefined;
      const candidate = asPlainRecord(report.candidate);
      if (candidate) {
        const medianLatencyUs =
          typeof candidate.medianLatencyUs === 'number' &&
          Number.isFinite(candidate.medianLatencyUs) &&
          candidate.medianLatencyUs > 0
            ? candidate.medianLatencyUs
            : undefined;
        const speedupVsBase =
          typeof candidate.speedupVsBase === 'number' &&
          Number.isFinite(candidate.speedupVsBase) &&
          candidate.speedupVsBase > 0
            ? candidate.speedupVsBase
            : undefined;
        if (medianLatencyUs !== undefined) {
          const branchId =
            typeof candidate.branchId === 'string' && candidate.branchId.trim().length > 0
              ? candidate.branchId
              : candidateId;
          const parsed = BestCandidatePointerSchema.safeParse({
            candidateId,
            branchId,
            candidateRef: candidateId,
            metrics: {
              accuracyPassed: true,
              sanitizerZeroError: true,
              medianLatencyUs,
              ...(speedupVsBase !== undefined ? { speedupVsBase } : {}),
            },
          });
          if (parsed.success) bestCandidate = parsed.data;
        }
      }
      return bestCandidate ? { bestCandidate } : {};
    } catch {
      return undefined;
    }
  }

  private toBestCandidatePointer(
    candidate: MeshCandidateRecord | undefined,
  ): BestCandidatePointer | undefined {
    if (!candidate) return undefined;
    const medianLatencyUs = candidate.medianLatencyUs;
    if (
      medianLatencyUs === undefined ||
      !Number.isFinite(medianLatencyUs) ||
      medianLatencyUs <= 0
    ) {
      return undefined;
    }
    const speedupVsBase =
      candidate.speedupVsBase !== undefined &&
      Number.isFinite(candidate.speedupVsBase) &&
      candidate.speedupVsBase > 0
        ? candidate.speedupVsBase
        : undefined;
    const parsed = BestCandidatePointerSchema.safeParse({
      candidateId: candidate.candidateId,
      branchId: candidate.branchId,
      candidateRef: candidate.candidateId,
      metrics: {
        accuracyPassed: candidate.verifyOk === true,
        sanitizerZeroError: candidate.verifyOk === true,
        medianLatencyUs,
        ...(speedupVsBase !== undefined ? { speedupVsBase } : {}),
      },
    });
    return parsed.success ? parsed.data : undefined;
  }

  private syncCheckpointFromMeshLifecycle(
    taskId: string,
    meta: TaskMeta,
    update: OperatorLifecycleUpdate,
  ): Promise<void> {
    const prev = this.checkpointSyncQueues.get(taskId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        const current = await this.loadCheckpointTolerant(taskId, meta);
        const nextState: TaskCheckpoint['state'] =
          current.state === 'S7_DELIVERED' && update.state === 'S3_SELF_ITERATING'
            ? 'S7_DELIVERED'
            : update.state;
        const pointer = this.toBestCandidatePointer(update.bestCandidate);
        const nextCheckpoint: TaskCheckpoint = {
          ...current,
          state: nextState,
          ...(update.frozenManifestSha256 !== undefined
            ? { frozenManifestSha256: update.frozenManifestSha256 }
            : {}),
          ...(pointer ? { bestCandidate: pointer } : {}),
          updatedAt: update.updatedAt ?? new Date().toISOString(),
        };
        await this.workspaceManager.saveCheckpoint(taskId, nextCheckpoint);
      })
      .catch(() => undefined);
    this.checkpointSyncQueues.set(taskId, next);
    return next;
  }

  /** Lightweight projection of frozen/spec_contract.json for the desktop overview panel. */
  private async readSpecDetail(projectId: string): Promise<MeshSpecDetail | undefined> {
    try {
      const layout = this.workspaceManager.getLayout(projectId);
      const contractRaw = await fs.readFile(path.join(layout.frozenDir, 'spec_contract.json'), 'utf8');
      const contract = FrozenSpecContractSchema.parse(JSON.parse(contractRaw));
      const testShapes: string[] = [];
      try {
        const casesRaw = await fs.readFile(
          path.join(layout.frozenDir, contract.frozenFiles.testCasesRelPath),
          'utf8',
        );
        const seen = new Set<string>();
        for (const entry of buildCaseManifest(JSON.parse(casesRaw), contract).cases) {
          const shape = entry.outputs[0]?.shape ?? entry.inputs[0]?.shape;
          if (!shape || shape.length === 0) continue;
          const label = `[${shape.join(', ')}]`;
          if (!seen.has(label)) {
            seen.add(label);
            testShapes.push(label);
          }
        }
      } catch {
        // Test case shapes are optional detail; keep contract shapes when unreadable.
      }
      return {
        mathSpec: contract.mathSpec,
        inputs: contract.inputs.map((input) => ({
          name: input.name,
          dtype: input.dtype,
          targetShapes: input.targetShapes.map((shape) => [...shape]),
        })),
        outputs: contract.outputs.map((output) => ({
          name: output.name,
          dtype: output.dtype,
          targetShapes: output.targetShapes.map((shape) => [...shape]),
        })),
        testShapes,
      };
    } catch {
      return undefined;
    }
  }

  private schedulePersistTaskSessions(taskId: string): void {
    const prev = this.sessionPersistQueues.get(taskId) ?? Promise.resolve();
    const next = prev
      .then(() => this.sessionStore.persistTaskSessions(taskId, this.sessionRegistry.listByTask(taskId)))
      .catch(() => undefined);
    this.sessionPersistQueues.set(taskId, next);
  }

  private async persistTaskSessionsNow(taskId: string): Promise<void> {
    this.schedulePersistTaskSessions(taskId);
    await this.sessionPersistQueues.get(taskId);
  }

  private async appendAndBroadcastSessionEntry(
    input: AppendTranscriptInput,
  ): Promise<SessionTranscriptEntry> {
    const entry = await this.sessionStore.appendTranscriptEntry(input);
    this.broadcastNotification(NOTIFICATION_METHODS.SESSION_STREAM, {
      ...(input.taskId ? { taskId: input.taskId } : {}),
      dispatchId: input.dispatchId,
      role: input.role,
      entry,
    });
    return entry;
  }
  private async readOptionalJson<T>(
    filePath: string,
    schema: ZodType<T>,
  ): Promise<T | undefined> {
    try {
      return await readJsonFile(filePath, schema);
    } catch {
      return undefined;
    }
  }
}

export async function startDaemonServer(
  options: MultiOpsDaemonServerOptions & { host?: string; port?: number } = {},
): Promise<{ server: MultiOpsDaemonServer; address: DaemonListenAddress }> {
  const { host, port, ...serverOpts } = options;
  const server = new MultiOpsDaemonServer(serverOpts);
  const address = await server.start({ host, port });
  return { server, address };
}

export type { VerificationReport };
