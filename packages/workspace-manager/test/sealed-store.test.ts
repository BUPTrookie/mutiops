import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SealedArtifactStore, Stage2GitWorkspace } from '../src/index.js';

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

describe('SealedArtifactStore', () => {
  it('writes immutable generations, verifies SHA-256, detects tampering and chains index entries', async () => {
    const taskDir = await tempDir('multiops-sealed-');
    const stage2Dir = path.join(taskDir, 'stage2');
    const store = new SealedArtifactStore(stage2Dir);
    const so1 = Buffer.from('ELF64-HIIPU generation one', 'utf8');
    const sha1 = crypto.createHash('sha256').update(so1).digest('hex');

    const first = await store.writeSealedGeneration({
      genId: 'gen-0000',
      soBytes: so1,
      abiVersion: '2',
      entryPoint: 'softmax_fp16_kernel',
      socVersion: 'Ascend950DT_9582',
      npuArch: 'dav-3510',
      cannVersion: 'CANN 9.3.0',
      sourceFiles: { 'op_kernel/softmax.cpp': 'void softmax_kernel() {}' },
      disasmText: '0: 02004880 MOV X0, PARA_BASE',
      referenceLatencyUs: 10,
    });
    expect(first).toMatchObject({
      genId: 'gen-0000',
      soSha256: sha1,
      soBytes: so1.byteLength,
      disasmStatus: 'ASM-OK',
      referenceLatencyUs: 10,
    });
    expect(store.getSealedRootPath()).toBe(path.join(stage2Dir, 'sealed'));
    expect(store.getSealedRootPath()).not.toContain(`${path.sep}branches${path.sep}`);
    expect(
      await fs
        .stat(path.join(store.getSealedRootPath(), 'gen-0000', 'ref_bin', 'libmultiops_op.so'))
        .then((stat) => stat.isFile()),
    ).toBe(true);
    await expect(store.verifySealedIntegrity('gen-0000')).resolves.toMatchObject({
      ok: true,
      expectedSha256: sha1,
      actualSha256: sha1,
    });
    expect((await store.loadManifest('gen-0000'))?.sourceFiles).toEqual([
      'op_kernel/softmax.cpp',
    ]);

    const so2 = Buffer.from('ELF64-HIIPU generation two', 'utf8');
    await store.writeSealedGeneration({
      genId: 'gen-0001',
      soBytes: so2,
      abiVersion: '2',
      entryPoint: 'softmax_fp16_kernel',
      socVersion: 'Ascend950DT_9582',
      npuArch: 'dav-3510',
      cannVersion: 'CANN 9.3.0',
    });
    const generations = await store.listGenerations();
    expect(generations.map((entry) => entry.genId)).toEqual(['gen-0000', 'gen-0001']);
    expect((await store.getLatestSealed())?.genId).toBe('gen-0001');
    const index = JSON.parse(
      await fs.readFile(path.join(store.getSealedRootPath(), 'index.json'), 'utf8'),
    ) as { generations: Array<{ genId: string; previousManifestSha256?: string }> };
    expect(index.generations[1]?.genId).toBe('gen-0001');
    expect(index.generations[1]?.previousManifestSha256).toMatch(/^[0-9a-f]{64}$/);

    const soPath = path.join(
      store.getSealedRootPath(),
      'gen-0000',
      'ref_bin',
      'libmultiops_op.so',
    );
    await fs.chmod(soPath, 0o644).catch(() => undefined);
    await fs.writeFile(soPath, 'tampered', 'utf8');
    await expect(store.verifySealedIntegrity('gen-0000')).resolves.toMatchObject({
      ok: false,
      expectedSha256: sha1,
    });
  });

  it('reads archived sealed source snapshots with strict path validation, symlink guards and byte truncation', async () => {
    const taskDir = await tempDir('multiops-sealed-source-');
    const store = new SealedArtifactStore(path.join(taskDir, 'stage2'));
    await store.writeSealedGeneration({
      genId: 'gen-src',
      soBytes: Buffer.from('ELF64-src-gen', 'utf8'),
      abiVersion: '2',
      entryPoint: 'vector_add_kernel',
      socVersion: 'Ascend950DT_9582',
      npuArch: 'dav-3510',
      cannVersion: 'CANN 9.3.0',
      sourceFiles: {
        'op_kernel/kernel.cpp': '0123456789',
        'op_host/tiling.h': 'abcdefghij',
      },
      referenceLatencyUs: 12.5,
    });

    const all = await store.readSealedSourceFiles('gen-src');
    expect(all).toEqual({
      genId: 'gen-src',
      files: ['op_host/tiling.h', 'op_kernel/kernel.cpp'],
      contents: {
        'op_host/tiling.h': 'abcdefghij',
        'op_kernel/kernel.cpp': '0123456789',
      },
      truncated: false,
    });
    const single = await store.readSealedSourceFiles('gen-src', {
      paths: ['op_kernel/kernel.cpp'],
    });
    expect(single.files).toEqual(['op_kernel/kernel.cpp']);
    expect(single.contents).toEqual({ 'op_kernel/kernel.cpp': '0123456789' });

    await expect(
      store.readSealedSourceFiles('gen-src', { paths: ['../index.json'] }),
    ).rejects.toThrow(/Invalid sealed source path/);
    await expect(
      store.readSealedSourceFiles('gen-src', { paths: ['/etc/passwd'] }),
    ).rejects.toThrow(/Invalid sealed source path/);
    await expect(
      store.readSealedSourceFiles('gen-src', { paths: ['C:\\Windows\\win.ini'] }),
    ).rejects.toThrow(/Invalid sealed source path/);
    await expect(store.readSealedSourceFiles('../gen-src')).rejects.toThrow(
      /Invalid sealed generation id/,
    );

    const truncated = await store.readSealedSourceFiles('gen-src', {
      maxBytesPerFile: 5,
      maxTotalBytes: 8,
    });
    expect(truncated.truncated).toBe(true);
    expect(Object.values(truncated.contents).every((entry) => entry.length <= 5)).toBe(true);
    expect(Object.values(truncated.contents).join('').length).toBeLessThanOrEqual(8);

    const missing = await store.readSealedSourceFiles('gen-missing');
    expect(missing).toEqual({
      genId: 'gen-missing',
      files: [],
      contents: {},
      truncated: false,
    });

    const outsideDir = await tempDir('multiops-sealed-outside-');
    const outsideFile = path.join(outsideDir, 'secret.cpp');
    await fs.writeFile(outsideFile, 'golden_reference\n', 'utf8');
    try {
      await fs.symlink(
        outsideFile,
        path.join(store.getGenerationDir('gen-src'), 'src', 'escape.cpp'),
        'file',
      );
      const guarded = await store.readSealedSourceFiles('gen-src');
      expect(guarded.files).not.toContain('escape.cpp');
      expect(guarded.contents).not.toHaveProperty('escape.cpp');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOSYS') throw err;
    }
  });
});

describe('clean-slate branches and artifact-free candidate commits', () => {
  it('creates a branch from an empty root and excludes build artifacts from candidate commits', async () => {
    const root = await tempDir('multiops-clean-slate-');
    const repoDir = path.join(root, 'repo.git');
    const branchesDir = path.join(root, 'branches');
    const workspace = new Stage2GitWorkspace(repoDir, branchesDir);
    await workspace.initRepo();

    const legacy = await workspace.createBranch('arch-legacy');
    await fs.writeFile(
      path.join(legacy.worktreePath, 'legacy_kernel.cpp'),
      'int legacy = 1;\n',
      'utf8',
    );
    const legacySnapshot = await workspace.commitCandidate('arch-legacy', {
      candidateId: 'cand-legacy',
      summary: 'legacy candidate',
    });

    const clean = await workspace.createBranch('arch-clean', legacySnapshot.candidateRef, {
      cleanSlate: true,
    });
    await expect(fs.access(path.join(clean.worktreePath, 'legacy_kernel.cpp'))).rejects.toThrow();

    await fs.mkdir(path.join(clean.worktreePath, 'op_kernel'), { recursive: true });
    await fs.writeFile(
      path.join(clean.worktreePath, 'op_kernel', 'rms_norm.cpp'),
      'void rms_norm_kernel() {}\n',
      'utf8',
    );
    await fs.mkdir(path.join(clean.worktreePath, 'build'), { recursive: true });
    await fs.writeFile(
      path.join(clean.worktreePath, 'build', 'libmultiops_op.so'),
      'binary',
      'utf8',
    );
    await fs.writeFile(path.join(clean.worktreePath, 'stale.o'), 'object', 'utf8');
    const snapshot = await workspace.commitCandidate('arch-clean', {
      candidateId: 'cand-clean',
      summary: 'clean candidate',
    });

    const exportDir = await tempDir('multiops-clean-export-');
    await workspace.checkoutCandidateToCleanDir(snapshot.candidateRef, exportDir);
    await expect(
      fs.access(path.join(exportDir, 'op_kernel', 'rms_norm.cpp')),
    ).resolves.toBeUndefined();
    await expect(fs.access(path.join(exportDir, 'legacy_kernel.cpp'))).rejects.toThrow();
    await expect(fs.access(path.join(exportDir, 'build', 'libmultiops_op.so'))).rejects.toThrow();
    await expect(fs.access(path.join(exportDir, 'stale.o'))).rejects.toThrow();
  });
});
