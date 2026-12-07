import { spawnSync } from 'node:child_process';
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

describe('SSH remote directory snapshot lifecycle (recheck G5 #4)', () => {
  const elfSha = createHash('sha256').update(ELF).digest('hex');

  function buildExecutor(onRemote?: (remote: string) => void): SshCommandExecutor {
    return async (req) => {
      if (req.command === 'tar') {
        return { exitCode: 0, stdout: '', stdoutBuffer: TAR, stderr: '', durationMs: 1 };
      }
      const remote = req.args.at(-1) ?? '';
      onRemote?.(remote);
      if (remote.includes('__MULTIOPS_ARTIFACT_SHA__')) {
        return {
          exitCode: 0,
          stdout: '',
          stdoutBuffer: ELF,
          stderr: `__MULTIOPS_ARTIFACT_SHA__${elfSha}
`,
          durationMs: 1,
        };
      }
      if (remote.includes('sha256sum')) {
        return { exitCode: 0, stdout: `${elfSha}\n`, stderr: '', durationMs: 1 };
      }
      if (remote.includes('cat ') && remote.includes('libmultiops_op.so')) {
        return { exitCode: 0, stdout: '', stdoutBuffer: ELF, stderr: '', durationMs: 1 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
    };
  }

  it('replaces the remote source snapshot so deleted local files cannot survive', async () => {
    const workDir = await tempDir('multiops-ssh-snapshot-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    const oldPath = path.join(workDir, 'op_kernel', 'old.cpp');
    await fs.writeFile(oldPath, '// old\n', 'utf8');
    const remoteCommands: string[] = [];
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: buildExecutor((remote) => remoteCommands.push(remote)),
    });

    expect((await runner.build({ workDir, contract: contract() })).ok).toBe(true);
    await fs.rm(oldPath);
    await fs.writeFile(path.join(workDir, 'op_kernel', 'new.cpp'), '// new\n', 'utf8');
    remoteCommands.length = 0;
    expect((await runner.build({ workDir, contract: contract() })).ok).toBe(true);

    // The second publish must remove the previous remote tree before extracting the
    // fresh snapshot; a tar overlay would keep old.cpp and feed it to the compiler.
    expect(
      remoteCommands.some((cmd) => cmd.includes('rm -rf') && cmd.includes('tar -xf -')),
    ).toBe(true);
  });

  it('serializes two interleaved builds of the same worktree', async () => {
    const workDir = await tempDir('multiops-ssh-interleaved-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k\n', 'utf8');
    let active = 0;
    let maxActive = 0;
    const base = buildExecutor();
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: async (req) => {
        if (req.command === 'ssh') {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          try {
            return await base(req);
          } finally {
            active -= 1;
          }
        }
        return base(req);
      },
    });

    const [first, second] = await Promise.all([
      runner.build({ workDir, contract: contract() }),
      runner.build({ workDir, contract: contract() }),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(maxActive).toBe(1);
  });

  it('cleans .download temp files when publishing the artifact fails', async () => {
    const workDir = await tempDir('multiops-ssh-rename-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k\n', 'utf8');
    // A directory at the destination makes rename fail on every supported platform.
    await fs.mkdir(path.join(workDir, 'build', 'libmultiops_op.so'), { recursive: true });
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: buildExecutor(),
    });
    const result = await runner.build({ workDir, contract: contract() });
    expect(result.ok).toBe(false);
    const leftovers = (await fs.readdir(path.join(workDir, 'build'))).filter((name) =>
      name.includes('.download-'),
    );
    expect(leftovers).toEqual([]);
  });
});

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
      if (remote.includes('__MULTIOPS_ARTIFACT_SHA__')) {
        return {
          exitCode: 0,
          stdout: '',
          stdoutBuffer: ELF,
          stderr: `__MULTIOPS_ARTIFACT_SHA__${elfSha}\n`,
          durationMs: 1,
        };
      }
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

describe('SSH pre-connection retry bounds', () => {
  async function retryWorkDir(): Promise<string> {
    const workDir = await tempDir('multiops-ssh-retry-bound-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k\n', 'utf8');
    return workDir;
  }

  const preconnect = {
    exitCode: 255,
    stdout: '',
    stderr: 'ssh: connect to host fake-a5 port 22: Connection timed out',
    durationMs: 1,
  };

  it('exhausts retries within the remaining deadline and preserves the original error', async () => {
    const workDir = await retryWorkDir();
    let sshAttempts = 0;
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stdoutBuffer: TAR, stderr: '', durationMs: 1 };
        }
        sshAttempts += 1;
        return preconnect;
      },
    });
    const result = await runner.build({ workDir, timeoutMs: 2_500 });
    expect(result.ok).toBe(false);
    expect(result.failureSource).toBe('tool');
    expect(result.rawLog).toContain('Connection timed out');
    expect(sshAttempts).toBe(2); // 1s retry fits, 2s retry exceeds the remaining deadline
  }, 15_000);

  it('aborts during backoff without starting another SSH attempt', async () => {
    const workDir = await retryWorkDir();
    const controller = new AbortController();
    let sshAttempts = 0;
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stdoutBuffer: TAR, stderr: '', durationMs: 1 };
        }
        sshAttempts += 1;
        setTimeout(() => controller.abort('cancel during retry'), 100);
        return preconnect;
      },
    });
    await expect(
      runner.build({ workDir, timeoutMs: 10_000, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(sshAttempts).toBe(1);
  }, 15_000);
});

describe('merged script prerequisites and artifact protocol', () => {
  it('stops before cmake when the CANN env or remote directory is missing', async () => {
    const workDir = await tempDir('multiops-ssh-prelude-');
    const frozenDir = await tempDir('multiops-ssh-prelude-frozen-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k', 'utf8');
    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify({ cases: [{ caseId: 'c0', inputShapes: { x: [16], y: [16] } }] }),
      'utf8',
    );
    await fs.writeFile(
      path.join(frozenDir, 'golden_reference.py'),
      'def compute_golden(x, y): return x + y',
      'utf8',
    );
    await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), 'manifest', 'utf8');
    const commands: string[] = [];
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: TAR, durationMs: 1 };
        }
        commands.push(req.args.at(-1) ?? '');
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
      },
    });
    await runner.verifyAccuracyAndMemory({
      workDir,
      contract: contract(),
      frozenDirPath: frozenDir,
    }).catch(() => undefined);
    const phase = commands.find((command) => command.includes('__MULTIOPS_PHASE_CONFIGURE__'));
    expect(phase).toBeDefined();

    const binDir = await tempDir('multiops-ssh-prelude-bin-');
    const marker = path.join(binDir, 'cmake-called');
    const cmakeStub = path.join(binDir, 'cmake');
    await fs.writeFile(cmakeStub, `#!/usr/bin/env bash
echo called >> ${JSON.stringify(marker)}
exit 37
`, 'utf8');
    await fs.chmod(cmakeStub, 0o755);
    const res = spawnSync('bash', ['-c', phase!], {
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(res.status === 0).toBe(false);
    await expect(fs.access(marker)).rejects.toThrow();
  }, 30_000);

  async function artifactBuild(
    bytes: Buffer,
    stderrMarker: boolean,
    declaredSha = createHash('sha256').update(bytes).digest('hex'),
  ) {
    const workDir = await tempDir('multiops-ssh-artifact-protocol-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k', 'utf8');
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: TAR, durationMs: 1 };
        }
        const cmd = req.args.at(-1) ?? '';
        if (cmd.includes('__MULTIOPS_ARTIFACT_SHA__')) {
          return {
            exitCode: 0,
            stdout: '',
            stdoutBuffer: bytes,
            stderr: stderrMarker ? `__MULTIOPS_ARTIFACT_SHA__${declaredSha}
` : '',
            durationMs: 1,
          };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
      },
    });
    return runner.build({ workDir });
  }

  it('accepts a matching SHA only for a real ELF payload', async () => {
    const result = await artifactBuild(ELF, true);
    expect(result.ok).toBe(true);
  });

  it('rejects a matching SHA when the payload is not ELF', async () => {
    const result = await artifactBuild(Buffer.from('not-an-elf-library'), true);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'ARTIFACT_PULL_FAILED')).toBe(true);
  });

  it('rejects a payload without the remote SHA marker', async () => {
    const result = await artifactBuild(ELF, false);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'ARTIFACT_PULL_FAILED')).toBe(true);
  });
});

describe('operation deadline', () => {
  it('shares one absolute deadline across tar and SSH stages', async () => {
    const workDir = await tempDir('multiops-ssh-deadline-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k', 'utf8');
    const started = Date.now();
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: async (req) => {
        await new Promise((resolve) => setTimeout(resolve, 65));
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: TAR, durationMs: 65 };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 65 };
      },
    });
    const result = await runner.build({ workDir, timeoutMs: 100 });
    expect(result.ok).toBe(false);
    expect(result.failureSource).toBe('tool');
    expect(Date.now() - started).toBeLessThan(600);
  }, 15_000);
});

describe('shared compiler diagnostic attribution', () => {
  it('classifies a missing kernel_operator.h header in an ordinary build as tool', async () => {
    const workDir = await tempDir('multiops-ssh-ordinary-sdk-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'softmax_kernel.cpp'), '// k', 'utf8');
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: TAR, durationMs: 1 };
        }
        if (!(req.args.at(-1) ?? '').includes('cmake')) {
          return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
        }
        return {
          exitCode: 1,
          stdout: '',
          stderr:
            "op_kernel/softmax_kernel.cpp:20:10: fatal error: 'kernel_operator.h' file not found",
          durationMs: 1,
        };
      },
    });
    const result = await runner.build({ workDir });
    expect(result.ok).toBe(false);
    expect(result.failureSource).toBe('tool');
    expect(result.toolFailure?.phase).toBe('build');
  });

  it('classifies a missing candidate project header as a candidate compile failure', async () => {
    const workDir = await tempDir('multiops-ssh-ordinary-project-header-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'softmax_kernel.cpp'), '// k', 'utf8');
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: TAR, durationMs: 1 };
        }
        if (!(req.args.at(-1) ?? '').includes('cmake')) {
          return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
        }
        return {
          exitCode: 1,
          stdout: '',
          stderr:
            "op_kernel/softmax_kernel.cpp:20:10: fatal error: 'my_generated_tiling.h' file not found",
          durationMs: 1,
        };
      },
    });
    const result = await runner.build({ workDir });
    expect(result.ok).toBe(false);
    expect(result.failureSource).toBe('candidate');
    expect(result.toolFailure).toBeUndefined();
  });

});

describe('default operation deadline', () => {
  it('uses the 300s default and refuses a fourth stage after tar + two SSH steps', async () => {
    const workDir = await tempDir('multiops-ssh-default-deadline-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k', 'utf8');
    let fakeNow = 0;
    let sshCalls = 0;
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      now: () => fakeNow,
      commandExecutor: async (req) => {
        fakeNow += 100_000;
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: TAR, durationMs: 100_000 };
        }
        sshCalls += 1;
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 100_000 };
      },
    });
    const result = await runner.build({ workDir });
    expect(result.ok).toBe(false);
    expect(result.failureSource).toBe('tool');
    expect(fakeNow).toBeLessThanOrEqual(300_000);
    expect(sshCalls).toBe(2);
  }, 15_000);

});
