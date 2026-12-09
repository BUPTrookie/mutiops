import type { FrozenSpecContract, ReopenPrice } from '@multiops/contracts';
import {
  DEFAULT_ASCEND_950DT_B_PEAK_BYTES_PER_SEC,
  DEFAULT_ASCEND_950DT_P_PEAK_OPS_PER_SEC,
} from './config.js';
import type {
  AscendDecisionNode,
  AscendMilestonePhase,
  AscendRoundTraceEntry,
  ForgeAscendCheckpoint,
  PackageProgress,
} from './types.js';

const PHASE_ORDER: Readonly<Record<AscendMilestonePhase, number>> = {
  M0: 0,
  M1: 1,
  M2: 2,
  M3: 3,
};

const PLACEHOLDER_REGEX = /\[PLACEHOLDER\s*:([^\]]+)\]/gi;
const RESTORED_REGEX = /\[RESTORED\s*:([^\]]+)\]/gi;
const PART_PROGRESS_REGEX = /\bpart\s+(\d+)\s+of\s+(\d+)\b/i;

/**
 * Compute the transitive reopen closure along downstream `dependsOn` (`⇐`)
 * and symmetric `companions` (`⊗`) edges.
 *
 * Affected nodes (except `dead_end`) transition to `'reopened'`, while
 * unaffected verified `'kept'` nodes stay untouched (prefix reuse).
 */
export function computeReopenClosure(
  decisions: readonly AscendDecisionNode[],
  changedIds: readonly string[],
): AscendDecisionNode[] {
  const nodeMap = new Map<string, AscendDecisionNode>();
  const dependents = new Map<string, Set<string>>();
  const companions = new Map<string, Set<string>>();

  for (const node of decisions) {
    nodeMap.set(node.id, node);
    if (!dependents.has(node.id)) {
      dependents.set(node.id, new Set());
    }
    if (!companions.has(node.id)) {
      companions.set(node.id, new Set());
    }
  }

  for (const node of decisions) {
    for (const depId of node.dependsOn) {
      if (!dependents.has(depId)) {
        dependents.set(depId, new Set());
      }
      dependents.get(depId)!.add(node.id);
    }
    for (const compId of node.companions) {
      if (!companions.has(compId)) {
        companions.set(compId, new Set());
      }
      companions.get(node.id)!.add(compId);
      companions.get(compId)!.add(node.id);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [];
  for (const id of changedIds) {
    if (nodeMap.has(id) && !visited.has(id)) {
      visited.add(id);
      queue.push(id);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const depChild of dependents.get(current) ?? []) {
      if (nodeMap.has(depChild) && !visited.has(depChild)) {
        visited.add(depChild);
        queue.push(depChild);
      }
    }
    for (const compPeer of companions.get(current) ?? []) {
      if (nodeMap.has(compPeer) && !visited.has(compPeer)) {
        visited.add(compPeer);
        queue.push(compPeer);
      }
    }
  }

  return decisions.map((node) => {
    if (!visited.has(node.id) || node.status === 'dead_end') {
      return { ...node, dependsOn: [...node.dependsOn], companions: [...node.companions] };
    }
    return {
      ...node,
      dependsOn: [...node.dependsOn],
      companions: [...node.companions],
      status: 'reopened',
    };
  });
}

function buildReopenClosureIds(
  decisions: readonly AscendDecisionNode[],
  changedIds: readonly string[],
): Set<string> {
  const nodeMap = new Map(decisions.map((node) => [node.id, node]));
  const dependents = new Map<string, Set<string>>();
  const companions = new Map<string, Set<string>>();
  for (const node of decisions) {
    dependents.set(node.id, dependents.get(node.id) ?? new Set());
    companions.set(node.id, companions.get(node.id) ?? new Set());
  }
  for (const node of decisions) {
    for (const depId of node.dependsOn) {
      dependents.set(depId, dependents.get(depId) ?? new Set());
      dependents.get(depId)!.add(node.id);
    }
    for (const compId of node.companions) {
      companions.set(compId, companions.get(compId) ?? new Set());
      companions.get(node.id)!.add(compId);
      companions.get(compId)!.add(node.id);
    }
  }
  const visited = new Set<string>();
  const queue = changedIds.filter((id) => nodeMap.has(id));
  for (const id of queue) visited.add(id);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of dependents.get(current) ?? []) {
      if (nodeMap.has(next) && !visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
    for (const next of companions.get(current) ?? []) {
      if (nodeMap.has(next) && !visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited;
}

export function validateM0ReopenGuard(
  decisions: readonly AscendDecisionNode[],
  targetIds: readonly string[],
  opts: {
    m0Frozen: boolean;
    enableM0HardFreeze: boolean;
    reopenPrice?: ReopenPrice;
  },
): { allowed: boolean; touchesM0: boolean; reason?: string } {
  const closure = buildReopenClosureIds(decisions, targetIds);
  const touchesM0 = decisions.some(
    (node) => closure.has(node.id) && node.phase === 'M0',
  );
  if (!touchesM0 || !opts.m0Frozen || !opts.enableM0HardFreeze) {
    return { allowed: true, touchesM0 };
  }
  const price = opts.reopenPrice;
  const grounded =
    price !== undefined &&
    price.source.trim().length > 0 &&
    price.metricSummary.trim().length > 0;
  if (!grounded) {
    return {
      allowed: false,
      touchesM0: true,
      reason:
        'M0 is hard-frozen; structural reopen requires a grounded reopenPrice (measured evidence / kb_entry / lever_pricing).',
    };
  }
  return { allowed: true, touchesM0: true };
}

export function isEligibleCompanionExemption(
  batch: readonly AscendDecisionNode[],
  _allDecisions: readonly AscendDecisionNode[],
  packageProgress: PackageProgress | undefined,
): boolean {
  if (!packageProgress || packageProgress.k >= packageProgress.n) {
    return false;
  }
  return batch.length > 1 || batch.some((node) => node.companions.length > 0);
}

function isRunnableStatus(status: AscendDecisionNode['status']): boolean {
  return status === 'pending' || status === 'reopened';
}

function isDependencySatisfied(
  depNode: AscendDecisionNode | undefined,
  consumerPhase: AscendMilestonePhase,
): boolean {
  if (!depNode) {
    return false;
  }
  if (depNode.status === 'kept') {
    return true;
  }
  // Pre-green M0 scaffold nodes satisfy upstream dependencies for M0 gates/steps,
  // while M1..M3 always require upstream nodes to be strictly 'kept'.
  if (consumerPhase === 'M0' && depNode.phase === 'M0' && depNode.status === 'scaffold') {
    return true;
  }
  return false;
}

function buildSymmetricCompanionMap(
  decisions: readonly AscendDecisionNode[],
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const node of decisions) {
    if (!map.has(node.id)) {
      map.set(node.id, new Set());
    }
  }
  for (const node of decisions) {
    for (const compId of node.companions) {
      if (!map.has(compId)) {
        continue;
      }
      map.get(node.id)!.add(compId);
      map.get(compId)!.add(node.id);
    }
  }
  return map;
}

function collectCompanionComponent(
  startId: string,
  companionMap: ReadonlyMap<string, Set<string>>,
): Set<string> {
  const component = new Set<string>([startId]);
  const queue = [startId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const peer of companionMap.get(cur) ?? []) {
      if (!component.has(peer)) {
        component.add(peer);
        queue.push(peer);
      }
    }
  }
  return component;
}

/**
 * Select the next topologically ready decision node (or full `⊗` companion batch
 * when a ready node has companion peers that are also runnable and satisfied).
 */
export function pickReadyDecisionBatch(
  decisions: readonly AscendDecisionNode[],
): AscendDecisionNode[] {
  const nodeMap = new Map<string, AscendDecisionNode>();
  const indexMap = new Map<string, number>();
  decisions.forEach((node, idx) => {
    nodeMap.set(node.id, node);
    indexMap.set(node.id, idx);
  });

  const isNodeReady = (node: AscendDecisionNode, ignoredDeps?: ReadonlySet<string>): boolean => {
    if (!isRunnableStatus(node.status)) {
      return false;
    }
    return node.dependsOn.every(
      (depId) => ignoredDeps?.has(depId) || isDependencySatisfied(nodeMap.get(depId), node.phase),
    );
  };

  const readyNodes = decisions
    .filter((node) => isNodeReady(node))
    .sort((a, b) => {
      const phaseDiff = PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase];
      if (phaseDiff !== 0) {
        return phaseDiff;
      }
      return (indexMap.get(a.id) ?? 0) - (indexMap.get(b.id) ?? 0);
    });

  if (readyNodes.length === 0) {
    return [];
  }

  const head = readyNodes[0]!;
  const companionMap = buildSymmetricCompanionMap(decisions);
  const componentIds = collectCompanionComponent(head.id, companionMap);

  if (componentIds.size <= 1) {
    return [head];
  }

  const runnablePeers = Array.from(componentIds)
    .map((id) => nodeMap.get(id))
    .filter((n): n is AscendDecisionNode => Boolean(n && isRunnableStatus(n.status)))
    .sort((a, b) => (indexMap.get(a.id) ?? 0) - (indexMap.get(b.id) ?? 0));

  const allPeersReady = runnablePeers.every((peer) => isNodeReady(peer, componentIds));
  if (allPeersReady && runnablePeers.length > 0) {
    return runnablePeers;
  }

  return [head];
}

/**
 * Check whether any non-dead-end decision node still carries an unresolved `[PLACEHOLDER: ...]` marker.
 */
export function hasUnresolvedPlaceholders(decisions: readonly AscendDecisionNode[]): boolean {
  for (const node of decisions) {
    if (node.status === 'dead_end') {
      continue;
    }
    const haystack = [node.placeholderNote ?? '', node.action, node.purpose].join('\n');
    PLACEHOLDER_REGEX.lastIndex = 0;
    if (PLACEHOLDER_REGEX.test(haystack)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract `[PLACEHOLDER: tag]` identifiers from free-form text.
 */
export function extractPlaceholderTags(text: string): string[] {
  const tags: string[] = [];
  PLACEHOLDER_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_REGEX.exec(text)) !== null) {
    const tag = match[1]?.trim();
    if (tag) {
      tags.push(tag);
    }
  }
  return tags;
}

/**
 * Extract `[RESTORED: tag]` identifiers from free-form text.
 */
export function extractRestoredTags(text: string): string[] {
  const tags: string[] = [];
  RESTORED_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RESTORED_REGEX.exec(text)) !== null) {
    const tag = match[1]?.trim();
    if (tag) {
      tags.push(tag);
    }
  }
  return tags;
}

/**
 * Extract `part k of n` companion package progress from Subagent output text.
 */
export function extractPackageProgress(text: string): PackageProgress | undefined {
  const match = PART_PROGRESS_REGEX.exec(text);
  if (!match) {
    return undefined;
  }
  const k = Number(match[1]);
  const n = Number(match[2]);
  if (!Number.isInteger(k) || !Number.isInteger(n) || k <= 0 || n <= 0 || k > n) {
    return undefined;
  }
  return { k, n };
}

/**
 * Detect `constant_output_flag`: returns `true` when the trailing `window` trace entries
 * are all `REVERT` with the exact same non-empty `errorFingerprint`.
 */
export function detectConstantOutputError(
  trace: readonly AscendRoundTraceEntry[],
  window = 3,
): boolean {
  if (window <= 0 || trace.length < window) {
    return false;
  }
  const tail = trace.slice(-window);
  const firstFp = tail[0]?.errorFingerprint?.trim();
  if (!firstFp) {
    return false;
  }
  return tail.every(
    (entry) => entry.verdict === 'REVERT' && entry.errorFingerprint?.trim() === firstFp,
  );
}

export interface SegmentPlateauResult {
  isPlateau: boolean;
  stagnantRounds: number;
  roundsEvaluated: number;
  bestInSegmentUs?: number;
  maxRecentGainPct: number;
  reason: string;
}

/**
 * Noise-aware segment plateau detector: evaluates only trace entries from `startRound` onward
 * and skips in-flight companion package steps (`part k of n` where `k < n`).
 */
export function detectSegmentPlateau(
  trace: readonly AscendRoundTraceEntry[],
  windowW: number,
  minGainPct: number,
  startRound: number,
): SegmentPlateauResult {
  const segmentEntries = trace.filter((entry) => {
    if (entry.round < startRound) {
      return false;
    }
    if (entry.packageProgress && entry.packageProgress.k < entry.packageProgress.n) {
      return false;
    }
    return true;
  });

  let bestInSegmentUs: number | undefined;
  let stagnantRounds = 0;
  const recentGains: number[] = [];

  for (const entry of segmentEntries) {
    const lat = entry.metrics?.medianLatencyUs;
    if (entry.verdict === 'KEEP' && lat !== undefined && lat > 0) {
      if (bestInSegmentUs === undefined) {
        bestInSegmentUs = lat;
        stagnantRounds = 0;
        recentGains.push(100);
      } else {
        const gainPct = ((bestInSegmentUs - lat) / bestInSegmentUs) * 100;
        recentGains.push(Math.max(0, gainPct));
        if (lat < bestInSegmentUs) {
          bestInSegmentUs = lat;
        }
        if (gainPct >= minGainPct) {
          stagnantRounds = 0;
        } else {
          stagnantRounds += 1;
        }
      }
    } else if (entry.verdict === 'REVERT' || bestInSegmentUs !== undefined) {
      stagnantRounds += 1;
      recentGains.push(0);
    }
  }

  const trailingGains = recentGains.slice(-windowW);
  const maxRecentGainPct = trailingGains.length > 0 ? Math.max(...trailingGains) : 0;
  const isPlateau = stagnantRounds >= windowW;

  return {
    isPlateau,
    stagnantRounds,
    roundsEvaluated: segmentEntries.length,
    bestInSegmentUs,
    maxRecentGainPct,
    reason: isPlateau
      ? `Segment plateau reached (${stagnantRounds}/${windowW} rounds below ${minGainPct}% gain from round ${startRound})`
      : `Segment active (${stagnantRounds}/${windowW} stagnant rounds from round ${startRound})`,
  };
}

export interface RooflineFloorResult {
  tFloorUs: number;
  opsFloorUs: number;
  bytesFloorUs: number;
  arithmeticIntensity: number;
  ridgePoint: number;
  regime: 'compute_bound' | 'memory_bound';
  targetLatencyUs?: number;
  infeasible: boolean;
}

/**
 * Compute optimistic Roofline hardware lower bound `t_floor_us = max(ops / pPeak, minBytes / bPeak) * 1e6`
 * and determine whether explicit target latency is physically infeasible (`t_floor_us > targetLatencyUs * 1.2`).
 */
export function computeRooflineFloorUs(
  contract: Readonly<FrozenSpecContract>,
  pPeak = DEFAULT_ASCEND_950DT_P_PEAK_OPS_PER_SEC,
  bPeak = DEFAULT_ASCEND_950DT_B_PEAK_BYTES_PER_SEC,
): RooflineFloorResult {
  const { ops, minBytes } = contract.theoreticalCost;
  const opsFloorUs = (ops / pPeak) * 1e6;
  const bytesFloorUs = (minBytes / bPeak) * 1e6;
  const tFloorUs = Math.max(opsFloorUs, bytesFloorUs);
  const arithmeticIntensity = minBytes > 0 ? ops / minBytes : 0;
  const ridgePoint = pPeak / bPeak;
  const regime = opsFloorUs >= bytesFloorUs ? 'compute_bound' : 'memory_bound';

  const targetLatencyUs =
    contract.deliveryMode.kind === 'explicit_target'
      ? contract.deliveryMode.targetLatencyUs
      : undefined;
  const infeasible = targetLatencyUs !== undefined && tFloorUs > targetLatencyUs * 1.2;

  return {
    tFloorUs,
    opsFloorUs,
    bytesFloorUs,
    arithmeticIntensity,
    ridgePoint,
    regime,
    targetLatencyUs,
    infeasible,
  };
}

export type PendingPatchVerdict = 'KEEP_PATCH' | 'HOLD_PATCH' | 'REVERT_PATCH';

export interface PendingPatchJudgment {
  verdict: PendingPatchVerdict;
  gainPct?: number;
  patchBestUs?: number;
  reason: string;
}

/**
 * Judge a transactional outer-loop patch segment (`openPendingPatch`) after execution:
 * - `KEEP_PATCH`: patch achieved latency gain `>= minGainPct` over `bestBeforeUs` (or turned green).
 * - `HOLD_PATCH`: patch is still in-flight (`part k of n` with `k < n`) or achieved positive gain `< minGainPct`.
 * - `REVERT_PATCH`: patch failed to produce a green improvement or regressed relative to `bestBeforeUs`.
 */
export function judgePendingPatch(
  state: Pick<ForgeAscendCheckpoint, 'openPendingPatch' | 'globalBest' | 'trace'>,
  minGainPct: number,
): PendingPatchJudgment {
  const patch = state.openPendingPatch;
  if (!patch) {
    return {
      verdict: 'HOLD_PATCH',
      reason: 'No open pending patch transaction.',
    };
  }

  const patchEntries = state.trace.filter(
    (entry) => entry.round >= patch.startRound && entry.branchId === patch.targetBranchId,
  );

  if (patchEntries.length === 0) {
    return {
      verdict: 'HOLD_PATCH',
      reason: `Patch ${patch.patchId} has not recorded any rounds yet.`,
    };
  }

  const lastEntry = patchEntries[patchEntries.length - 1];
  if (lastEntry?.packageProgress && lastEntry.packageProgress.k < lastEntry.packageProgress.n) {
    return {
      verdict: 'HOLD_PATCH',
      reason: `Patch ${patch.patchId} has in-flight companion package (${lastEntry.packageProgress.k}/${lastEntry.packageProgress.n}).`,
    };
  }

  const keptLatencies = patchEntries
    .filter((e) => e.verdict === 'KEEP' && e.metrics?.medianLatencyUs !== undefined)
    .map((e) => e.metrics!.medianLatencyUs!);

  const patchBestUs = keptLatencies.length > 0 ? Math.min(...keptLatencies) : undefined;

  if (patch.bestBeforeUs === undefined) {
    if (patchBestUs !== undefined) {
      return {
        verdict: 'KEEP_PATCH',
        patchBestUs,
        reason: `Patch ${patch.patchId} achieved first green baseline at ${patchBestUs.toFixed(2)}us.`,
      };
    }
    return {
      verdict: 'REVERT_PATCH',
      reason: `Patch ${patch.patchId} failed to establish a green baseline.`,
    };
  }

  if (patchBestUs === undefined) {
    return {
      verdict: 'REVERT_PATCH',
      reason: `Patch ${patch.patchId} produced no verified KEEP candidate against pre-patch ${patch.bestBeforeUs.toFixed(2)}us.`,
    };
  }

  const gainPct = ((patch.bestBeforeUs - patchBestUs) / patch.bestBeforeUs) * 100;
  if (gainPct >= minGainPct) {
    return {
      verdict: 'KEEP_PATCH',
      gainPct,
      patchBestUs,
      reason: `Patch ${patch.patchId} improved latency by ${gainPct.toFixed(2)}% (${patch.bestBeforeUs.toFixed(2)}us -> ${patchBestUs.toFixed(2)}us >= ${minGainPct}%).`,
    };
  }

  if (gainPct > 0) {
    return {
      verdict: 'HOLD_PATCH',
      gainPct,
      patchBestUs,
      reason: `Patch ${patch.patchId} achieved marginal gain ${gainPct.toFixed(2)}% (< ${minGainPct}% noise floor) without regression.`,
    };
  }

  return {
    verdict: 'REVERT_PATCH',
    gainPct,
    patchBestUs,
    reason: `Patch ${patch.patchId} regressed or gave zero gain (${gainPct.toFixed(2)}% vs pre-patch ${patch.bestBeforeUs.toFixed(2)}us).`,
  };
}
