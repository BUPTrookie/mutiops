import { describe, expect, it } from 'vitest';
import {
  acceptStage2SnapshotResponse,
  advanceStage2SnapshotMinimum,
} from '../src/renderer/lib/stage2-snapshot-gate.js';

const base = {
  responseTaskId: 'task-a',
  selectedTaskId: 'task-a',
  responseSeq: 2,
  minimumSeq: 2,
  requestToken: 1,
  currentToken: 1,
};

describe('Stage 2 snapshot response gating', () => {
  it('accepts the current task, request token and a fresh sequence', () => {
    expect(acceptStage2SnapshotResponse(base)).toBe(true);
    expect(acceptStage2SnapshotResponse({ ...base, responseSeq: 3 })).toBe(true);
  });

  it('rejects stale responses and responses for the previously selected task', () => {
    expect(acceptStage2SnapshotResponse({ ...base, responseSeq: 1 })).toBe(false);
    expect(acceptStage2SnapshotResponse({ ...base, responseTaskId: 'task-old' })).toBe(false);
    expect(acceptStage2SnapshotResponse({ ...base, selectedTaskId: 'task-b' })).toBe(false);
  });

  it('rejects an in-flight response from an older request after a refresh was issued', () => {
    expect(
      acceptStage2SnapshotResponse({ ...base, requestToken: 1, currentToken: 2 }),
    ).toBe(false);
  });

  it('rejects an unversioned legacy response once a snapshot sequence is known', () => {
    expect(acceptStage2SnapshotResponse({ ...base, responseSeq: undefined })).toBe(false);
    expect(
      acceptStage2SnapshotResponse({
        ...base,
        responseSeq: undefined,
        minimumSeq: -1,
      }),
    ).toBe(true);
  });

  it('drops the old A load after A→B→A even though the sequence floor resets', () => {
    // A load token 2, B switch/load advances to 4, returning to A advances to 6.
    expect(
      acceptStage2SnapshotResponse({
        responseTaskId: 'task-a',
        selectedTaskId: 'task-a',
        responseSeq: 4,
        minimumSeq: -1,
        requestToken: 2,
        currentToken: 6,
      }),
    ).toBe(false);
    expect(
      acceptStage2SnapshotResponse({
        responseTaskId: 'task-a',
        selectedTaskId: 'task-a',
        responseSeq: 8,
        minimumSeq: -1,
        requestToken: 6,
        currentToken: 6,
      }),
    ).toBe(true);
  });

  it('raises the acceptance floor from snapshot_saved notifications before refresh', () => {
    expect(advanceStage2SnapshotMinimum(-1, 1)).toBe(1);
    expect(advanceStage2SnapshotMinimum(1, 4)).toBe(4);
    expect(advanceStage2SnapshotMinimum(4, 2)).toBe(4);
    expect(advanceStage2SnapshotMinimum(4, undefined)).toBe(4);
    // Switching tasks resets the floor; an old notification cannot leak across tasks.
    const resetFloor = -1;
    expect(advanceStage2SnapshotMinimum(resetFloor, 9)).toBe(9);
    expect(
      acceptStage2SnapshotResponse({
        ...base,
        responseTaskId: 'task-b',
        selectedTaskId: 'task-b',
        responseSeq: 1,
        minimumSeq: resetFloor,
      }),
    ).toBe(true);
  });
});
