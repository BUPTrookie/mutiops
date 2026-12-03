import { FidelityRungStatsSchema } from '@multiops/contracts';
import {
  Stage2PublicBranchSnapshotSchema,
  Stage2PublicDagNodeSchema,
  Stage2PublicDeadEndSchema,
  Stage2PublicSnapshotSchema,
  Stage2PublicTriageEntrySchema,
  type Stage2PublicSnapshot,
} from '@multiops/stage2-spi';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function normalizeBranches(
  state: Record<string, unknown>,
): Stage2PublicSnapshot['branches'] | undefined {
  const activeBranchId = nonEmptyString(state['activeBranchId'])
    ? state['activeBranchId']
    : undefined;

  if (Array.isArray(state['branchPool'])) {
    const branches = state['branchPool']
      .map((entry) => {
        if (!isPlainRecord(entry) || !nonEmptyString(entry['branchId'])) {
          return undefined;
        }
        const parsed = Stage2PublicBranchSnapshotSchema.safeParse({
          branchId: entry['branchId'],
          status: nonEmptyString(entry['status']) ? entry['status'] : 'open',
          priorityScore:
            typeof entry['priorityScore'] === 'number' ? entry['priorityScore'] : undefined,
          bestLatencyUs:
            typeof entry['bestLatencyUs'] === 'number' ? entry['bestLatencyUs'] : undefined,
          bestCandidateRef: nonEmptyString(entry['bestCandidateRef'])
            ? entry['bestCandidateRef']
            : undefined,
          stagnationCount:
            typeof entry['stagnationCount'] === 'number' ? entry['stagnationCount'] : undefined,
          bottleneck: nonEmptyString(entry['bottleneck']) ? entry['bottleneck'] : undefined,
          mechanismSummary: nonEmptyString(entry['mechanismSummary'])
            ? entry['mechanismSummary']
            : undefined,
        });
        return parsed.success ? parsed.data : undefined;
      })
      .filter((b): b is NonNullable<typeof b> => b !== undefined);
    return branches.length > 0 ? branches : undefined;
  }

  const initialized = Array.isArray(state['initializedBranches'])
    ? state['initializedBranches'].filter(nonEmptyString)
    : [];
  const bestRecords = isPlainRecord(state['branchBestRecords']) ? state['branchBestRecords'] : {};
  const bestRefs = isPlainRecord(state['branchBestRefs']) ? state['branchBestRefs'] : {};
  const branchIds = Array.from(
    new Set([...initialized, ...Object.keys(bestRecords), ...Object.keys(bestRefs)]),
  );
  if (branchIds.length === 0) {
    return undefined;
  }

  const branches = branchIds
    .map((branchId) => {
      const record = isPlainRecord(bestRecords[branchId]) ? bestRecords[branchId] : undefined;
      const metrics = record && isPlainRecord(record['metrics']) ? record['metrics'] : undefined;
      const parsed = Stage2PublicBranchSnapshotSchema.safeParse({
        branchId,
        status: branchId === activeBranchId ? 'active' : 'open',
        bestLatencyUs:
          metrics && typeof metrics['medianLatencyUs'] === 'number'
            ? metrics['medianLatencyUs']
            : undefined,
        bestCandidateRef:
          (record && nonEmptyString(record['candidateRef']) ? record['candidateRef'] : undefined) ??
          (nonEmptyString(bestRefs[branchId]) ? bestRefs[branchId] : undefined),
        bottleneck:
          metrics && nonEmptyString(metrics['primaryBottleneck'])
            ? metrics['primaryBottleneck']
            : undefined,
        mechanismSummary:
          record && nonEmptyString(record['summary']) ? record['summary'] : undefined,
      });
      return parsed.success ? parsed.data : undefined;
    })
    .filter((b): b is NonNullable<typeof b> => b !== undefined);

  return branches.length > 0 ? branches : undefined;
}

function normalizeDagNodes(
  rawDecisions: unknown,
): Stage2PublicSnapshot['dagNodes'] | undefined {
  if (!Array.isArray(rawDecisions)) {
    return undefined;
  }
  const nodes = rawDecisions
    .map((entry) => {
      if (!isPlainRecord(entry) || !nonEmptyString(entry['id'])) {
        return undefined;
      }
      const action = nonEmptyString(entry['action']) ? entry['action'] : undefined;
      const parsed = Stage2PublicDagNodeSchema.safeParse({
        id: entry['id'],
        title: action ? `${entry['id']}: ${action}` : entry['id'],
        status: nonEmptyString(entry['status']) ? entry['status'] : 'pending',
        milestoneType: nonEmptyString(entry['phase']) ? entry['phase'] : undefined,
        dependsOn: Array.isArray(entry['dependsOn'])
          ? entry['dependsOn'].filter(nonEmptyString)
          : undefined,
        outcome: nonEmptyString(entry['status']) ? entry['status'] : undefined,
      });
      return parsed.success ? parsed.data : undefined;
    })
    .filter((n): n is NonNullable<typeof n> => n !== undefined);
  return nodes.length > 0 ? nodes : undefined;
}

function normalizeDeadEnds(
  rawDeadEnds: unknown,
): Stage2PublicSnapshot['deadEnds'] | undefined {
  if (!Array.isArray(rawDeadEnds)) {
    return undefined;
  }
  const deadEnds = rawDeadEnds
    .map((entry) => {
      if (!isPlainRecord(entry)) {
        return undefined;
      }
      const parsed = Stage2PublicDeadEndSchema.safeParse({
        direction: entry['direction'],
        reason: entry['reason'],
        round: typeof entry['round'] === 'number' ? entry['round'] : undefined,
      });
      return parsed.success ? parsed.data : undefined;
    })
    .filter((d): d is NonNullable<typeof d> => d !== undefined);
  return deadEnds.length > 0 ? deadEnds : undefined;
}

function normalizeTriageHistory(
  rawTriage: unknown,
): Stage2PublicSnapshot['triageHistory'] | undefined {
  if (!Array.isArray(rawTriage)) {
    return undefined;
  }
  const entries = rawTriage
    .map((entry) => {
      if (!isPlainRecord(entry)) {
        return undefined;
      }
      const parsed = Stage2PublicTriageEntrySchema.safeParse(entry);
      return parsed.success ? parsed.data : undefined;
    })
    .filter((t): t is NonNullable<typeof t> => t !== undefined);
  return entries.length > 0 ? entries : undefined;
}

/**
 * Safely normalize any persisted `strategy_state.json` payload into a
 * `Stage2PublicSnapshot`. Newer strategies persist `publicSnapshot` directly;
 * legacy checkpoints (missing that field, partially malformed, or empty) are
 * synthesized from their well-known structural fields without ever throwing.
 */
export function normalizeStage2PublicSnapshot(
  strategyState: unknown,
): Stage2PublicSnapshot | undefined {
  if (!isPlainRecord(strategyState)) {
    return undefined;
  }

  const direct = Stage2PublicSnapshotSchema.safeParse(strategyState['publicSnapshot']);
  if (direct.success) {
    return direct.data;
  }

  const recognizedKeys = [
    'activeBranchId',
    'branchPool',
    'initializedBranches',
    'branchBestRecords',
    'branchBestRefs',
    'decisions',
    'rungStats',
    'deadEndDirections',
    'triageHistory',
  ];
  if (!recognizedKeys.some((key) => strategyState[key] !== undefined)) {
    return undefined;
  }

  const snapshot: Record<string, unknown> = {};
  if (nonEmptyString(strategyState['strategyId'])) {
    snapshot['strategyId'] = strategyState['strategyId'];
  }
  if (nonEmptyString(strategyState['activeBranchId'])) {
    snapshot['activeBranchId'] = strategyState['activeBranchId'];
  }

  const branches = normalizeBranches(strategyState);
  if (branches) {
    snapshot['branches'] = branches;
  }
  const rungStats = FidelityRungStatsSchema.safeParse(strategyState['rungStats']);
  if (rungStats.success) {
    snapshot['rungStats'] = rungStats.data;
  }
  const deadEnds = normalizeDeadEnds(strategyState['deadEndDirections']);
  if (deadEnds) {
    snapshot['deadEnds'] = deadEnds;
  }
  const dagNodes = normalizeDagNodes(strategyState['decisions']);
  if (dagNodes) {
    snapshot['dagNodes'] = dagNodes;
  }
  const triageHistory = normalizeTriageHistory(strategyState['triageHistory']);
  if (triageHistory) {
    snapshot['triageHistory'] = triageHistory;
  }

  const parsed = Stage2PublicSnapshotSchema.safeParse(snapshot);
  return parsed.success ? parsed.data : undefined;
}
