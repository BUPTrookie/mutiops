#!/usr/bin/env node
// Prune non-seed RAG entries that fail the "宁缺毋滥" quality gates and refresh indexes.
// Usage: node scripts/prune-rag-noise.mjs [--home <dir>] [--dry-run]
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const ragEntry = path.join(repoRoot, 'packages', 'rag-engine', 'dist', 'index.js');

function parseArgs(argv) {
  let home = path.join(os.homedir(), '.multiops');
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--home') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('missing value for --home');
      }
      home = path.resolve(value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--home=')) {
      const value = arg.slice('--home='.length);
      if (!value) throw new Error('missing value for --home');
      home = path.resolve(value);
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return { home, dryRun };
}

function metadataString(doc, key) {
  const value = doc.metadata?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function metadataNumber(doc, key) {
  const value = doc.metadata?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function contentField(content, label) {
  const prefix = `${label}:`;
  const line = String(content ?? '')
    .split(/\r?\n/)
    .find((entry) => entry.startsWith(prefix));
  if (!line) return undefined;
  const value = line.slice(prefix.length).trim();
  return value.length > 0 ? value : undefined;
}

function readAntiPatternDraft(doc) {
  const symptom =
    metadataString(doc, 'symptom') ??
    contentField(doc.content, '症状') ??
    doc.title ??
    '';
  const attemptedChange =
    metadataString(doc, 'attemptedChange') ??
    contentField(doc.content, '尝试改动') ??
    '';
  const rootCause =
    metadataString(doc, 'rootCause') ?? contentField(doc.content, '根因分析') ?? '';
  const remediation =
    metadataString(doc, 'remediation') ?? contentField(doc.content, '修复建议');
  const failureSourceRaw = metadataString(doc, 'failureSource');
  const failureSource =
    failureSourceRaw === 'tool' || failureSourceRaw === 'candidate'
      ? failureSourceRaw
      : undefined;
  return {
    symptom,
    attemptedChange,
    rootCause,
    ...(remediation ? { remediation } : {}),
    ...(failureSource ? { failureSource } : {}),
  };
}

function readRefactorDraft(doc) {
  const refactorAction =
    metadataString(doc, 'refactorAction') ?? contentField(doc.content, '重构动作') ?? '';
  const architectureSummary =
    metadataString(doc, 'architectureSummary') ??
    contentField(doc.content, '架构摘要') ??
    '';
  const etaHwAfter = metadataNumber(doc, 'etaHwAfter');
  const speedupVsVendor = metadataNumber(doc, 'speedupVsVendor');
  const deviceSpeedupVsBase = metadataNumber(doc, 'deviceSpeedupVsBase');
  const gainOpt = metadataNumber(doc, 'gainOpt');
  const speedupVsBase = metadataNumber(doc, 'speedupVsBase');
  return {
    refactorAction,
    architectureSummary,
    ...(etaHwAfter !== undefined ? { etaHwAfter } : {}),
    ...(speedupVsVendor !== undefined ? { speedupVsVendor } : {}),
    ...(deviceSpeedupVsBase !== undefined ? { deviceSpeedupVsBase } : {}),
    ...(gainOpt !== undefined ? { gainOpt } : {}),
    ...(speedupVsBase !== undefined ? { speedupVsBase } : {}),
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`prune-rag-noise: ${err instanceof Error ? err.message : 'invalid arguments'}`);
    process.exit(2);
  }
  try {
    await fs.access(ragEntry);
  } catch {
    console.error('prune-rag-noise: build output missing; run "npm run build" first');
    process.exit(2);
  }

  const rag = await import(pathToFileURL(ragEntry).href);
  const {
    LocalHybridRagEngine,
    evaluateAntiPatternQuality,
    evaluateRefactorExperienceQuality,
  } = rag;
  const seedIds = new Set([
    ...(rag.ASCEND_SEED_ANTI_PATTERNS ?? []),
    ...(rag.TILELANG_SEED_ANTI_PATTERNS ?? []),
    ...(rag.CURATED_SEED_ANTI_PATTERNS ?? []),
    ...(rag.CURATED_REFACTOR_EXPERIENCES ?? []),
  ].map((doc) => doc.id));
  const seedSources = new Set([
    ...(rag.ASCEND_SEED_ANTI_PATTERNS ?? []),
    ...(rag.TILELANG_SEED_ANTI_PATTERNS ?? []),
    ...(rag.CURATED_SEED_ANTI_PATTERNS ?? []),
    ...(rag.CURATED_REFACTOR_EXPERIENCES ?? []),
  ].map((doc) => doc.source));

  const isSeedDoc = (doc) =>
    doc.id.startsWith('seed-') ||
    doc.id.startsWith('curated-') ||
    seedIds.has(doc.id) ||
    (typeof doc.source === 'string' && seedSources.has(doc.source));

  const storeDir = path.join(options.home, 'rag_store');
  const engine = new LocalHybridRagEngine({ storeDir });
  await engine.initialize({ seedDefaultSpecs: true });

  const removals = [];
  let scanned = 0;

  for (const doc of engine.getCollectionDocuments('anti_patterns')) {
    if (isSeedDoc(doc)) continue;
    scanned += 1;
    const verdict = evaluateAntiPatternQuality(readAntiPatternDraft(doc));
    if (!verdict.accepted) {
      removals.push({ collection: 'anti_patterns', id: doc.id });
    }
  }

  for (const doc of engine.getCollectionDocuments('refactor_experiences')) {
    if (isSeedDoc(doc)) continue;
    scanned += 1;
    const verdict = evaluateRefactorExperienceQuality(readRefactorDraft(doc));
    if (!verdict.accepted) {
      removals.push({ collection: 'refactor_experiences', id: doc.id });
    }
  }

  let removed = 0;
  if (!options.dryRun) {
    for (const entry of removals) {
      const ok = await engine.deleteDocument(entry.collection, entry.id);
      if (ok) removed += 1;
    }
  } else {
    removed = removals.length;
  }
  await engine.waitForVectorIdle();

  const summary = {
    scanned,
    removed,
    kept: scanned - removed,
    removedIds: removals.map((entry) => entry.id),
    ...(options.dryRun ? { dryRun: true } : {}),
  };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

main().catch((err) => {
  const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'error';
  console.error(`prune-rag-noise failed: ${code}`);
  process.exit(1);
});
