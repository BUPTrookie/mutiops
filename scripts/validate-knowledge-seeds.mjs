#!/usr/bin/env node
// Validate all built-in RAG / hardware-KB seeds:
// - Zod schema validity
// - global unique IDs
// - hardware mechanism lint (operator-agnostic / no source leak)
// - strict redaction scan (paths, private IPs, internal domains, tokens, employee IDs)
// - JSON summary of counts and language/chip distribution
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const ragEntry = path.join(repoRoot, 'packages', 'rag-engine', 'dist', 'index.js');
const contractsEntry = path.join(repoRoot, 'packages', 'contracts', 'dist', 'index.js');

try {
  await fs.access(ragEntry);
} catch {
  console.error(
    `Missing ${path.relative(repoRoot, ragEntry)}. Run "npm run build" before validating knowledge seeds.`,
  );
  process.exit(2);
}

const rag = await import(pathToFileURL(ragEntry).href);
const contracts = await import(pathToFileURL(contractsEntry).href);

const { RagDocumentSchema, HardwareMechanismEntrySchema } = contracts;
const { lintHardwareMechanism } = rag;

const docGroups = [
  {
    name: 'cann_static_specs (Ascend A5 extended)',
    expectedCollection: 'cann_static_specs',
    items: rag.ASCEND_EXTENDED_STATIC_SPECS ?? [],
  },
  {
    name: 'cann_static_specs (curated CANN + TileLang)',
    expectedCollection: 'cann_static_specs',
    items: rag.CURATED_CANN_TILELANG_STATIC_SPECS ?? [],
  },
  {
    name: 'cann_static_specs (Ascend A2 verified)',
    expectedCollection: 'cann_static_specs',
    items: rag.ASCEND_A2_VERIFIED_STATIC_SPECS ?? [],
    requireA2VerifiedMetadata: true,
  },
  {
    name: 'anti_patterns (Ascend C)',
    expectedCollection: 'anti_patterns',
    items: rag.ASCEND_SEED_ANTI_PATTERNS ?? [],
  },
  {
    name: 'anti_patterns (curated)',
    expectedCollection: 'anti_patterns',
    items: rag.CURATED_SEED_ANTI_PATTERNS ?? [],
  },
  {
    name: 'anti_patterns (Ascend A2 verified)',
    expectedCollection: 'anti_patterns',
    items: rag.ASCEND_A2_VERIFIED_ANTI_PATTERNS ?? [],
    requireA2VerifiedMetadata: true,
  },
  {
    name: 'refactor_experiences (curated)',
    expectedCollection: 'refactor_experiences',
    items: rag.CURATED_REFACTOR_EXPERIENCES ?? [],
  },
  {
    name: 'refactor_experiences (Ascend A2 verified)',
    expectedCollection: 'refactor_experiences',
    items: rag.ASCEND_A2_VERIFIED_EXPERIENCES ?? [],
    requireA2VerifiedMetadata: true,
  },
];

const hwGroups = [
  {
    name: 'hw_mechanisms (curated extended)',
    items: rag.ASCEND_EXTENDED_HARDWARE_MECHANISMS ?? [],
    enforceMinimalExample80: true,
  },
  {
    name: 'hw_mechanisms (Ascend A2 verified)',
    items: rag.ASCEND_A2_VERIFIED_HW_MECHANISMS ?? [],
    enforceMinimalExample80: true,
    requireA2Probe: true,
  },
];

const failures = [];
const seenIds = new Map();

function registerId(kind, id, groupName) {
  const key = `${kind}::${id}`;
  if (seenIds.has(key)) {
    failures.push(`duplicate ${kind} id "${id}" in ${groupName} and ${seenIds.get(key)}`);
  } else {
    seenIds.set(key, groupName);
  }
}

function normalizeKernelLanguage(doc) {
  const meta = doc?.metadata?.['kernelLanguage'];
  if (typeof meta === 'string' && meta.trim().length > 0) return meta.trim().toLowerCase();
  const tags = Array.isArray(doc?.tags) ? doc.tags : [];
  for (const tag of tags) {
    const norm = String(tag).trim().toLowerCase();
    if (norm === 'tilelang' || norm === 'ascendc') return norm;
  }
  return 'ascendc'; // legacy Ascend C docs predate explicit metadata
}

const REDACTION_PATTERNS = [
  { name: 'employee-id', regex: /\b[lL]\d{8}\b/g },
  { name: 'employee-id-label', regex: /工号\s*[:：]?\s*[A-Za-z0-9_-]+/g },
  { name: 'drive-path-backslash', regex: /[A-Za-z]:\\/g, rawSource: false },
  { name: 'drive-path-slash', regex: /[A-Za-z]:\//g, rawSource: false },
  {
    name: 'drive-path-raw',
    regex: /[A-Za-z]:[\\/](?:code|Users|home|mnt|root|tmp|personal|work|project|data)\b/gi,
    rawSource: true,
  },
  { name: 'unix-home-path', regex: /\/home\//g },
  { name: 'unix-mnt-path', regex: /\/mnt\//g },
  { name: 'unix-root-path', regex: /\/root\//g },
  { name: 'unix-users-path', regex: /\/Users\//g },
  { name: 'private-ip-10', regex: /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g },
  { name: 'private-ip-192', regex: /\b192\.168\.\d{1,3}\.\d{1,3}\b/g },
  { name: 'private-ip-172', regex: /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/g },
  {
    name: 'internal-domain',
    regex:
      /\b(?:[a-z0-9-]+\.)*(?:huawei|hisilicon|hisi|gitcode|intranet|internal|corp)\.(?:com|cn|net|io)\b/gi,
  },
  { name: 'token-sk', regex: /\bsk-[A-Za-z0-9_-]{8,}\b/g },
  { name: 'token-ghp', regex: /\bghp_[A-Za-z0-9]{10,}\b/g },
  { name: 'token-github-pat', regex: /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g },
  { name: 'token-aws', regex: /\bAKIA[0-9A-Z]{12,}\b/g },
  { name: 'token-bearer', regex: /\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi },
  {
    name: 'credential-assignment',
    regex: /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|password)\s*[:=]\s*['"]?[A-Za-z0-9._-]{6,}/gi,
  },
];

function scanTextForRedaction(text, where, { rawSource = false } = {}) {
  for (const pattern of REDACTION_PATTERNS) {
    const isRawOnly = pattern.rawSource === true;
    if (rawSource && pattern.rawSource === false) continue;
    if (!rawSource && isRawOnly) continue;
    const regex = pattern.regex;
    regex.lastIndex = 0;
    const matches = text.match(regex);
    if (matches && matches.length > 0) {
      failures.push(`redaction[${pattern.name}] hit in ${where}: ${matches.slice(0, 3).join(', ')}`);
    }
  }
}

function collectDocText(doc) {
  const fields = [
    doc.id,
    doc.title,
    doc.content,
    doc.remediation,
    doc.source,
    doc.operatorName,
    ...(Array.isArray(doc.tags) ? doc.tags : []),
  ];
  if (doc.metadata) fields.push(JSON.stringify(doc.metadata));
  return fields.filter((v) => typeof v === 'string').join('\n');
}

function collectHwText(entry) {
  const fields = [
    entry.id,
    entry.title,
    entry.mechanism,
    entry.minimalExample,
    ...(Array.isArray(entry.applicability) ? entry.applicability : []),
    ...(Array.isArray(entry.triggerSymptoms) ? entry.triggerSymptoms : []),
    ...(Array.isArray(entry.limitations) ? entry.limitations : []),
    ...(Array.isArray(entry.tags) ? entry.tags : []),
  ];
  return fields.filter((v) => typeof v === 'string').join('\n');
}

const collectionCounts = {
  cann_static_specs: 0,
  refactor_experiences: 0,
  anti_patterns: 0,
  hw_mechanisms: 0,
};
const kernelLanguageDistribution = {};
const staticTopicCounts = {};
const failureClassDistribution = {};
const hwChipDistribution = {};
const hwArchDistribution = {};
const hwCannDistribution = {};
const newGroupCounts = {};

for (const group of docGroups) {
  newGroupCounts[group.name] = group.items.length;
  for (const raw of group.items) {
    const parsed = RagDocumentSchema.safeParse(raw);
    if (!parsed.success) {
      failures.push(
        `schema failure in ${group.name} for id="${raw?.id ?? 'unknown'}": ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
      continue;
    }
    const doc = parsed.data;
    registerId('rag_doc', doc.id, group.name);
    if (group.requireA2VerifiedMetadata) {
      const metadata = doc.metadata ?? {};
      if (metadata.verifiedOnSilicon !== true) {
        failures.push(`A2 doc "${doc.id}" in ${group.name} missing metadata.verifiedOnSilicon=true`);
      }
      if (metadata.verifiedSoc !== 'Ascend910B3') {
        failures.push(`A2 doc "${doc.id}" in ${group.name} has invalid metadata.verifiedSoc`);
      }
      if (metadata.verifiedCannVersion !== '9.2.0') {
        failures.push(`A2 doc "${doc.id}" in ${group.name} has invalid metadata.verifiedCannVersion`);
      }
      if (typeof metadata.measuredEvidence !== 'string' || metadata.measuredEvidence.trim().length === 0) {
        failures.push(`A2 doc "${doc.id}" in ${group.name} missing metadata.measuredEvidence`);
      }
    }
    if (doc.collection !== group.expectedCollection) {
      failures.push(
        `collection mismatch in ${group.name} id="${doc.id}": expected ${group.expectedCollection}, got ${doc.collection}`,
      );
    }
    collectionCounts[doc.collection] = (collectionCounts[doc.collection] ?? 0) + 1;
    const lang = normalizeKernelLanguage(doc);
    kernelLanguageDistribution[lang] = (kernelLanguageDistribution[lang] ?? 0) + 1;
    if (doc.collection === 'cann_static_specs') {
      const topic = typeof doc.metadata?.['topic'] === 'string' ? doc.metadata['topic'] : 'untagged';
      staticTopicCounts[topic] = (staticTopicCounts[topic] ?? 0) + 1;
    }
    if (typeof doc.failureClass === 'string') {
      failureClassDistribution[doc.failureClass] = (failureClassDistribution[doc.failureClass] ?? 0) + 1;
    }
    scanTextForRedaction(collectDocText(doc), `${group.name} doc "${doc.id}"`);
  }
}

for (const group of hwGroups) {
  newGroupCounts[group.name] = group.items.length;
  for (const raw of group.items) {
    const parsed = HardwareMechanismEntrySchema.safeParse(raw);
    if (!parsed.success) {
      failures.push(
        `schema failure in ${group.name} for id="${raw?.id ?? 'unknown'}": ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
      continue;
    }
    const entry = parsed.data;
    registerId('hw_mechanism', entry.id, group.name);
    collectionCounts.hw_mechanisms += 1;
    const lint = lintHardwareMechanism(entry);
    if (!lint.passed) {
      failures.push(`lint failure in ${group.name} id="${entry.id}": ${lint.violations.join('; ')}`);
    }
    if (entry.status !== 'certified') {
      failures.push(`hw mechanism "${entry.id}" in ${group.name} is not certified (status=${entry.status})`);
    }
    if (
      entry.provenance.derivedFrom !== 'human' ||
      entry.provenance.author !== 'multiops-curated-kb'
    ) {
      // Legacy A5 seeds use multiops-hw-kb; only enforce on the curated group.
      if (group.enforceMinimalExample80) {
        failures.push(
          `hw mechanism "${entry.id}" has unexpected provenance: ${JSON.stringify(entry.provenance)}`,
        );
      }
    }
    if (group.enforceMinimalExample80) {
      const lineCount = entry.minimalExample.split(/\r?\n/).length;
      if (lineCount > 80) {
        failures.push(`hw mechanism "${entry.id}" minimalExample has ${lineCount} lines (> 80)`);
      }
    }
    if (group.requireA2Probe) {
      if (entry.soc !== 'Ascend910B3' || entry.arch !== 'dav-c220' || entry.cannVersion !== '9.2.0') {
        failures.push(
          `A2 hw mechanism "${entry.id}" in ${group.name} must target Ascend910B3/dav-c220/9.2.0`,
        );
      }
      if (!entry.probeResult || entry.probeResult.passed !== true) {
        failures.push(`A2 hw mechanism "${entry.id}" in ${group.name} missing passing probeResult`);
      }
      if (!entry.measuredEvidence) {
        failures.push(`A2 hw mechanism "${entry.id}" in ${group.name} missing measuredEvidence`);
      }
    }
    hwChipDistribution[entry.soc] = (hwChipDistribution[entry.soc] ?? 0) + 1;
    hwArchDistribution[entry.arch] = (hwArchDistribution[entry.arch] ?? 0) + 1;
    hwCannDistribution[entry.cannVersion] = (hwCannDistribution[entry.cannVersion] ?? 0) + 1;
    scanTextForRedaction(collectHwText(entry), `${group.name} entry "${entry.id}"`);
  }
}

// Also scan raw seed source files so comments cannot leak sensitive patterns.
const seedsDir = path.join(repoRoot, 'packages', 'rag-engine', 'src', 'seeds');
const seedFiles = (await fs.readdir(seedsDir)).filter((name) => name.endsWith('.ts')).sort();
for (const file of seedFiles) {
  const raw = await fs.readFile(path.join(seedsDir, file), 'utf8');
  scanTextForRedaction(raw, `seed source ${file}`, { rawSource: true });
}

const summary = {
  ok: failures.length === 0,
  collections: collectionCounts,
  newSeedGroupCounts: newGroupCounts,
  kernelLanguageDistribution,
  staticTopicCounts,
  failureClassDistribution,
  hwMechanisms: {
    archDistribution: hwArchDistribution,
    socDistribution: hwChipDistribution,
    cannVersionDistribution: hwCannDistribution,
  },
  scannedSeedSourceFiles: seedFiles.length,
  failureCount: failures.length,
  failures,
};

console.log(JSON.stringify(summary, null, 2));

if (failures.length > 0) {
  process.exit(1);
}
