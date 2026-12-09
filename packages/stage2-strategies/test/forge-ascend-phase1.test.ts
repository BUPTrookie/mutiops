import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { FrozenSpecContract } from '@multiops/contracts';
import type { Stage2HostContext } from '@multiops/stage2-spi';
import { MockAscendToolchainRunner } from '@multiops/ascend-toolchain';
import { SealedArtifactStore } from '@multiops/workspace-manager';
import {
  ForgeAscendConfigSchema,
  buildForgeReadIsolation,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeHost(sealedDir: string): Stage2HostContext {
  return {
    frozenDirReadOnlyPath: '/task/frozen',
    workspace: {
      getSealedStoreDir: () => sealedDir,
    },
  } as unknown as Stage2HostContext;
}

describe('ForgeKernel phase 1 isolation', () => {
  it('defaults to source teacher mode and clean-slate generation', () => {
    expect(ForgeAscendConfigSchema.parse({})).toMatchObject({
      referenceMode: 'source',
      generationStartMode: 'clean-slate',
    });
  });

  it('never grants subagents read access to frozen/sealed references', () => {
    const config = ForgeAscendConfigSchema.parse({});
    const isolation = buildForgeReadIsolation(fakeHost('/task/stage2/sealed'), config, 'stage2_subagent');
    expect(isolation.readOnlyPaths).not.toContain('/task/frozen');
    expect(isolation.deniedReadPaths).toEqual([
      '/task/frozen',
      '/task/stage2/sealed',
    ]);
    expect(isolation.deniedGlobs).toEqual(
      expect.arrayContaining(['**/sealed/**', '**/ref_bin/**']),
    );
  });

  it('gives the teacher source access only in source mode and denies it in blackbox mode', () => {
    const sourceConfig = ForgeAscendConfigSchema.parse({ referenceMode: 'source' });
    const source = buildForgeReadIsolation(
      fakeHost('/task/stage2/sealed'),
      sourceConfig,
      'stage2_leader',
    );
    expect(source.readOnlyPaths).toEqual(['/task/frozen', '/task/stage2/sealed']);
    expect(source.deniedReadPaths).toBeUndefined();

    const blackboxConfig = ForgeAscendConfigSchema.parse({ referenceMode: 'blackbox' });
    const blackbox = buildForgeReadIsolation(
      fakeHost('/task/stage2/sealed'),
      blackboxConfig,
      'stage2_leader',
    );
    expect(blackbox.readOnlyPaths).toEqual([]);
    expect(blackbox.deniedReadPaths).toContain('/task/frozen');
    expect(blackbox.deniedReadPaths).toContain('/task/stage2/sealed');
  });

  it('runs sealed build -> seal -> inspect -> paired benchmark through the mock toolchain', async () => {
    const workDir = await tempDir('multiops-forge-phase1-work-');
    const stage2Dir = await tempDir('multiops-forge-phase1-stage2-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(
      path.join(workDir, 'op_kernel', 'softmax.cpp'),
      'extern "C" void softmax_kernel() {}\n',
      'utf8',
    );
    const runner = new MockAscendToolchainRunner();
    const initContract = {
      operatorName: 'Softmax',
    } as unknown as FrozenSpecContract;
    const init = await runner.initOperatorProject({
      workDir,
      contract: initContract,
      skeletonOnly: true,
    });
    expect(init.ok).toBe(true);
    const kernelSource = await fs.readFile(
      path.join(workDir, init.kernelSourceRelPath),
      'utf8',
    );
    expect(kernelSource).toContain('[PLACEHOLDER: m0_kernel_architecture]');

    const sealedBuild = await runner.buildSealedRelease({
      workDir,
      operatorName: 'Softmax',
    });
    expect(sealedBuild).toMatchObject({ ok: true, abiVersion: '2' });
    const soBytes = await fs.readFile(sealedBuild.soPath!);
    expect(crypto.createHash('sha256').update(soBytes).digest('hex')).toBe(
      sealedBuild.soSha256,
    );

    const store = new SealedArtifactStore(stage2Dir);
    const sealed = await store.writeSealedGeneration({
      genId: 'gen-0000',
      soBytes,
      abiVersion: sealedBuild.abiVersion!,
      entryPoint: sealedBuild.entryPoint!,
      socVersion: 'Ascend950DT_9582',
      npuArch: 'dav-3510',
      cannVersion: 'CANN 9.3.0',
      referenceLatencyUs: 12,
    });
    await expect(store.verifySealedIntegrity(sealed.genId)).resolves.toMatchObject({ ok: true });

    const inspection = await runner.inspectArtifact(sealed.soPath);
    expect(inspection).toMatchObject({
      verdict: 'ASM-OK',
      available: true,
      sourceLeakFree: true,
    });
    expect(inspection.kernelSymbols).toContain('mock_kernel');

    const contract = {
      taskId: 'task-forge-phase1',
      operatorName: 'Softmax',
      theoreticalCost: { ops: 1e6, minBytes: 1e5, dominantUnit: 'vector' },
      frozenFiles: {
        goldenScriptRelPath: 'golden_reference.py',
        testCasesRelPath: 'cases.json',
        manifestSha256: '0'.repeat(64),
      },
    } as unknown as FrozenSpecContract;
    const paired = await runner.benchmarkAgainstSealed(
      {
        workDir,
        contract,
        pPeakOpsPerSec: 1e12,
        bPeakBytesPerSec: 1e10,
      },
      sealed,
    );
    expect(paired.paired.order).toEqual(['ref', 'candidate', 'candidate', 'ref']);
    expect(paired.paired.refSamplesUs).toHaveLength(2);
    expect(paired.paired.candidateSamplesUs).toHaveLength(2);
    expect(paired.paired.refLatencyUs).toBe(12);
    expect(paired.paired.ratio).toBe(12 / paired.paired.candidateLatencyUs);
    expect(paired.paired.confirmed).toBe(true);
  });
});
