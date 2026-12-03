#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  MultiOpsDaemonServer,
  RPC_METHODS,
  saveDaemonConfig,
  startDaemonServer,
} from '@multiops/daemon';

const REAL_A5_HOME =
  process.env.MULTIOPS_A5_HOME ??
  process.env.MULTIOPS_HOME ??
  '~/.multiops';

const SSH_TARGET = process.env.MULTIOPS_SSH_TARGET ?? '';
const NPU_DEVICE_ID = Number(process.env.MULTIOPS_NPU_DEVICE_ID ?? '0');
const ROLE_PRESET_MODE = (process.env.MULTIOPS_ROLE_PRESET ?? 'codex-exec').trim().toLowerCase();
const USE_CLAUDE_LEAD =
  ROLE_PRESET_MODE === 'hetero' ||
  ROLE_PRESET_MODE === 'claude+codex' ||
  ROLE_PRESET_MODE === 'claude-code';

const LEAD_PRESET = USE_CLAUDE_LEAD ? 'claude-code' : 'codex-exec';
const LEAD_DRIVER = USE_CLAUDE_LEAD ? 'stream-json' : 'jsonl-cli';
const LEAD_PREFIX = USE_CLAUDE_LEAD ? 'claude' : 'codex';

const ROLE_BINDINGS = [
  {
    role: 'coordinator',
    instanceId: `${LEAD_PREFIX}-coordinator`,
    presetId: LEAD_PRESET,
    protocolDriver: LEAD_DRIVER,
  },
  {
    role: 'stage1_design',
    instanceId: `${LEAD_PREFIX}-stage1`,
    presetId: LEAD_PRESET,
    protocolDriver: LEAD_DRIVER,
  },
  {
    role: 'stage2_leader',
    instanceId: `${LEAD_PREFIX}-leader`,
    presetId: LEAD_PRESET,
    protocolDriver: LEAD_DRIVER,
  },
  {
    role: 'stage2_subagent',
    instanceId: `${LEAD_PREFIX}-subagent`,
    presetId: LEAD_PRESET,
    protocolDriver: LEAD_DRIVER,
  },
  {
    role: 'stage3_verify',
    instanceId: 'codex-stage3',
    presetId: 'codex-exec',
    protocolDriver: 'jsonl-cli',
  },
];

const BUDGET_LIMIT = {
  maxEvals: 16,
  maxWallClockMs: 3_600_000,
  maxBranchesK: 2,
};

const CODEX_MEDIUM_PROFILE = {
  profileId: 'codex-exec',
  displayName: 'OpenAI Codex CLI (Exec JSONL, Medium Reasoning)',
  protocolDriver: 'jsonl-cli',
  executable: 'codex',
  fixedArgs: [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--dangerously-bypass-approvals-and-sandbox',
    '-c',
    'model_reasoning_effort=medium',
  ],
  blockedArgs: ['exec', '--json'],
  modelFlag: '--model',
  briefDelivery: {
    mode: 'workspace-file',
    filename: 'AGENTS.md',
    markerId: 'multiops-brief',
  },
  mcpInjection: {
    mode: 'home-config-toml',
    flag: '-c',
    homeEnvVar: 'CODEX_HOME',
  },
  resumeStrategy: {
    mode: 'none',
  },
  dialectId: 'default',
};

function logSection(title) {
  process.stdout.write(`\n==================== ${title} ====================\n`);
}

function logEvent(envelope) {
  const ts = envelope.timestamp.slice(11, 19);
  if (envelope.type === 'agent.event') {
    const p = envelope.payload;
    if (p?.event?.type === 'tool.started') {
      process.stdout.write(
        `[${ts}] #${envelope.seq} [${p.role}] tool.started ${p.event.toolName}\n`,
      );
    } else if (p?.event?.type === 'session.started') {
      process.stdout.write(
        `[${ts}] #${envelope.seq} [${p.role}] session.started providerSessionId=${p.event.providerSessionId}\n`,
      );
    }
    return;
  }
  if (envelope.type === 'state.transitioned') {
    const p = envelope.payload;
    process.stdout.write(
      `[${ts}] #${envelope.seq} STATE ${p.from} -> ${p.to}${p.reason ? ` (${p.reason})` : ''}\n`,
    );
    return;
  }
  if (envelope.type === 'stage2.domain') {
    const p = envelope.payload;
    if (p.kind === 'candidate.committed') {
      const m = p.metrics ?? {};
      process.stdout.write(
        `[${ts}] #${envelope.seq} STAGE2 candidate.committed ${p.branchId} ${p.candidateRef} lat=${m.medianLatencyUs ?? 'n/a'}us speedup=${m.speedupVsBase?.toFixed?.(3) ?? 'n/a'}x gain=${m.gainVsFirst?.toFixed?.(3) ?? 'n/a'}x eta=${m.etaHw?.toFixed?.(4) ?? 'n/a'}\n`,
      );
    } else if (p.kind === 'profiling.collected') {
      const s = p.summary ?? {};
      process.stdout.write(
        `[${ts}] #${envelope.seq} STAGE2 profiling.collected ${p.branchId} lat=${s.medianLatencyUs}us bottleneck=${s.primaryBottleneck} vec=${s.vectorUtil} mte=${s.mteRatio} bubble=${s.bubbleRatio}\n`,
      );
    } else {
      process.stdout.write(`[${ts}] #${envelope.seq} STAGE2 ${p.kind} (${p.branchId ?? ''})\n`);
    }
    return;
  }
  if (envelope.type === 'stage3.gate_result') {
    const p = envelope.payload;
    process.stdout.write(
      `[${ts}] #${envelope.seq} STAGE3 attempt=${p.attempt} passed=${p.passed}${p.rejectionDiagnostic ? ` failedGates=${p.rejectionDiagnostic.failedGates.join(',')}` : ''}\n`,
    );
    return;
  }
  if (envelope.type === 'coordinator.briefing') {
    const b = envelope.payload;
    process.stdout.write(
      `[${ts}] #${envelope.seq} COORDINATOR [${b.kind}/${b.generatedBy}] ${b.headline}\n`,
    );
    return;
  }
  if (envelope.type === 'error.recorded') {
    process.stdout.write(
      `[${ts}] #${envelope.seq} ERROR ${JSON.stringify(envelope.payload)}\n`,
    );
    return;
  }
  process.stdout.write(`[${ts}] #${envelope.seq} ${envelope.type}\n`);
}

function parseCliArgs(argv) {
  const options = { suite: undefined, out: undefined, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') options.dryRun = true;
    else if (token === '--help' || token === '-h') options.help = true;
    else if (token === '--suite') options.suite = argv[++i];
    else if (token.startsWith('--suite=')) options.suite = token.slice('--suite='.length);
    else if (token === '--out') options.out = argv[++i];
    else if (token.startsWith('--out=')) options.out = token.slice('--out='.length);
    else throw new Error(`Unknown argument: ${token}`);
  }
  return options;
}

async function loadSuiteFile(suitePath) {
  const raw = JSON.parse(await fs.readFile(path.resolve(suitePath), 'utf8'));
  const tasks = Array.isArray(raw) ? raw : raw?.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('Suite must contain a non-empty tasks array');
  }
  for (const task of tasks) {
    if (typeof task?.operatorName !== 'string' || task.operatorName.trim().length === 0) {
      throw new Error('Every suite task requires operatorName');
    }
  }
  return {
    suiteName: typeof raw?.suiteName === 'string' ? raw.suiteName : 'MultiOps-A5-Suite',
    description: typeof raw?.description === 'string' ? raw.description : undefined,
    tasks,
    sourcePath: path.resolve(suitePath),
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/run-a5-real-e2e.mjs --suite <path> --out <path> [--dry-run]\n',
    );
    return;
  }
  if (opts.suite === undefined || opts.out === undefined) {
    throw new Error('Both --suite and --out are required (use --dry-run for local planning)');
  }
  const suite = await loadSuiteFile(opts.suite);
  if (opts.dryRun) {
    const plan = {
      schemaVersion: '1.0',
      mode: 'dry-run',
      suiteName: suite.suiteName,
      sourcePath: suite.sourcePath,
      taskCount: suite.tasks.length,
      tasks: suite.tasks.map((task) => ({
        taskId: task.taskId,
        operatorName: task.operatorName,
        initialInputs: task.initialInputs,
        budgetLimit: task.budgetLimit,
      })),
      sshTargetProvided: SSH_TARGET.length > 0,
      externalConnections: 0,
      generatedAt: new Date().toISOString(),
    };
    const outPath = path.resolve(opts.out);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${JSON.stringify(plan, null, 2)}
`, 'utf8');
    process.stdout.write(
      `[dry-run] ${suite.tasks.length} operators planned -> ${outPath}
`,
    );
    return;
  }
  if (SSH_TARGET.length === 0) {
    throw new Error('MULTIOPS_SSH_TARGET is required for real A5 execution');
  }
  const startedAt = Date.now();
  logSection('0. Preparing Clean Real A5 Workspace');
  await fs.rm(REAL_A5_HOME, { recursive: true, force: true });
  await fs.mkdir(REAL_A5_HOME, { recursive: true });

  const config = {
    homeDir: REAL_A5_HOME,
    host: '127.0.0.1',
    port: 0,
    toolchainMode: 'ssh-cann',
    sshCannOptions: {
      sshTarget: SSH_TARGET,
      defaultDeviceId: String(NPU_DEVICE_ID),
      npuArch: 'dav-3510',
      socVersion: 'Ascend950DT_9582',
    },
    npuDeviceIds: [NPU_DEVICE_ID],
    demoMode: false,
    demoStepDelayMs: 0,
    customProfiles: [CODEX_MEDIUM_PROFILE],
    defaultRoleBindings: ROLE_BINDINGS,
    defaultBudgetLimit: BUDGET_LIMIT,
  };

  const configPath = await saveDaemonConfig(config);
  process.stdout.write(`Saved daemon config: ${configPath}\n`);

  const { server, address } = await startDaemonServer({ config });
  process.stdout.write(
    `Daemon started: http=${address.httpUrl} ws=${address.wsUrl} mcpRelay=${address.mcpRelayUrl}\n`,
  );

  let unsub = () => {};
  try {
    const taskId = `task-a5-rmsnorm-${Date.now().toString(36)}`;
    logSection(`1. Creating Task ${taskId}`);

    const requirementPrompt = [
      'Implement and optimize an Ascend C FP16 RmsNorm operator targeting Ascend950DT (dav-3510, CANN 9.3.0):',
      '  y = x * rsqrt(mean(x^2, axis=-1) + eps) * weight, with eps = 1e-6, axis = -1.',
      'Required test shapes: [128, 4096] (standard aligned), [33, 4099] (non-divisible tail rows & cols), and [1, 32] (small boundary).',
      'Optimization objectives on Ascend950DT (dav-3510):',
      '1) Maximize multi-core AI Vector Core parallelism via GetBlockIdx/GetBlockNum (scale blockDim beyond the naive 8-core launch up to available rows / 32+ cores);',
      '2) Vectorized FP32 accumulation for variance & rsqrt to guarantee Double-Golden FP16 precision across aligned and non-divisible tail blocks;',
      '3) 32B-aligned DataCopy fast-path when cols % 16 == 0 combined with DataCopyPad tail support, plus TQue double buffering (BUFFER_NUM = 2) and multi-row UB tiling where beneficial to overlap MTE2/V/MTE3 and deliver significant real-hardware speedup over the initial baseline.',
    ].join('\n');

    await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt,
      initialInputs: [
        {
          name: 'x',
          dtype: 'FP16',
          format: 'ND',
          targetShapes: [
            [128, 4096],
            [33, 4099],
            [1, 32],
          ],
        },
        {
          name: 'weight',
          dtype: 'FP16',
          format: 'ND',
          targetShapes: [[4096], [4099], [32]],
        },
      ],
      stage2StrategyId: 'leader-subagent-dual-loop',
      roleBindings: ROLE_BINDINGS,
      budgetLimit: BUDGET_LIMIT,
      deliveryMode: { kind: 'budget_optimal' },
      enableRag: true,
      enableOuterLoop: true,
      stagnationWindowW: 2,
      strategyOptions: {
        enableOuterLoop: true,
        enableRag: true,
        stagnationWindowW: 2,
        minGainThreshold: 0.03,
        maxBranchesK: 2,
        localEvalQuotaPerRound: 1,
        maxTotalRounds: 3,
        leaderTimeoutMs: 180_000,
        subagentTimeoutMs: 240_000,
      },
    });

    unsub = await server.engine.subscribe(taskId, 0, (envelope) => {
      logEvent(envelope);
    });

    logSection(`2. Stage 1 Specification & Double-Golden Generation (${LEAD_PRESET})`);
    const s1 = await server.invokeMethod(RPC_METHODS.TASK_STAGE1_RUN, {
      taskId,
      timeoutMs: 180_000,
      maxAutoRepairRounds: 2,
    });
    process.stdout.write(
      `Stage 1 draft ready (roundsUsed=${s1.roundsUsed}, cases=${s1.draft.testCases.cases.length}): ${s1.draftPath}\n`,
    );

    logSection('3. Stage 1 Confirm & Freeze (SHA-256 Read-Only Seal)');
    const frozen = await server.invokeMethod(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId });
    process.stdout.write(
      `Frozen spec SHA-256: ${frozen.manifestSha256} -> state=${frozen.checkpoint.state}\n`,
    );

    logSection(`4. Stage 2 -> Stage 3 Real A5 Closed Loop (${LEAD_PRESET} + codex-exec + SSH CANN 9.3.0)`);
    await server.invokeMethod(RPC_METHODS.TASK_RUN, {
      taskId,
      warmupRuns: 5,
      repeatRuns: 20,
      buildTimeoutMs: 240_000,
      auditTimeoutMs: 180_000,
    });

    // Wait for background workflow completion
    let taskView;
    const deadlineMs = Date.now() + 3_700_000;
    while (Date.now() < deadlineMs) {
      taskView = await server.invokeMethod(RPC_METHODS.TASK_GET, { taskId });
      if (taskView.pendingAssistance?.length > 0) {
        throw new Error(
          `Task requested human assistance unexpectedly: ${JSON.stringify(taskView.pendingAssistance)}`,
        );
      }
      if (!taskView.isActive) {
        break;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (!taskView || taskView.isActive) {
      throw new Error('Timed out waiting for background Stage 2 -> Stage 3 task completion');
    }

    logSection(`5. Coordinator On-Demand Executive Q&A (${LEAD_PRESET})`);
    const qaRes = await server.invokeMethod(RPC_METHODS.COORDINATOR_REQUEST_BRIEFING, {
      taskId,
      question:
        '请基于真实 Ascend950DT NPU 0 遥测数据，总结本次 RmsNorm FP16 算子的初始与优化后时延、加速比、Gain_opt、η_hw、msprof 流水瓶颈改善情况，以及双标杆、mssanitizer 零异常与 Codex 独立跨模型审计结论。',
    });
    process.stdout.write(
      `Coordinator Q&A generatedBy=${qaRes.briefing.generatedBy}: ${qaRes.briefing.headline}\n`,
    );

    logSection('6. Collecting Final Real-Hardware Telemetry & Artifacts');
    const [branchesRes, deliveryRes, sessionsRes, briefingsRes, eventsRes, ragStats] =
      await Promise.all([
        server.invokeMethod(RPC_METHODS.TASK_STAGE2_BRANCHES, { taskId }),
        server.invokeMethod(RPC_METHODS.TASK_DELIVERY_INSPECT, { taskId }),
        server.invokeMethod(RPC_METHODS.SESSION_LIST, { taskId }),
        server.invokeMethod(RPC_METHODS.COORDINATOR_LIST_BRIEFINGS, { taskId }),
        server.invokeMethod(RPC_METHODS.TASK_EVENTS, { taskId, afterSeq: 0, limit: 500 }),
        server.invokeMethod(RPC_METHODS.RAG_STATS),
      ]);

    const allCandidates = [];
    for (const b of branchesRes.branches) {
      for (const c of b.candidates) {
        allCandidates.push({ branchId: b.branchId, ...c });
      }
    }

    let kernelDiff = null;
    if (allCandidates.length >= 2) {
      const firstCand = allCandidates[0];
      const bestRef = taskView.checkpoint.bestCandidate?.candidateRef ?? allCandidates.at(-1).candidateRef;
      if (firstCand.candidateRef !== bestRef) {
        kernelDiff = await server.invokeMethod(RPC_METHODS.TASK_STAGE2_DIFF, {
          taskId,
          baseRef: firstCand.candidateRef,
          targetRef: bestRef,
        });
      }
    }

    const summary = {
      elapsedMs: Date.now() - startedAt,
      realA5Home: REAL_A5_HOME,
      taskId,
      finalState: taskView.checkpoint.state,
      stageRevision: taskView.checkpoint.stageRevision,
      reworkAttempt: taskView.checkpoint.reworkAttempt,
      budgetUsage: taskView.checkpoint.budgetUsage,
      deliveryDir: deliveryRes.deliveryDir,
      deliveredFiles: deliveryRes.files?.map((f) => f.relPath) ?? [],
      verificationReport: deliveryRes.report ?? null,
      candidates: allCandidates,
      kernelDiff: kernelDiff
        ? {
            baseRef: kernelDiff.baseRef,
            targetRef: kernelDiff.targetRef,
            filesChanged: kernelDiff.filesChanged,
            insertions: kernelDiff.insertions,
            deletions: kernelDiff.deletions,
            patch: kernelDiff.patch,
          }
        : null,
      sessions: sessionsRes.sessions.map((s) => ({
        role: s.role,
        instanceId: s.instanceId,
        presetId: s.presetId,
        providerSessionId: s.providerSessionId,
        status: s.status,
        nativeResumeCommand: s.nativeResumeCommand,
      })),
      briefingsCount: briefingsRes.briefings.length,
      briefings: briefingsRes.briefings.map((b) => ({
        briefingId: b.briefingId,
        kind: b.kind,
        triggerState: b.triggerState,
        generatedBy: b.generatedBy,
        headline: b.headline,
      })),
      ragStats,
      eventCount: eventsRes.events.length,
    };

    const summaryOutPath = path.resolve(opts.out);
    await fs.mkdir(path.dirname(summaryOutPath), { recursive: true });
    await fs.writeFile(summaryOutPath, JSON.stringify(summary, null, 2), 'utf8');

    logSection('7. Real A5 E2E Summary');
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);

    if (taskView.checkpoint.state !== 'S7_DELIVERED') {
      process.stderr.write(
        `\n[FAIL] Expected S7_DELIVERED, got ${taskView.checkpoint.state}\n`,
      );
      process.exitCode = 1;
    } else {
      process.stdout.write(
        `\n[PASS] Real A5 E2E delivered successfully in ${(summary.elapsedMs / 1000).toFixed(1)}s!\n`,
      );
    }
  } finally {
    unsub();
    await server.close();
  }
}

main().catch((err) => {
  process.stderr.write(`\n[ERROR] ${err?.stack ?? String(err)}\n`);
  process.exitCode = 1;
});
