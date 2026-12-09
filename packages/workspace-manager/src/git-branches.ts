import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const CANDIDATE_REF_PREFIX = 'refs/multiops/candidates/';

export interface InitRepoResult {
  repoDir: string;
  branchesDir: string;
  initialCommitSha: string;
}

export interface BranchWorkspaceHandle {
  branchId: string;
  worktreePath: string;
  branchName: string;
  headCommitSha: string;
  baseCandidateRef?: string;
}

export type CandidateTags = readonly string[] | Record<string, string>;

export interface CreateBranchOptions {
  /** Create the worktree from the repository's empty root commit, ignoring fromCandidateRef. */
  cleanSlate?: boolean;
}

export interface CandidateCommitMeta {
  candidateId: string;
  summary: string;
  tags?: CandidateTags;
  /** Stable operation id recorded in the commit trailer for crash recovery. */
  operationId?: string;
}

export interface CandidateSnapshot {
  candidateId: string;
  branchId: string;
  candidateRef: string;
  commitSha: string;
  createdAt: string;
  summary: string;
  tags?: CandidateTags;
}

export interface UnifiedDiffResult {
  baseRef: string;
  targetRef: string;
  unifiedDiff: string;
  changedFiles: string[];
}

export class GitWorkspaceError extends Error {
  readonly command: string;
  readonly stderr: string;

  constructor(message: string, command = '', stderr = '') {
    super(message);
    this.name = 'GitWorkspaceError';
    this.command = command;
    this.stderr = stderr;
  }
}

interface ExecGitOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
}

const DEFAULT_GIT_IDENTITY_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: 'MultiOps',
  GIT_AUTHOR_EMAIL: 'multiops@local',
  GIT_COMMITTER_NAME: 'MultiOps',
  GIT_COMMITTER_EMAIL: 'multiops@local',
};

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function assertSafeGitIdentifier(value: string, label: string): void {
  if (
    value.length === 0 ||
    value.startsWith('.') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value)
  ) {
    throw new GitWorkspaceError(`Invalid ${label}: "${value}"`);
  }
}

function isBuildArtifactPath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/');
  const segments = normalized.toLowerCase().split('/');
  if (segments.includes('build')) return true;
  const base = segments.at(-1) ?? '';
  if (/\.(?:so|o|a|gcda|gcno|prof)$/i.test(base)) return true;
  if (base.includes('.prof')) return true;
  if (/^msprof[_-]/i.test(base)) return true;
  return false;
}

function runGit(
  args: readonly string[],
  opts?: ExecGitOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [...args],
      {
        cwd: opts?.cwd,
        env: {
          ...process.env,
          ...DEFAULT_GIT_IDENTITY_ENV,
          ...opts?.env,
        },
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err !== null) {
          const cmd = `git ${args.join(' ')}`;
          const stderrText = stderr ?? '';
          const msg =
            stderrText.trim().length > 0
              ? `${cmd} failed: ${stderrText.trim()}`
              : `${cmd} failed: ${err.message}`;
          reject(new GitWorkspaceError(msg, cmd, stderrText));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );

    if (opts?.input !== undefined && child.stdin !== null) {
      child.stdin.end(opts.input);
    }
  });
}

/**
 * Git-backed isolated branch worktree & hidden-ref candidate snapshot manager for Stage 2 (`stage2/`).
 * Uses `git` CLI via `execFile` with zero third-party git dependencies.
 */
export class Stage2GitWorkspace {
  readonly repoDir: string;
  readonly branchesDir: string;
  private readonly branchBaseRefs = new Map<string, string>();

  constructor(repoDir: string, branchesDir: string) {
    this.repoDir = path.resolve(repoDir);
    this.branchesDir = path.resolve(branchesDir);
  }

  private async gitRepo(
    args: readonly string[],
    opts?: Omit<ExecGitOptions, 'cwd'>,
  ): Promise<string> {
    const { stdout } = await runGit(['--git-dir', this.repoDir, ...args], opts);
    return stdout;
  }

  private async gitWorktree(
    worktreePath: string,
    args: readonly string[],
    opts?: Omit<ExecGitOptions, 'cwd'>,
  ): Promise<string> {
    const { stdout } = await runGit(['-C', worktreePath, ...args], opts);
    return stdout;
  }

  private async verifyCommitRef(ref: string): Promise<string> {
    const sha = await this.gitRepo(['rev-parse', '--verify', `${ref}^{commit}`]);
    return sha.trim();
  }

  private async refExists(refName: string): Promise<boolean> {
    try {
      await this.gitRepo(['show-ref', '--verify', '--quiet', refName]);
      return true;
    } catch {
      return false;
    }
  }

  private async resolveBranchWorktree(branchId: string): Promise<string> {
    assertSafeGitIdentifier(branchId, 'branchId');
    const worktreePath = path.join(this.branchesDir, branchId);
    try {
      const stat = await fs.stat(worktreePath);
      if (!stat.isDirectory()) {
        throw new GitWorkspaceError(`Branch path "${worktreePath}" is not a directory`);
      }
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        throw new GitWorkspaceError(`Branch "${branchId}" does not exist at "${worktreePath}"`);
      }
      throw err;
    }
    return worktreePath;
  }

  /**
   * Initialize the bare local repository (`repo.git`), configure local git identity,
   * and create an initial empty root commit on `refs/heads/main`.
   */
  async initRepo(): Promise<InitRepoResult> {
    await fs.mkdir(path.dirname(this.repoDir), { recursive: true });
    await fs.mkdir(this.branchesDir, { recursive: true });

    let alreadyInitialized = false;
    try {
      await fs.access(path.join(this.repoDir, 'HEAD'));
      alreadyInitialized = true;
    } catch (err) {
      if (!isErrnoException(err) || err.code !== 'ENOENT') {
        throw err;
      }
    }

    if (!alreadyInitialized) {
      await runGit(['init', '--bare', this.repoDir]);
      await this.gitRepo(['symbolic-ref', 'HEAD', 'refs/heads/main']);
    }

    await this.gitRepo(['config', 'user.name', 'MultiOps']);
    await this.gitRepo(['config', 'user.email', 'multiops@local']);
    await this.gitRepo(['config', 'core.autocrlf', 'false']);

    let initialCommitSha: string;
    if (await this.refExists('refs/heads/main')) {
      initialCommitSha = (await this.gitRepo(['rev-parse', 'refs/heads/main'])).trim();
    } else {
      const emptyTreeSha = (await this.gitRepo(['mktree'], { input: '' })).trim();
      initialCommitSha = (
        await this.gitRepo([
          'commit-tree',
          emptyTreeSha,
          '-m',
          'Initialize MultiOps Stage 2 workspace',
        ])
      ).trim();
      await this.gitRepo(['update-ref', 'refs/heads/main', initialCommitSha]);
    }

    return {
      repoDir: this.repoDir,
      branchesDir: this.branchesDir,
      initialCommitSha,
    };
  }

  /**
   * Create an isolated `git worktree` under `branches/<branchId>`, optionally rooted at
   * a hidden candidate ref (`fromCandidateRef`).
   */
  async createBranch(
    branchId: string,
    fromCandidateRef?: string,
    opts?: CreateBranchOptions,
  ): Promise<BranchWorkspaceHandle> {
    assertSafeGitIdentifier(branchId, 'branchId');
    await fs.mkdir(this.branchesDir, { recursive: true });

    const worktreePath = path.join(this.branchesDir, branchId);
    try {
      await fs.access(worktreePath);
      throw new GitWorkspaceError(`Branch workspace "${branchId}" already exists at "${worktreePath}"`);
    } catch (err) {
      if (!isErrnoException(err) || err.code !== 'ENOENT') {
        throw err;
      }
    }

    const cleanSlate = opts?.cleanSlate === true;
    const effectiveFrom = cleanSlate ? undefined : fromCandidateRef;
    const startPoint = effectiveFrom ?? 'HEAD';
    await this.verifyCommitRef(startPoint);

    await this.gitRepo(['worktree', 'add', '-b', branchId, worktreePath, startPoint]);
    const headCommitSha = (await this.gitWorktree(worktreePath, ['rev-parse', 'HEAD'])).trim();

    if (effectiveFrom !== undefined) {
      this.branchBaseRefs.set(branchId, effectiveFrom);
    }

    return {
      branchId,
      worktreePath,
      branchName: branchId,
      headCommitSha,
      ...(effectiveFrom !== undefined ? { baseCandidateRef: effectiveFrom } : {}),
    };
  }

  /**
   * List all managed Stage 2 branch worktrees registered under `branchesDir`.
   */
  async listBranches(): Promise<BranchWorkspaceHandle[]> {
    const raw = await this.gitRepo(['worktree', 'list', '--porcelain']);
    const stanzas = raw.split(/\r?\n\r?\n/);
    const branches: BranchWorkspaceHandle[] = [];

    const canonicalBranchesDir = await fs.realpath(this.branchesDir).catch(() => this.branchesDir);
    const branchesDirCompare =
      process.platform === 'win32' ? canonicalBranchesDir.toLowerCase() : canonicalBranchesDir;

    for (const stanza of stanzas) {
      const lines = stanza
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length === 0) {
        continue;
      }

      let worktreeRaw: string | undefined;
      let headCommitSha = '';
      let branchName = '';
      let isBare = false;

      for (const line of lines) {
        if (line.startsWith('worktree ')) {
          worktreeRaw = line.slice('worktree '.length);
        } else if (line.startsWith('HEAD ')) {
          headCommitSha = line.slice('HEAD '.length);
        } else if (line.startsWith('branch ')) {
          const ref = line.slice('branch '.length);
          branchName = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
        } else if (line === 'bare') {
          isBare = true;
        }
      }

      if (isBare || worktreeRaw === undefined) {
        continue;
      }

      const resolvedWorktree = path.resolve(worktreeRaw);
      const canonicalWorktree = await fs.realpath(resolvedWorktree).catch(() => resolvedWorktree);
      const worktreeCompare =
        process.platform === 'win32' ? canonicalWorktree.toLowerCase() : canonicalWorktree;

      const rel = path.relative(branchesDirCompare, worktreeCompare);
      const isDirectManagedChild =
        rel.length > 0 &&
        !rel.startsWith('..') &&
        !path.isAbsolute(rel) &&
        !rel.includes(path.sep);

      if (!isDirectManagedChild) {
        continue;
      }

      const branchId = path.basename(canonicalWorktree);
      const baseCandidateRef = this.branchBaseRefs.get(branchId);
      branches.push({
        branchId,
        worktreePath: path.join(this.branchesDir, branchId),
        branchName: branchName.length > 0 ? branchName : branchId,
        headCommitSha,
        ...(baseCandidateRef !== undefined ? { baseCandidateRef } : {}),
      });
    }

    branches.sort((a, b) => (a.branchId < b.branchId ? -1 : a.branchId > b.branchId ? 1 : 0));
    return branches;
  }

  /**
   * Add precise loader-owned paths to `repo.git/info/exclude` for every worktree of this repo.
   * Existing user rules are preserved.
   */
  async addInfoExcludes(patterns: readonly string[]): Promise<void> {
    const cleaned = patterns
      .map((p) => p.replaceAll('\\', '/').trim())
      .filter((p) => p.length > 0 && !/[\r\n]/.test(p));
    if (cleaned.length === 0) {
      return;
    }
    const excludeFile = path.join(this.repoDir, 'info', 'exclude');
    let existing = '';
    try {
      existing = await fs.readFile(excludeFile, 'utf8');
    } catch (err) {
      if (!isErrnoException(err) || err.code !== 'ENOENT') {
        throw err;
      }
    }
    const existingLines = new Set(
      existing
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    );
    const additions = cleaned.filter((p) => !existingLines.has(`/${p}`) && !existingLines.has(p));
    if (additions.length === 0) {
      return;
    }
    await fs.mkdir(path.dirname(excludeFile), { recursive: true });
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing;
    await fs.writeFile(
      excludeFile,
      `${prefix}${additions.map((p) => `/${p}`).join('\n')}\n`,
      'utf8',
    );
  }

  /** Remove any loader mount paths accidentally staged by `git add -A` before committing. */
  private async unstageLoaderMounts(worktreePath: string): Promise<void> {
    let recordRaw: string;
    try {
      recordRaw = await fs.readFile(
        path.join(worktreePath, '.multiops-stage-skills.json'),
        'utf8',
      );
    } catch {
      return;
    }
    let targets: string[] = ['.multiops-stage-skills.json'];
    try {
      const parsed = JSON.parse(recordRaw.replace(/^﻿/, '')) as {
        skills?: Array<{ targetRelPath?: unknown }>;
      };
      targets = [
        ...targets,
        ...(parsed.skills ?? [])
          .map((entry) => entry.targetRelPath)
          .filter((rel): rel is string => typeof rel === 'string' && rel.length > 0),
      ];
    } catch {
      // Malformed records are ignored for commit hygiene; install-time validation reports them.
    }
    await this.gitWorktree(worktreePath, ['reset', '-q', '--', ...targets]);
  }

  /** Remove loader mounts and build artifacts accidentally staged by `git add -A`. */
  private async unstageGeneratedAndBinaryFiles(worktreePath: string): Promise<void> {
    await this.unstageLoaderMounts(worktreePath);
    const raw = await this.gitWorktree(worktreePath, [
      'diff',
      '--cached',
      '--name-only',
      '-z',
    ]);
    const artifacts = raw
      .split('\0')
      .filter((entry) => entry.length > 0)
      .filter((entry) => isBuildArtifactPath(entry));
    if (artifacts.length === 0) return;
    await this.gitWorktree(worktreePath, ['reset', '-q', '--', ...artifacts]);
  }

  /**
   * Stage all worktree changes (including untracked files), commit on the branch, and record an
   * immutable hidden ref `refs/multiops/candidates/<candidateId>` without polluting `git branch`.
   */
  async commitCandidate(
    branchId: string,
    meta: CandidateCommitMeta,
  ): Promise<CandidateSnapshot> {
    const worktreePath = await this.resolveBranchWorktree(branchId);
    assertSafeGitIdentifier(meta.candidateId, 'candidateId');

    const candidateRef = `${CANDIDATE_REF_PREFIX}${meta.candidateId}`;
    if (await this.refExists(candidateRef)) {
      throw new GitWorkspaceError(
        `Candidate ref "${candidateRef}" already exists; candidate snapshots are immutable`,
      );
    }

    const commitMessageLines = [meta.summary.trim() || `Candidate ${meta.candidateId}`];
    commitMessageLines.push('', `MultiOps-Candidate-Id: ${meta.candidateId}`);
    if (meta.operationId !== undefined) {
      commitMessageLines.push(`MultiOps-Operation-Id: ${meta.operationId}`);
    }
    if (meta.tags !== undefined) {
      commitMessageLines.push(`MultiOps-Tags: ${JSON.stringify(meta.tags)}`);
    }

    await this.gitWorktree(worktreePath, ['add', '-A']);
    await this.unstageGeneratedAndBinaryFiles(worktreePath);
    await this.gitWorktree(worktreePath, [
      'commit',
      '--allow-empty',
      '-m',
      commitMessageLines.join('\n'),
    ]);

    const commitSha = (await this.gitWorktree(worktreePath, ['rev-parse', 'HEAD'])).trim();
    await this.gitRepo(['update-ref', candidateRef, commitSha]);

    return {
      candidateId: meta.candidateId,
      branchId,
      candidateRef,
      commitSha,
      createdAt: new Date().toISOString(),
      summary: meta.summary,
      ...(meta.tags !== undefined ? { tags: meta.tags } : {}),
    };
  }

  /** True when the hidden candidate ref already exists. */
  async hasCandidateRef(candidateRef: string): Promise<boolean> {
    return this.refExists(candidateRef);
  }

  /** Create a hidden candidate ref pointing at an existing commit (recovery helper). */
  async createCandidateRef(candidateRef: string, commitSha: string): Promise<void> {
    await this.verifyCommitRef(commitSha);
    await this.gitRepo(['update-ref', candidateRef, commitSha]);
  }

  /**
   * Find the commit carrying a stable `MultiOps-Candidate-Id` trailer on a branch.
   * Used only to finish a crash between `git commit` and hidden-ref creation.
   */
  async findCandidateCommit(branchId: string, candidateId: string): Promise<string | undefined> {
    const worktreePath = await this.resolveBranchWorktree(branchId);
    const out = await this.gitWorktree(worktreePath, [
      'log',
      '--all',
      '--fixed-strings',
      `--grep=MultiOps-Candidate-Id: ${candidateId}`,
      '--format=%H',
      '-n',
      '1',
    ]);
    const sha = out.trim().split(String.fromCharCode(10))[0];
    return sha && /^[0-9a-f]{40}$/i.test(sha) ? sha : undefined;
  }

  /**
   * Reset a branch worktree back to `toCandidateRef` and remove all untracked files/directories.
   */
  async rollbackBranch(branchId: string, toCandidateRef: string): Promise<void> {
    const worktreePath = await this.resolveBranchWorktree(branchId);
    await this.verifyCommitRef(toCandidateRef);
    await this.gitWorktree(worktreePath, ['reset', '--hard', toCandidateRef]);
    await this.gitWorktree(worktreePath, ['clean', '-fd']);
  }

  /**
   * Compute unified diff and changed file paths between two candidate refs or commits.
   */
  async diffCandidates(baseRef: string, targetRef: string): Promise<UnifiedDiffResult> {
    await this.verifyCommitRef(baseRef);
    await this.verifyCommitRef(targetRef);

    const [unifiedDiff, changedRaw] = await Promise.all([
      this.gitRepo(['diff', baseRef, targetRef]),
      this.gitRepo(['diff', '--name-only', '-z', baseRef, targetRef]),
    ]);

    const changedFiles = changedRaw
      .split('\0')
      .filter((entry) => entry.length > 0);

    return {
      baseRef,
      targetRef,
      unifiedDiff,
      changedFiles,
    };
  }

  /**
   * Export the exact committed tree of `candidateRef` into an empty `cleanDir` without `.git`
   * metadata or any untracked Stage 2 build cache.
   */
  async checkoutCandidateToCleanDir(candidateRef: string, cleanDir: string): Promise<void> {
    await this.verifyCommitRef(candidateRef);
    const resolvedCleanDir = path.resolve(cleanDir);

    let exists = false;
    try {
      const stat = await fs.stat(resolvedCleanDir);
      if (!stat.isDirectory()) {
        throw new GitWorkspaceError(
          `Target clean build path "${resolvedCleanDir}" exists and is not a directory`,
        );
      }
      exists = true;
    } catch (err) {
      if (!isErrnoException(err) || err.code !== 'ENOENT') {
        throw err;
      }
    }

    if (exists) {
      const existingEntries = await fs.readdir(resolvedCleanDir);
      if (existingEntries.length > 0) {
        throw new GitWorkspaceError(
          `Target clean build directory "${resolvedCleanDir}" must be empty`,
        );
      }
    } else {
      await fs.mkdir(resolvedCleanDir, { recursive: true });
    }

    const trackedFiles = (
      await this.gitRepo(['ls-tree', '-r', '--name-only', candidateRef])
    ).trim();
    if (trackedFiles.length === 0) {
      return;
    }

    const tmpIndexPath = path.join(
      os.tmpdir(),
      `multiops-clean-idx-${process.pid}-${crypto.randomUUID()}`,
    );

    try {
      await this.gitRepo(['read-tree', candidateRef], {
        env: { GIT_INDEX_FILE: tmpIndexPath },
      });
      await runGit(
        ['--git-dir', this.repoDir, '--work-tree', resolvedCleanDir, 'checkout-index', '-a', '-f'],
        {
          env: { GIT_INDEX_FILE: tmpIndexPath },
        },
      );
    } finally {
      await fs.rm(tmpIndexPath, { force: true }).catch(() => undefined);
    }
  }
}
