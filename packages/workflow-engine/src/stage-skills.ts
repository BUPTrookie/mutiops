import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  StageSkillMetadataFile,
  StageSkillMountRecordSchema,
  StageSkillScopeSchema,
  type EnvironmentFingerprint,
  type StageSkillMountEntry,
  type StageSkillScope,
  type StageSkillSelection,
  type StageSkillSummary,
  type TaskMeta,
  type AgentRole,
} from '@multiops/contracts';
import type {
  AgentHarnessInstance,
  AgentTaskEnvelope,
} from '@multiops/stage2-spi';
import YAML from 'yaml';
import { z } from 'zod';
import type { Stage2GitWorkspace } from '@multiops/workspace-manager';

export const STAGE_SKILL_STAGES: readonly StageSkillScope[] = [
  'stage1',
  'stage2',
  'stage2_leader',
  'stage2_subagent',
  'stage3',
];

const STAGE2_ROLE_SCOPES = new Set<StageSkillScope>(['stage2_leader', 'stage2_subagent']);

const SidecarSchema = z.object({
  stages: z.array(StageSkillScopeSchema).optional(),
  targetSocs: z.array(z.string()).optional(),
  cannVersions: z.array(z.string()).optional(),
});

export interface StageSkillReference {
  relPath: string;
  content: string;
}

/** In-memory representation of one discovered Agent Skill package. */
export interface StageSkillPackage {
  id: string;
  name: string;
  description: string;
  stages: StageSkillScope[];
  source: 'builtin' | 'library' | 'task';
  sourcePath: string;
  rootDir: string;
  targetSocs?: string[];
  cannVersions?: string[];
  body: string;
  references: StageSkillReference[];
}

export interface StageSkillDiscovery {
  packages: StageSkillPackage[];
  warnings: string[];
}

export interface StageSkillLoaderOptions {
  /** Package-local built-in skills; defaults to `<this package>/skills`. */
  builtinDir?: string;
  /** Shared user library, usually `<homeDir>/skills`. */
  sharedLibraryDir?: string;
  homeDir?: string;
  /** Stage 2 bare repository used to register precise git excludes / unstaging. */
  gitWorkspace?: Stage2GitWorkspace;
}

export interface StageSkillInstallEntry {
  id: string;
  /** Workspace-relative target directory containing the copied SKILL.md. */
  targetRelPath: string;
  absolutePath: string;
  native: boolean;
}

export interface StageSkillPreparationResult {
  promptSuffix: string;
  mounted: StageSkillInstallEntry[];
  brief: StageSkillPackage[];
  warnings: string[];
}

export interface Stage1SkillOverlay {
  promptSuffix: string;
  mountedIds: string[];
}

export interface Stage2SkillOverlay {
  ensureBranchMounts(worktreePath: string): Promise<void>;
  prepareEnvelope(
    role: string,
    harness: AgentHarnessInstance,
    envelope: AgentTaskEnvelope,
  ): Promise<AgentTaskEnvelope>;
  /** Paths that the branch worktree should ignore when committing. */
  branchMountTargets(worktreePath: string): string[];
}

export interface Stage3SkillOverlay {
  prepareAuditEnvelope(
    envelope: AgentTaskEnvelope,
    harness: AgentHarnessInstance,
  ): Promise<AgentTaskEnvelope>;
}

export interface StageSkillScopeSelection {
  scope: StageSkillScope;
  packages: StageSkillPackage[];
}

const MAX_BODY_CHARS = 4_000;
const MAX_TOTAL_CHARS = 16_000;

function splitFrontmatter(content: string): { data: unknown; body: string } {
  const normalized = content
    .replace(/^﻿/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { data: undefined, body: normalized };
  }
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) {
    return { data: undefined, body: normalized };
  }
  const yamlText = normalized.slice(4, end);
  let rest = normalized.slice(end + 4);
  if (rest.startsWith('\n')) {
    rest = rest.slice(1);
  }
  return { data: YAML.parse(yamlText), body: rest };
}

function normalizeStages(value: readonly string[]): StageSkillScope[] {
  return [...new Set(value.filter((v): v is StageSkillScope => STAGE_SKILL_STAGES.includes(v as StageSkillScope)))];
}

function stageFromRelativeDir(relDir: string): StageSkillScope | undefined {
  const first = relDir.split(/[\\/]+/)[0];
  return first !== undefined && STAGE_SKILL_STAGES.includes(first as StageSkillScope)
    ? (first as StageSkillScope)
    : undefined;
}

async function collectReferenceFiles(
  dir: string,
  relPrefix = '',
): Promise<StageSkillReference[]> {
  const references: StageSkillReference[] = [];
  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return references;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name === 'SKILL.md' || entry.name === 'multiops-skill.json') {
      continue;
    }
    const abs = path.join(dir, entry.name);
    const rel = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      references.push(...(await collectReferenceFiles(abs, rel)));
    } else if (entry.isFile() && !/\.(?:png|jpe?g|gif|pdf|zip|gz|bin|so)$/i.test(entry.name)) {
      try {
        references.push({ relPath: rel, content: await fs.readFile(abs, 'utf8') });
      } catch {
        // Binary/unreadable resources are optional for brief delivery.
      }
    }
  }
  return references;
}

async function readSkillPackage(
  skillDir: string,
  rootDir: string,
  source: StageSkillPackage['source'],
  inferredStage: StageSkillScope | undefined,
  warnings: string[],
): Promise<StageSkillPackage | undefined> {
  const skillFile = path.join(skillDir, 'SKILL.md');
  let raw: string;
  try {
    raw = await fs.readFile(skillFile, 'utf8');
  } catch {
    return undefined;
  }
  let data: unknown;
  let body: string;
  try {
    ({ data, body } = splitFrontmatter(raw));
  } catch (err) {
    warnings.push(
      `skill at ${skillFile} has invalid YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
  const parsed = z
    .object({ name: z.string().min(1), description: z.string().min(1) })
    .safeParse(data);
  if (!parsed.success) {
    warnings.push(`skill at ${skillFile} is missing valid YAML frontmatter name/description`);
    return undefined;
  }
  const dirName = path.basename(skillDir);
  if (parsed.data.name !== dirName) {
    warnings.push(
      `skill frontmatter name "${parsed.data.name}" does not match directory "${dirName}" at ${skillFile}`,
    );
    return undefined;
  }
  let sidecar: z.infer<typeof SidecarSchema> | undefined;
  const sidecarFile = path.join(skillDir, 'multiops-skill.json');
  let rawSidecar: string | undefined;
  try {
    rawSidecar = await fs.readFile(sidecarFile, 'utf8');
  } catch {
    // Absent sidecar is the common case.
  }
  if (rawSidecar !== undefined) {
    try {
      const parsedSidecar = SidecarSchema.safeParse(
        JSON.parse(rawSidecar.replace(/^﻿/, '')),
      );
      if (!parsedSidecar.success) {
        throw new Error('sidecar does not match the stage-skills schema');
      }
      sidecar = parsedSidecar.data;
    } catch (err) {
      warnings.push(
        `skill sidecar at ${sidecarFile} is invalid: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }
  const stages = sidecar?.stages !== undefined
    ? normalizeStages(sidecar.stages)
    : inferredStage !== undefined
      ? [inferredStage]
      : [];
  return {
    id: dirName,
    name: parsed.data.name,
    description: parsed.data.description,
    stages,
    source,
    sourcePath: skillDir,
    rootDir,
    ...(sidecar?.targetSocs !== undefined ? { targetSocs: sidecar.targetSocs } : {}),
    ...(sidecar?.cannVersions !== undefined ? { cannVersions: sidecar.cannVersions } : {}),
    body,
    references: await collectReferenceFiles(skillDir),
  };
}

async function scanSkillRoot(
  rootDir: string,
  source: StageSkillPackage['source'],
  warnings: string[],
): Promise<StageSkillPackage[]> {
  const packages: StageSkillPackage[] = [];
  const seen = new Set<string>();

  const walk = async (dir: string, depth: number, rel: string): Promise<void> => {
    if (depth > 3) {
      return;
    }
    let entries: Array<import('node:fs').Dirent>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      if (depth === 0) {
        warnings.push(`skill library not found: ${rootDir}`);
      }
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === 'SKILL.md')) {
      const inferredStage = stageFromRelativeDir(path.dirname(rel));
      let pkg: StageSkillPackage | undefined;
      try {
        pkg = await readSkillPackage(dir, rootDir, source, inferredStage, warnings);
      } catch (err) {
        warnings.push(
          `failed to read skill package at ${dir}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
      if (pkg !== undefined) {
        if (seen.has(pkg.id)) {
          warnings.push(`duplicate skill id "${pkg.id}" under ${rootDir}; keeping the first copy`);
        } else {
          seen.add(pkg.id);
          packages.push(pkg);
        }
      }
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) {
        continue;
      }
      await walk(
        path.join(dir, entry.name),
        depth + 1,
        rel.length > 0 ? `${rel}/${entry.name}` : entry.name,
      );
    }
  };

  await walk(path.resolve(rootDir), 0, '');
  return packages;
}

function normalizeMatch(value: string): string {
  return value.trim().toLowerCase();
}

function deviceMatches(pkg: StageSkillPackage, env?: EnvironmentFingerprint): boolean {
  if (pkg.targetSocs !== undefined) {
    if (env === undefined) {
      return false;
    }
    const device = normalizeMatch(env.npuDeviceName);
    if (!pkg.targetSocs.some((soc) => normalizeMatch(soc) === device)) {
      return false;
    }
  }
  if (pkg.cannVersions !== undefined) {
    if (env === undefined) {
      return false;
    }
    const cann = normalizeMatch(env.cannVersion);
    if (!pkg.cannVersions.some((v) => normalizeMatch(v) === cann)) {
      return false;
    }
  }
  return true;
}

function pickExplicit(
  packages: readonly StageSkillPackage[],
  ids: readonly string[],
  stage: StageSkillScope,
  env: EnvironmentFingerprint | undefined,
  warnings: string[],
  allowStage2RoleOverlap: boolean,
): StageSkillPackage[] {
  const byId = new Map(packages.map((p) => [p.id, p]));
  const chosen: StageSkillPackage[] = [];
  for (const id of ids) {
    const pkg = byId.get(id);
    if (pkg === undefined) {
      warnings.push(`stage ${stage}: unknown skill id "${id}"`);
      continue;
    }
    if (!deviceMatches(pkg, env)) {
      warnings.push(`stage ${stage}: skill "${id}" does not match the target SoC/CANN environment`);
      continue;
    }
    const stageAllowed =
      pkg.stages.length === 0 ||
      pkg.stages.includes(stage) ||
      (allowStage2RoleOverlap && pkg.stages.includes('stage2'));
    if (!stageAllowed) {
      warnings.push(`stage ${stage}: skill "${id}" is not declared for this stage`);
      continue;
    }
    chosen.push(pkg);
  }
  return dedupeById(chosen);
}

function autoSelect(
  packages: readonly StageSkillPackage[],
  stage: StageSkillScope,
  env: EnvironmentFingerprint | undefined,
): StageSkillPackage[] {
  return dedupeById(
    packages.filter((pkg) => pkg.stages.includes(stage) && deviceMatches(pkg, env)),
  );
}

function dedupeById(packages: readonly StageSkillPackage[]): StageSkillPackage[] {
  const seen = new Set<string>();
  const out: StageSkillPackage[] = [];
  for (const pkg of packages) {
    if (seen.has(pkg.id)) {
      continue;
    }
    seen.add(pkg.id);
    out.push(pkg);
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function selectStagePackages(
  packages: readonly StageSkillPackage[],
  stage: StageSkillScope,
  explicit: readonly string[] | undefined,
  env: EnvironmentFingerprint | undefined,
  warnings: string[],
): StageSkillPackage[] {
  return explicit !== undefined
    ? pickExplicit(packages, explicit, stage, env, warnings, STAGE2_ROLE_SCOPES.has(stage))
    : autoSelect(packages, stage, env);
}

function selectionFor(
  taskMeta: TaskMeta,
  stage: StageSkillScope,
): readonly string[] | undefined {
  const selection: StageSkillSelection | undefined = taskMeta.config.stageSkills;
  if (selection === undefined) {
    return undefined;
  }
  switch (stage) {
    case 'stage1':
      return selection.stage1;
    case 'stage2':
      return selection.stage2;
    case 'stage2_leader':
      return selection.stage2Leader;
    case 'stage2_subagent':
      return selection.stage2Subagent;
    case 'stage3':
      return selection.stage3;
  }
}

function harnessNativeInstallDir(harness: AgentHarnessInstance): string | undefined {
  const profile = harness.profile;
  if (profile === undefined) {
    return undefined;
  }
  if (profile.protocolDriver === 'direct-llm-api' || !profile.skillInstallDir) {
    return undefined;
  }
  return profile.skillInstallDir;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (truncated)`;
}

function renderPrompt(
  packages: readonly StageSkillPackage[],
  entries: ReadonlyMap<string, StageSkillInstallEntry>,
): string {
  if (packages.length === 0) {
    return '';
  }
  const lines: string[] = ['## Reference skills for this stage', ''];
  let remaining = MAX_TOTAL_CHARS;
  for (const pkg of packages) {
    const entry = entries.get(pkg.id);
    lines.push(`### ${pkg.name} (${pkg.id})`, '', pkg.description, '');
    if (entry !== undefined && entry.native) {
      lines.push(`Read \`${entry.absolutePath}/SKILL.md\` and its \`references/\` as needed.`, '');
    } else {
      const bodyBudget = Math.min(MAX_BODY_CHARS, Math.max(0, remaining));
      const body = truncate(pkg.body.trim(), bodyBudget);
      remaining -= body.length;
      lines.push(body, '');
      for (const ref of pkg.references) {
        if (remaining <= 0) {
          lines.push(`- ${ref.relPath} (omitted: total excerpt limit)`);
          continue;
        }
        const excerpt = truncate(ref.content.trim(), remaining);
        remaining -= excerpt.length;
        lines.push(`#### Reference: ${ref.relPath}`, '', excerpt, '');
      }
    }
  }
  return lines.join('\n').trim();
}

async function readMountRecord(
  rootDir: string,
): Promise<{ skills: StageSkillMountEntry[] }> {
  try {
    const raw = await fs.readFile(path.join(rootDir, StageSkillMetadataFile), 'utf8');
    return StageSkillMountRecordSchema.parse(JSON.parse(raw.replace(/^﻿/, '')));
  } catch {
    return { skills: [] };
  }
}

async function writeMountRecord(
  rootDir: string,
  skills: StageSkillMountEntry[],
): Promise<void> {
  await fs.mkdir(rootDir, { recursive: true });
  await fs.writeFile(
    path.join(rootDir, StageSkillMetadataFile),
    `${JSON.stringify(
      {
        schemaVersion: '1.0',
        skills,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

/** Remove only loader-recorded copies for one scope; adjacent user files are untouched. */
async function cleanupMountScope(
  rootDir: string,
  scope: StageSkillMountEntry['scope'],
): Promise<boolean> {
  const recordFile = path.join(rootDir, StageSkillMetadataFile);
  let record: { skills: StageSkillMountEntry[] };
  try {
    record = StageSkillMountRecordSchema.parse(
      JSON.parse((await fs.readFile(recordFile, 'utf8')).replace(/^﻿/, '')),
    );
  } catch {
    return false;
  }
  let removed = false;
  const retained: StageSkillMountEntry[] = [];
  for (const entry of record.skills) {
    if (entry.scope === scope) {
      await fs.rm(path.join(rootDir, entry.targetRelPath), { recursive: true, force: true });
      removed = true;
      continue;
    }
    retained.push(entry);
  }
  if (removed) {
    if (retained.length === 0) {
      await fs.rm(recordFile, { force: true });
    } else {
      await writeMountRecord(rootDir, retained);
    }
  }
  return removed;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function copyPackage(from: string, to: string): Promise<void> {
  await fs.rm(to, { recursive: true, force: true });
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.cp(from, to, {
    recursive: true,
    dereference: false,
    filter: (src) => !src.split(/[\\/]+/).includes('.git'),
  });
}

/**
 * Discovers, selects, installs and delivers stage-scoped Agent Skills.
 *
 * The loader copies package directories into the workspace; it never mutates library
 * originals and never writes skill content into candidate source trees other than the
 * stage-specific workspace roots documented in the plan.
 */
export class StageSkillLoader {
  readonly builtinDir: string;
  readonly sharedLibraryDir: string;
  readonly homeDir: string;
  private readonly gitWorkspace?: Stage2GitWorkspace;

  constructor(options: StageSkillLoaderOptions = {}) {
    this.builtinDir = path.resolve(
      options.builtinDir ?? fileURLToPath(new URL('../skills/', import.meta.url)),
    );
    this.homeDir = path.resolve(options.homeDir ?? os.homedir());
    // One resolution entry point: `~` expands to the OS home, relative paths to homeDir.
    this.sharedLibraryDir = this.resolveLibraryDir(options.sharedLibraryDir ?? 'skills');
    this.gitWorkspace = options.gitWorkspace;
  }

  private resolveLibraryDir(value: string): string {
    if (value === '~') {
      return os.homedir();
    }
    if (value.startsWith('~/') || value.startsWith('~\\')) {
      return path.join(os.homedir(), value.slice(2));
    }
    return path.isAbsolute(value) ? path.resolve(value) : path.resolve(this.homeDir, value);
  }

  private resolveRoots(taskMeta?: TaskMeta): Array<{
    dir: string;
    source: StageSkillPackage['source'];
  }> {
    const roots: Array<{ dir: string; source: StageSkillPackage['source'] }> = [];
    const seen = new Set<string>();
    const push = (dir: string, source: StageSkillPackage['source']): void => {
      const resolved = path.resolve(dir);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        roots.push({ dir: resolved, source });
      }
    };
    push(this.builtinDir, 'builtin');
    push(this.sharedLibraryDir, 'library');
    const taskLibrary = taskMeta?.config.skillLibraryDir;
    if (taskLibrary !== undefined) {
      push(this.resolveLibraryDir(taskLibrary), 'task');
    }
    return roots;
  }

  /** Discover every package; higher-priority roots override whole entries by id. */
  async discover(taskMeta?: TaskMeta): Promise<StageSkillDiscovery> {
    const warnings: string[] = [];
    const merged = new Map<string, StageSkillPackage>();
    for (const root of this.resolveRoots(taskMeta)) {
      const packages = await scanSkillRoot(root.dir, root.source, warnings);
      for (const pkg of packages) {
        // Roots are scanned low -> high priority, so later roots replace earlier entries.
        merged.set(pkg.id, pkg);
      }
    }
    return {
      packages: [...merged.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      warnings,
    };
  }

  async listAvailable(taskMeta?: TaskMeta): Promise<StageSkillSummary[]> {
    const { packages } = await this.discover(taskMeta);
    return packages.map((pkg) => ({
      id: pkg.id,
      name: pkg.name,
      description: pkg.description,
      stages: [...pkg.stages],
      source: pkg.source,
      sourcePath: pkg.sourcePath,
      ...(pkg.targetSocs !== undefined ? { targetSocs: [...pkg.targetSocs] } : {}),
      ...(pkg.cannVersions !== undefined ? { cannVersions: [...pkg.cannVersions] } : {}),
    }));
  }

  private async selectForStage(
    taskMeta: TaskMeta,
    stage: StageSkillScope,
    env: EnvironmentFingerprint | undefined,
    warnings: string[],
  ): Promise<StageSkillPackage[]> {
    const { packages } = await this.discover(taskMeta);
    return selectStagePackages(
      packages,
      stage,
      selectionFor(taskMeta, stage),
      env,
      warnings,
    );
  }

  private async install(
    rootDir: string,
    packages: readonly StageSkillPackage[],
    options: {
      scope: Exclude<StageSkillScope, 'stage2'> | 'stage2_shared';
      nativeInstallDirs?: string[];
      addExcludes?: boolean;
      gitWorkspace?: Stage2GitWorkspace;
    },
  ): Promise<{ mounted: StageSkillInstallEntry[]; brief: StageSkillPackage[] }> {
    if (packages.length === 0) {
      // No selected skill is still a reconciliation event: drop previously mounted
      // copies for this scope so a harness cannot keep discovering withdrawn skills.
      await cleanupMountScope(rootDir, options.scope);
      return { mounted: [], brief: [] };
    }
    await fs.mkdir(rootDir, { recursive: true });
    const record = await readMountRecord(rootDir);
    const existingByTarget = new Map(
      record.skills.map((entry) => [entry.targetRelPath.replaceAll('\\', '/'), entry]),
    );
    const desired: Array<{ pkg: StageSkillPackage; rel: string; native: boolean }> = [];
    const brief: StageSkillPackage[] = [];
    const nativeDirs = (options.nativeInstallDirs ?? [])
      .map((dir) => dir.replaceAll('\\', '/').replace(/\/+$/, ''))
      .filter((dir) => dir.length > 0);

    for (const pkg of packages) {
      if (nativeDirs.length > 0) {
        let installedNative = false;
        for (const nativeDir of nativeDirs) {
          const nativeRel = `${nativeDir}/${pkg.id}`;
          const targetAbs = path.join(rootDir, ...nativeRel.split('/'));
          if ((await pathExists(targetAbs)) && !existingByTarget.has(nativeRel)) {
            // Preserve pre-existing non-loader directories and fall back to brief delivery.
            continue;
          }
          desired.push({ pkg, rel: nativeRel, native: true });
          installedNative = true;
        }
        if (!installedNative) {
          brief.push(pkg);
        }
      } else {
        desired.push({
          pkg,
          rel: `.multiops-stage-skills/${options.scope}/${pkg.id}`,
          native: false,
        });
      }
    }

    if (options.addExcludes === true && desired.length > 0) {
      const targetGit = options.gitWorkspace ?? this.gitWorkspace;
      if (targetGit !== undefined) {
        await targetGit.addInfoExcludes([
          ...desired.map((d) => d.rel),
          StageSkillMetadataFile,
        ]);
      }
    }

    // Remove recorded entries for this scope that are no longer selected.
    const desiredSet = new Set(desired.map((d) => d.rel));
    const retained: StageSkillMountEntry[] = [];
    for (const entry of record.skills) {
      const rel = entry.targetRelPath.replaceAll('\\', '/');
      if (entry.scope === options.scope && !desiredSet.has(rel)) {
        await fs.rm(path.join(rootDir, entry.targetRelPath), { recursive: true, force: true });
        continue;
      }
      retained.push(entry);
    }

    const mounted: StageSkillInstallEntry[] = [];
    for (const item of desired) {
      const targetAbs = path.join(rootDir, ...item.rel.split('/'));
      await copyPackage(item.pkg.sourcePath, targetAbs);
      const entry: StageSkillMountEntry = {
        id: item.pkg.id,
        scope: options.scope,
        targetRelPath: item.rel,
        sourcePath: item.pkg.sourcePath,
      };
      const previousIdx = retained.findIndex(
        (e) => e.targetRelPath.replaceAll('\\', '/') === item.rel,
      );
      if (previousIdx >= 0) {
        retained[previousIdx] = entry;
      } else {
        retained.push(entry);
      }
      mounted.push({
        id: item.pkg.id,
        targetRelPath: item.rel,
        absolutePath: targetAbs,
        native: item.native,
      });
    }
    retained.sort((a, b) =>
      a.targetRelPath < b.targetRelPath ? -1 : a.targetRelPath > b.targetRelPath ? 1 : 0,
    );
    await writeMountRecord(rootDir, retained);
    return { mounted, brief };
  }

  /** Prepare Stage 1 prompt overlay and workspace copies. */
  async prepareStage1(
    taskMeta: TaskMeta,
    env: EnvironmentFingerprint | undefined,
    stage1Dir: string,
    harness: AgentHarnessInstance,
  ): Promise<Stage1SkillOverlay> {
    if (taskMeta.config.enableStageSkills === false) {
      // Do not scan libraries or deliver prompts, but reconcile previously recorded mounts.
      await cleanupMountScope(stage1Dir, 'stage1');
      return { promptSuffix: '', mountedIds: [] };
    }
    const warnings: string[] = [];
    const packages = await this.selectForStage(taskMeta, 'stage1', env, warnings);
    const { mounted, brief } = await this.install(stage1Dir, packages, {
      scope: 'stage1',
      ...(harnessNativeInstallDir(harness) !== undefined
        ? { nativeInstallDirs: [harnessNativeInstallDir(harness)!] }
        : {}),
    });
    const entries = new Map(mounted.map((entry) => [entry.id, entry]));
    return {
      promptSuffix: renderPrompt([...packages.filter((p) => entries.has(p.id)), ...brief], entries),
      mountedIds: mounted.map((m) => m.id),
    };
  }

  /** Prepare Stage 2 shared/role selections and per-envelope delivery. */
  async prepareStage2(
    taskMeta: TaskMeta,
    env: EnvironmentFingerprint | undefined,
    opts: {
      taskDir: string;
      leaderHarness?: AgentHarnessInstance;
      subagentHarness?: AgentHarnessInstance;
      gitWorkspace?: Stage2GitWorkspace;
    },
  ): Promise<Stage2SkillOverlay> {
    if (taskMeta.config.enableStageSkills === false) {
      const cleanupBranch = async (worktreePath: string): Promise<void> => {
        await cleanupMountScope(worktreePath, 'stage2_shared');
      };
      return {
        ensureBranchMounts: cleanupBranch,
        prepareEnvelope: async (role, _harness, envelope) => {
          // Reuse path branches never call createBranch; clean shared native copies before
          // the role harness can dispatch in a resumed worktree.
          await cleanupBranch(envelope.workingDirectory);
          const roleKey =
            role === 'stage2_leader'
              ? 'stage2_leader'
              : role === 'stage2_subagent'
                ? 'stage2_subagent'
                : undefined;
          if (roleKey !== undefined) {
            await cleanupMountScope(
              path.join(opts.taskDir, 'stage2', 'dispatches', envelope.dispatchId, 'stage-skills'),
              roleKey,
            );
          }
          return envelope;
        },
        branchMountTargets: () => [],
      };
    }
    const warnings: string[] = [];
    const shared = await this.selectForStage(taskMeta, 'stage2', env, warnings);
    const rolePackages: Record<'stage2_leader' | 'stage2_subagent', StageSkillPackage[]> = {
      stage2_leader: await this.selectForStage(taskMeta, 'stage2_leader', env, warnings),
      stage2_subagent: await this.selectForStage(taskMeta, 'stage2_subagent', env, warnings),
    };
    const roleHarness: Partial<Record<'stage2_leader' | 'stage2_subagent', AgentHarnessInstance>> = {
      ...(opts.leaderHarness !== undefined ? { stage2_leader: opts.leaderHarness } : {}),
      ...(opts.subagentHarness !== undefined ? { stage2_subagent: opts.subagentHarness } : {}),
    };
    const branchInstalls = new Map<string, Promise<Map<string, StageSkillInstallEntry>>>();
    const branchTargets = new Map<string, string[]>();
    const branchEntries = new Map<string, StageSkillInstallEntry[]>();

    const ensureBranchMounts = async (worktreePath: string): Promise<void> => {
      if (branchInstalls.has(worktreePath)) {
        await branchInstalls.get(worktreePath)!;
        return;
      }
      const nativeDirs = new Set<string>();
      for (const role of ['stage2_leader', 'stage2_subagent'] as const) {
        const harnessForRole = roleHarness[role];
        const dir = harnessForRole !== undefined ? harnessNativeInstallDir(harnessForRole) : undefined;
        if (dir !== undefined) {
          nativeDirs.add(dir);
        }
      }
      const promise = (async () => {
        const installed = new Map<string, StageSkillInstallEntry>();
        if (nativeDirs.size === 0) {
          // Brief-only delivery no longer needs native copies in the worktree.
          await cleanupMountScope(worktreePath, 'stage2_shared');
          branchEntries.set(worktreePath, []);
          return installed;
        }
        const result = await this.install(worktreePath, shared, {
          scope: 'stage2_shared',
          nativeInstallDirs: [...nativeDirs].sort(),
          addExcludes: true,
          ...(opts.gitWorkspace !== undefined ? { gitWorkspace: opts.gitWorkspace } : {}),
        });
        for (const entry of result.mounted) {
          if (entry.native && !installed.has(entry.id)) {
            installed.set(entry.id, entry);
          }
        }
        branchEntries.set(
          worktreePath,
          result.mounted.filter((entry) => entry.native),
        );
        if (result.mounted.length > 0) {
          branchTargets.set(
            worktreePath,
            result.mounted.filter((entry) => entry.native).map((entry) => entry.targetRelPath),
          );
        }
        return installed;
      })();
      branchInstalls.set(worktreePath, promise);
      await promise;
    };

    return {
      ensureBranchMounts,
      branchMountTargets: (worktreePath) => branchTargets.get(worktreePath) ?? [],
      prepareEnvelope: async (role, harness, envelope) => {
        const roleKey =
          role === 'stage2_leader' ? 'stage2_leader' : role === 'stage2_subagent' ? 'stage2_subagent' : undefined;
        if (roleKey === undefined) {
          return envelope;
        }
        const taskDir = opts.taskDir;
        const dispatchDir = path.join(
          taskDir,
          'stage2',
          'dispatches',
          envelope.dispatchId,
          'stage-skills',
        );
        await ensureBranchMounts(envelope.workingDirectory);
        const nativeDir = harnessNativeInstallDir(harness);
        const combined = dedupeById([...shared, ...rolePackages[roleKey]]);
        const nativeEntries = new Map<string, StageSkillInstallEntry>();
        if (nativeDir !== undefined) {
          const dirPrefix = nativeDir.replaceAll('\\', '/').replace(/\/+$/, '');
          for (const entry of branchEntries.get(envelope.workingDirectory) ?? []) {
            if (entry.targetRelPath.replaceAll('\\', '/').startsWith(`${dirPrefix}/`)) {
              nativeEntries.set(entry.id, entry);
            }
          }
        }
        const { mounted: roleMounted, brief: roleBrief } = await this.install(
          dispatchDir,
          rolePackages[roleKey],
          { scope: roleKey },
        );
        const roleEntries = new Map(roleMounted.map((entry) => [entry.id, entry]));
        const allEntries = new Map([...nativeEntries, ...roleEntries]);
        const briefPackages = [
          ...shared.filter((pkg) => !allEntries.has(pkg.id)),
          ...roleBrief,
        ];
        const prompt = renderPrompt(
          combined.filter((pkg) => allEntries.has(pkg.id) || briefPackages.some((b) => b.id === pkg.id)),
          allEntries,
        );
        if (prompt.length === 0) {
          return envelope;
        }
        return {
          ...envelope,
          perTurnPrompt: `${envelope.perTurnPrompt}\n\n${prompt}`.trim(),
        };
      },
    };
  }

  /** Prepare Stage 3 audit overlay; only touches the dedicated audit directory. */
  async prepareStage3(
    taskMeta: TaskMeta,
    env: EnvironmentFingerprint | undefined,
    auditDir: string,
  ): Promise<Stage3SkillOverlay> {
    if (taskMeta.config.enableStageSkills === false) {
      return {
        prepareAuditEnvelope: async (envelope) => {
          await cleanupMountScope(auditDir, 'stage3');
          return envelope;
        },
      };
    }
    const warnings: string[] = [];
    const packages = await this.selectForStage(taskMeta, 'stage3', env, warnings);
    return {
      prepareAuditEnvelope: async (envelope, harness) => {
        if (packages.length === 0) {
          await cleanupMountScope(auditDir, 'stage3');
          return envelope;
        }
        const nativeDir = harnessNativeInstallDir(harness);
        const { mounted, brief } = await this.install(auditDir, packages, {
          scope: 'stage3',
          ...(nativeDir !== undefined ? { nativeInstallDirs: [nativeDir] } : {}),
        });
        const entries = new Map(mounted.map((entry) => [entry.id, entry]));
        const prompt = renderPrompt([...packages, ...brief], entries);
        const updatePaths = [
          ...envelope.readOnlyPaths.filter((p) => path.resolve(p) !== path.resolve(auditDir)),
          auditDir,
        ];
        return {
          ...envelope,
          workingDirectory: auditDir,
          readOnlyPaths: updatePaths,
          perTurnPrompt: `${envelope.perTurnPrompt}\n\n${prompt}`.trim(),
        };
      },
    };
  }
}

/** Loader warning sink used by daemon `system.info` when discovery partially fails. */
export async function listStageSkillSummaries(
  loader: StageSkillLoader,
  taskMeta?: TaskMeta,
): Promise<StageSkillSummary[]> {
  return loader.listAvailable(taskMeta);
}
