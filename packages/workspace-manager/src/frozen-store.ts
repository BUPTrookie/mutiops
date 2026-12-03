import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FrozenSpecContractSchema, type FrozenSpecContract } from '@multiops/contracts';
import { readJsonFile, writeFileAtomic, writeJsonAtomic } from './atomic-fs.js';

export const SPEC_CONTRACT_FILENAME = 'spec_contract.json';
export const MANIFEST_FILENAME = 'manifest.sha256';

export type FrozenViolationKind =
  | 'missing_directory'
  | 'missing_manifest'
  | 'invalid_manifest'
  | 'manifest_hash_mismatch'
  | 'missing_file'
  | 'unexpected_file'
  | 'hash_mismatch'
  | 'unexpected_symlink';

export interface FrozenViolation {
  kind: FrozenViolationKind;
  relPath: string;
  message: string;
  expectedSha256?: string;
  actualSha256?: string;
}

export interface FrozenIntegrityResult {
  ok: boolean;
  manifestSha256?: string;
  verifiedFiles: string[];
  violations: FrozenViolation[];
}

export interface VerifyFrozenOptions {
  /** Optional external SHA-256 digest of `manifest.sha256` (e.g. from TaskCheckpoint). */
  expectedManifestSha256?: string;
}

export interface FreezeSpecInput {
  specContract: FrozenSpecContract;
  goldenScriptContent: string;
  testCasesContent: string | unknown;
}

export interface ManifestEntry {
  relPath: string;
  sha256: string;
}

export interface FreezeSpecResult {
  frozenDir: string;
  manifestPath: string;
  manifestSha256: string;
  entries: ManifestEntry[];
  specContract: FrozenSpecContract;
}

/**
 * Thrown whenever frozen specification directory verification detects tampering,
 * missing files, unexpected files, or schema corruption.
 */
export class FrozenIntegrityError extends Error {
  readonly frozenDir: string;
  readonly violations: readonly FrozenViolation[];

  constructor(
    frozenDir: string,
    violations: readonly FrozenViolation[],
    message?: string,
  ) {
    const summary =
      message ??
      `Frozen directory integrity check failed at "${frozenDir}": ${violations
        .map((v) => `[${v.kind}] ${v.relPath}: ${v.message}`)
        .join('; ')}`;
    super(summary);
    this.name = 'FrozenIntegrityError';
    this.frozenDir = frozenDir;
    this.violations = violations;
  }
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function sha256Buffer(data: Buffer | Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function normalizeSafeRelPath(
  relPath: string,
  opts?: { allowSpecContract?: boolean },
): string {
  const posixRel = relPath.replaceAll('\\', '/');
  if (
    posixRel.length === 0 ||
    posixRel.startsWith('/') ||
    /^[A-Za-z]:/.test(posixRel) ||
    posixRel.includes('\0')
  ) {
    throw new Error(`Invalid relative frozen file path: "${relPath}"`);
  }

  const normalized = path.posix.normalize(posixRel);
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new Error(`Frozen file path escapes frozen directory: "${relPath}"`);
  }

  if (
    normalized === MANIFEST_FILENAME ||
    (opts?.allowSpecContract !== true && normalized === SPEC_CONTRACT_FILENAME)
  ) {
    throw new Error(`Frozen file path "${relPath}" conflicts with reserved metadata file`);
  }

  return normalized;
}

function toOsPath(baseDir: string, posixRelPath: string): string {
  const segments = posixRelPath.split('/');
  return path.join(baseDir, ...segments);
}

async function collectFilesAndDirs(
  rootDir: string,
): Promise<{
  files: string[];
  dirs: string[];
  symlinks: string[];
}> {
  const files: string[] = [];
  const dirs: string[] = [];
  const symlinks: string[] = [];

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;

      if (entry.isSymbolicLink()) {
        symlinks.push(relPath);
      } else if (entry.isDirectory()) {
        dirs.push(relPath);
        await walk(fullPath, relPath);
      } else if (entry.isFile()) {
        files.push(relPath);
      } else {
        symlinks.push(relPath);
      }
    }
  }

  await walk(rootDir, '');
  return { files, dirs, symlinks };
}

/**
 * Recursively restore write permissions on a frozen directory so tests or archival cleanup
 * can remove it on both POSIX and Windows without EPERM.
 */
export async function makeWritableRecursive(dir: string): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(dir);
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    return;
  }

  if (!stat.isDirectory()) {
    await fs.chmod(dir, 0o644);
    return;
  }

  await fs.chmod(dir, 0o755);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const childPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      await makeWritableRecursive(childPath);
    } else if (entry.isFile()) {
      await fs.chmod(childPath, 0o644);
    }
  }
}

/**
 * Atomically persist Stage 1 frozen specification artifacts (`spec_contract.json`,
 * `golden_reference.py`, `test_cases.json`), generate a lexicographically sorted
 * `manifest.sha256`, and lock all files/directories read-only.
 */
export async function freezeSpecDirectory(
  frozenDir: string,
  input: FreezeSpecInput,
): Promise<FreezeSpecResult> {
  const specContract = FrozenSpecContractSchema.parse(input.specContract);
  const goldenRelPath = normalizeSafeRelPath(specContract.frozenFiles.goldenScriptRelPath);
  const testCasesRelPath = normalizeSafeRelPath(specContract.frozenFiles.testCasesRelPath);

  if (goldenRelPath === testCasesRelPath) {
    throw new Error(
      `goldenScriptRelPath and testCasesRelPath must be distinct, got "${goldenRelPath}"`,
    );
  }

  const resolvedDir = path.resolve(frozenDir);
  await fs.mkdir(resolvedDir, { recursive: true });
  await makeWritableRecursive(resolvedDir);

  const specPath = path.join(resolvedDir, SPEC_CONTRACT_FILENAME);
  const goldenPath = toOsPath(resolvedDir, goldenRelPath);
  const testCasesPath = toOsPath(resolvedDir, testCasesRelPath);

  await writeJsonAtomic(specPath, specContract);
  await writeFileAtomic(goldenPath, input.goldenScriptContent);

  if (typeof input.testCasesContent === 'string') {
    await writeFileAtomic(testCasesPath, input.testCasesContent);
  } else {
    await writeJsonAtomic(testCasesPath, input.testCasesContent);
  }

  const { files, dirs } = await collectFilesAndDirs(resolvedDir);
  const payloadFiles = files
    .filter((relPath) => relPath !== MANIFEST_FILENAME)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const entries: ManifestEntry[] = [];
  for (const relPath of payloadFiles) {
    const content = await fs.readFile(toOsPath(resolvedDir, relPath));
    entries.push({
      relPath,
      sha256: sha256Buffer(content),
    });
  }

  const manifestContent =
    entries.map((entry) => `${entry.sha256}  ${entry.relPath}`).join('\n') + '\n';
  const manifestPath = path.join(resolvedDir, MANIFEST_FILENAME);
  await writeFileAtomic(manifestPath, manifestContent);
  const manifestSha256 = sha256Buffer(manifestContent);

  // Lock files read-only first, then subdirectories bottom-up, then frozenDir itself.
  for (const relPath of [...payloadFiles, MANIFEST_FILENAME]) {
    await fs.chmod(toOsPath(resolvedDir, relPath), 0o444);
  }
  const dirsDeepestFirst = [...dirs].sort((a, b) => b.length - a.length);
  for (const relDir of dirsDeepestFirst) {
    await fs.chmod(toOsPath(resolvedDir, relDir), 0o555);
  }
  await fs.chmod(resolvedDir, 0o555);

  return {
    frozenDir: resolvedDir,
    manifestPath,
    manifestSha256,
    entries,
    specContract,
  };
}

/**
 * Verify `manifest.sha256` against every file present inside `frozenDir`.
 * Detects byte-level tampering, missing files, unexpected extra files, and symlinks.
 */
export async function verifyFrozenIntegrity(
  frozenDir: string,
  opts?: VerifyFrozenOptions,
): Promise<FrozenIntegrityResult> {
  const resolvedDir = path.resolve(frozenDir);
  const violations: FrozenViolation[] = [];

  let dirStat;
  try {
    dirStat = await fs.lstat(resolvedDir);
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return {
        ok: false,
        verifiedFiles: [],
        violations: [
          {
            kind: 'missing_directory',
            relPath: '.',
            message: `Frozen directory "${resolvedDir}" does not exist`,
          },
        ],
      };
    }
    throw err;
  }

  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return {
      ok: false,
      verifiedFiles: [],
      violations: [
        {
          kind: 'missing_directory',
          relPath: '.',
          message: `Frozen path "${resolvedDir}" is not a regular directory`,
        },
      ],
    };
  }

  const manifestPath = path.join(resolvedDir, MANIFEST_FILENAME);
  let manifestRaw: Buffer;
  try {
    const manifestStat = await fs.lstat(manifestPath);
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
      return {
        ok: false,
        verifiedFiles: [],
        violations: [
          {
            kind: 'missing_manifest',
            relPath: MANIFEST_FILENAME,
            message: `${MANIFEST_FILENAME} is not a regular file`,
          },
        ],
      };
    }
    manifestRaw = await fs.readFile(manifestPath);
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return {
        ok: false,
        verifiedFiles: [],
        violations: [
          {
            kind: 'missing_manifest',
            relPath: MANIFEST_FILENAME,
            message: `Missing ${MANIFEST_FILENAME}`,
          },
        ],
      };
    }
    throw err;
  }

  const manifestSha256 = sha256Buffer(manifestRaw);
  if (
    opts?.expectedManifestSha256 !== undefined &&
    manifestSha256 !== opts.expectedManifestSha256
  ) {
    violations.push({
      kind: 'manifest_hash_mismatch',
      relPath: MANIFEST_FILENAME,
      message: `Manifest SHA-256 mismatch (expected ${opts.expectedManifestSha256}, got ${manifestSha256})`,
      expectedSha256: opts.expectedManifestSha256,
      actualSha256: manifestSha256,
    });
  }

  const expectedHashes = new Map<string, string>();
  const lines = manifestRaw.toString('utf8').split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    if (line.length === 0) {
      continue;
    }
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (match === null) {
      violations.push({
        kind: 'invalid_manifest',
        relPath: MANIFEST_FILENAME,
        message: `Malformed manifest line ${idx + 1}`,
      });
      continue;
    }
    const hash = match[1]!;
    const rawRelPath = match[2]!;
    let normalizedRelPath: string;
    try {
      normalizedRelPath = normalizeSafeRelPath(rawRelPath, { allowSpecContract: true });
    } catch (err) {
      violations.push({
        kind: 'invalid_manifest',
        relPath: rawRelPath,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (expectedHashes.has(normalizedRelPath)) {
      violations.push({
        kind: 'invalid_manifest',
        relPath: normalizedRelPath,
        message: `Duplicate manifest entry for "${normalizedRelPath}"`,
      });
      continue;
    }
    expectedHashes.set(normalizedRelPath, hash);
  }

  if (expectedHashes.size === 0) {
    violations.push({
      kind: 'invalid_manifest',
      relPath: MANIFEST_FILENAME,
      message: `${MANIFEST_FILENAME} contains no valid entries`,
    });
  }

  const { files, symlinks } = await collectFilesAndDirs(resolvedDir);
  for (const symlinkRel of symlinks) {
    violations.push({
      kind: 'unexpected_symlink',
      relPath: symlinkRel,
      message: `Unexpected symlink or non-regular entry "${symlinkRel}" inside frozen directory`,
    });
  }

  const actualFileSet = new Set(files.filter((relPath) => relPath !== MANIFEST_FILENAME));
  const verifiedFiles: string[] = [];

  for (const [relPath, expectedHash] of expectedHashes) {
    if (!actualFileSet.has(relPath)) {
      violations.push({
        kind: 'missing_file',
        relPath,
        message: `Manifest file "${relPath}" is missing on disk`,
        expectedSha256: expectedHash,
      });
      continue;
    }

    const actualBytes = await fs.readFile(toOsPath(resolvedDir, relPath));
    const actualHash = sha256Buffer(actualBytes);
    if (actualHash !== expectedHash) {
      violations.push({
        kind: 'hash_mismatch',
        relPath,
        message: `File "${relPath}" SHA-256 mismatch (expected ${expectedHash}, got ${actualHash})`,
        expectedSha256: expectedHash,
        actualSha256: actualHash,
      });
    } else {
      verifiedFiles.push(relPath);
    }
  }

  for (const actualRelPath of actualFileSet) {
    if (!expectedHashes.has(actualRelPath)) {
      violations.push({
        kind: 'unexpected_file',
        relPath: actualRelPath,
        message: `Unexpected unmanifested file "${actualRelPath}" found in frozen directory`,
      });
    }
  }

  verifiedFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    ok: violations.length === 0,
    manifestSha256,
    verifiedFiles,
    violations,
  };
}

/**
 * Verify the integrity of `frozenDir` and load + Zod-validate `spec_contract.json`.
 * Throws `FrozenIntegrityError` if any tampering or schema violation is found.
 */
export async function loadFrozenSpec(
  frozenDir: string,
  opts?: VerifyFrozenOptions,
): Promise<FrozenSpecContract> {
  const resolvedDir = path.resolve(frozenDir);
  const integrity = await verifyFrozenIntegrity(resolvedDir, opts);
  if (!integrity.ok) {
    throw new FrozenIntegrityError(resolvedDir, integrity.violations);
  }

  if (!integrity.verifiedFiles.includes(SPEC_CONTRACT_FILENAME)) {
    throw new FrozenIntegrityError(resolvedDir, [
      {
        kind: 'missing_file',
        relPath: SPEC_CONTRACT_FILENAME,
        message: `${SPEC_CONTRACT_FILENAME} is missing from verified frozen files`,
      },
    ]);
  }

  const specPath = path.join(resolvedDir, SPEC_CONTRACT_FILENAME);
  let specContract: FrozenSpecContract;
  try {
    specContract = await readJsonFile(specPath, FrozenSpecContractSchema);
  } catch (err) {
    throw new FrozenIntegrityError(
      resolvedDir,
      [
        {
          kind: 'invalid_manifest',
          relPath: SPEC_CONTRACT_FILENAME,
          message: err instanceof Error ? err.message : String(err),
        },
      ],
      `Failed to parse or validate ${SPEC_CONTRACT_FILENAME}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  const expectedRefs = [
    normalizeSafeRelPath(specContract.frozenFiles.goldenScriptRelPath),
    normalizeSafeRelPath(specContract.frozenFiles.testCasesRelPath),
  ];

  const missingContractRefs: FrozenViolation[] = [];
  for (const refPath of expectedRefs) {
    if (!integrity.verifiedFiles.includes(refPath)) {
      missingContractRefs.push({
        kind: 'missing_file',
        relPath: refPath,
        message: `File "${refPath}" referenced by ${SPEC_CONTRACT_FILENAME} is missing from frozen directory`,
      });
    }
  }
  if (missingContractRefs.length > 0) {
    throw new FrozenIntegrityError(resolvedDir, missingContractRefs);
  }

  return specContract;
}
