import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ACCURACY_POLICY_BY_DTYPE, type FrozenSpecContract } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SshRemoteCannToolchainRunner,
  type SshCommandExecutor,
  type SshExecRequest,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function contract(): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-ssh-binary',
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z = x + y',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16]] },
      { name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16]] },
    ],
    outputs: [{ name: 'z', dtype: 'FP16', format: 'ND', targetShapes: [[16]] }],
    attributes: {},
    theoreticalCost: { ops: 16, minBytes: 96, dominantUnit: 'vector' },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'manifest-fixture',
    },
  };
}

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x00, 0x00, 0xff]);
const TAR = Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x80, 0x7f]);

describe('SSH lifecycle binary transport', () => {
  it('streams tar/high-byte artifact payloads through buffers without text fallback', async () => {
    const workDir = await tempDir('multiops-ssh-binary-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k\n', 'utf8');
    const elfSha = createHash('sha256').update(ELF).digest('hex');
    const requests: SshExecRequest[] = [];
    let tarPayload: Buffer | string | undefined;
    const executor: SshCommandExecutor = async (req) => {
      requests.push(req);
      if (req.command === 'tar') {
        return {
          exitCode: 0,
          stdout: '',
          stdoutBuffer: TAR,
          stderr: '',
          durationMs: 1,
        };
      }
      if (req.command === 'cmake') {
        return { exitCode: 0, stdout: 'built', stderr: '', durationMs: 1 };
      }
      const remote = req.args.at(-1) ?? '';
      if (remote.includes('sha256sum')) {
        return { exitCode: 0, stdout: `${elfSha}\n`, stderr: '', durationMs: 1 };
      }
      if (remote.includes('cat ') && remote.includes('libmultiops_op.so')) {
        return { exitCode: 0, stdout: '', stdoutBuffer: ELF, stderr: '', durationMs: 1 };
      }
      if (remote.includes('tar -xf')) {
        tarPayload = req.stdin;
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
    };
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: executor,
    });
    const result = await runner.build({ workDir, contract: contract() });
    expect(result.ok).toBe(true);
    expect(tarPayload).toBeInstanceOf(Buffer);
    expect(tarPayload).toEqual(TAR);
    const downloaded = await fs.readFile(path.join(workDir, 'build', 'libmultiops_op.so'));
    expect(downloaded).toEqual(ELF);
    expect(requests.some((req) => req.command === 'tar')).toBe(true);
  });

  it('keeps the previous local artifact when the downloaded SHA does not match', async () => {
    const workDir = await tempDir('multiops-ssh-sha-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k\n', 'utf8');
    await fs.mkdir(path.join(workDir, 'build'), { recursive: true });
    const old = Buffer.from('OLD_ARTIFACT');
    await fs.writeFile(path.join(workDir, 'build', 'libmultiops_op.so'), old);
    const executor: SshCommandExecutor = async (req) => {
      if (req.command === 'tar') {
        return { exitCode: 0, stdout: '', stdoutBuffer: TAR, stderr: '', durationMs: 1 };
      }
      if (req.command === 'cmake') {
        return { exitCode: 0, stdout: 'built', stderr: '', durationMs: 1 };
      }
      const remote = req.args.at(-1) ?? '';
      if (remote.includes('sha256sum')) {
        return { exitCode: 0, stdout: `${'0'.repeat(64)}\n`, stderr: '', durationMs: 1 };
      }
      if (remote.includes('cat ') && remote.includes('libmultiops_op.so')) {
        return { exitCode: 0, stdout: '', stdoutBuffer: ELF, stderr: '', durationMs: 1 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
    };
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: executor,
    });
    const result = await runner.build({ workDir, contract: contract() });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'ARTIFACT_PULL_FAILED')).toBe(true);
    expect(await fs.readFile(path.join(workDir, 'build', 'libmultiops_op.so'))).toEqual(old);
  });
});
