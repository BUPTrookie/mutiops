#!/usr/bin/env node
// Prune non-seed RAG entries that fail the "宁缺毋滥" quality gates and refresh indexes.
// Use --sync-seeds to remove stale built-in seed documents from all collections,
// preserve task-sedimented documents, and re-seed current built-ins.
// Usage: node scripts/prune-rag-noise.mjs [--home <dir>] [--dry-run] [--sync-seeds]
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
  let syncSeeds = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--sync-seeds') {
      syncSeeds = true;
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
  return { home, dryRun, syncSeeds };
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
  const currentSeedDocs = [
    ...(rag.ASCEND_EXTENDED_STATIC_SPECS ?? []),
    ...(rag.CURATED_CANN_TILELANG_STATIC_SPECS ?? []),
    ...(rag.ASCEND_A2_VERIFIED_STATIC_SPECS ?? []),
    ...(rag.ASCEND_SEED_ANTI_PATTERNS ?? []),
    ...(rag.CURATED_SEED_ANTI_PATTERNS ?? []),
    ...(rag.ASCEND_A2_VERIFIED_ANTI_PATTERNS ?? []),
    ...(rag.CURATED_REFACTOR_EXPERIENCES ?? []),
    ...(rag.ASCEND_A2_VERIFIED_EXPERIENCES ?? []),
  ];
  const currentHwSeeds = [
    ...(rag.ASCEND_EXTENDED_HARDWARE_MECHANISMS ?? []),
    ...(rag.ASCEND_A2_VERIFIED_HW_MECHANISMS ?? []),
  ];
  const seedIds = new Set(currentSeedDocs.map((doc) => doc.id));
  const seedSources = new Set(currentSeedDocs.map((doc) => doc.source));
  const hwSeedIds = new Set(currentHwSeeds.map((entry) => entry.id));

  const isSeedDoc = (doc) =>
    doc.id.startsWith('seed-') ||
    doc.id.startsWith('curated-') ||
    seedIds.has(doc.id) ||
    (typeof doc.source === 'string' && seedSources.has(doc.source));

  const storeDir = path.join(options.home, 'rag_store');
  const engine = new LocalHybridRagEngine({ storeDir });

  if (options.syncSeeds) {
    const RAG_SEED_PREFIXES = [
      'cann-spec-',
      'tilelang-',
      'ascend-a5-',
      'ascend-a2-',
      'ascend-ub-',
      'ascend-vec-',
      'ascend-cube-',
      'ascend-sync-',
      'ascend-msprof-',
      'ascend-ap-',
      'curated-',
    ];
    const BUILTIN_SOURCE_PATTERNS = [
      /^CANN 8\.5 /,
      /^CANN 9\.3 /,
      /^Ascend 950 /,
      /^TileLang /,
      /^Curated /,
      /^Ascend C Engineering Anti-Pattern Seed/,
    ];
    const hasTaskLineage = (doc) =>
      Boolean(
        doc.taskId ||
          doc.originStage ||
          doc.operationId ||
          doc.candidateRef ||
          doc.lineageId ||
          (typeof doc.source === 'string' && /^stage[23]_/.test(doc.source)),
      );
    const isStaleBuiltinRagSeed = (doc) => {
      if (seedIds.has(doc.id) || hasTaskLineage(doc)) return false;
      if (RAG_SEED_PREFIXES.some((prefix) => doc.id.startsWith(prefix))) return true;
      return (
        typeof doc.source === 'string' &&
        BUILTIN_SOURCE_PATTERNS.some((pattern) => pattern.test(doc.source))
      );
    };
    const isStaleBuiltinHwSeed = (entry) => {
      if (hwSeedIds.has(entry.id)) return false;
      const provenance = entry.provenance ?? {};
      if (provenance.taskId || provenance.candidateRef) return false;
      return (
        provenance.derivedFrom === 'human' &&
        (provenance.author === 'multiops-curated-kb' || provenance.author === 'multiops-hw-kb')
      );
    };
    const snapshot = (target) => {
      const stats = target.getStats();
      return {
        cann_static_specs: stats.collections.cann_static_specs,
        anti_patterns: stats.collections.anti_patterns,
        refactor_experiences: stats.collections.refactor_experiences,
        hw_mechanisms: stats.collections.hw_mechanisms,
        vectorCount: stats.vectorCount,
      };
    };

    await engine.initialize({ seedDefaultSpecs: false });
    const before = snapshot(engine);
    const removals = [];
    for (const collection of ['cann_static_specs', 'anti_patterns', 'refactor_experiences']) {
      for (const doc of engine.getCollectionDocuments(collection)) {
        if (isStaleBuiltinRagSeed(doc)) {
          removals.push({ collection, id: doc.id });
        }
      }
    }
    for (const entry of engine.listHardwareMechanisms()) {
      if (isStaleBuiltinHwSeed(entry)) {
        removals.push({ collection: 'hw_mechanisms', id: entry.id });
      }
    }

    const removedByCollection = {
      cann_static_specs: 0,
      anti_patterns: 0,
      refactor_experiences: 0,
      hw_mechanisms: 0,
    };
    for (const removal of removals) {
      removedByCollection[removal.collection] += 1;
    }

    if (options.dryRun) {
      const existingRagIds = new Set();
      for (const collection of ['cann_static_specs', 'anti_patterns', 'refactor_experiences']) {
        for (const doc of engine.getCollectionDocuments(collection)) {
          existingRagIds.add(`${collection}::${doc.id}`);
        }
      }
      const existingHwIds = new Set(engine.listHardwareMechanisms().map((entry) => entry.id));
      const after = { ...before };
      for (const collection of Object.keys(removedByCollection)) {
        after[collection] -= removedByCollection[collection];
        if (collection === 'hw_mechanisms') {
          after[collection] += currentHwSeeds.filter((entry) => !existingHwIds.has(entry.id)).length;
        } else {
          after[collection] += currentSeedDocs.filter(
            (doc) => doc.collection === collection && !existingRagIds.has(`${collection}::${doc.id}`),
          ).length;
        }
      }
      // Planned counts only; vectorCount refresh requires a non-dry-run pass.
      delete after.vectorCount;
      process.stdout.write(
        `${JSON.stringify({
          mode: 'sync-seeds',
          dryRun: true,
          before,
          removed: removals.length,
          removedByCollection,
          removedIds: removals.map((entry) => entry.id),
          afterPlannedCollections: after,
        })}\n`,
      );
      return;
    }

    let removed = 0;
    for (const removal of removals) {
      const ok = await engine.deleteDocument(removal.collection, removal.id);
      if (ok) removed += 1;
    }
    await engine.waitForVectorIdle();
    await engine.initialize({ seedDefaultSpecs: true });
    await engine.waitForVectorIdle();
    const after = snapshot(engine);
    const removedIds = removals.map((entry) => entry.id);
    process.stdout.write(
      `${JSON.stringify({
        mode: 'sync-seeds',
        before,
        removed,
        removedByCollection,
        removedIds,
        after,
        reinitialized: true,
        seedCounts: {
          cann_static_specs: currentSeedDocs.filter((doc) => doc.collection === 'cann_static_specs').length,
          anti_patterns: currentSeedDocs.filter((doc) => doc.collection === 'anti_patterns').length,
          refactor_experiences: currentSeedDocs.filter((doc) => doc.collection === 'refactor_experiences').length,
          hw_mechanisms: currentHwSeeds.length,
        },
      })}\n`,
    );
    return;
  }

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
