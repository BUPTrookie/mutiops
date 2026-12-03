/**
 * Acceptance rules for Stage 2 snapshot responses.
 *
 * A snapshot may only be applied when it belongs to the currently selected task, was
 * issued by the newest request for that task, and is not older than the last applied or
 * announced snapshot sequence. A response without a sequence is a legacy fallback and is
 * accepted only while no versioned snapshot is known.
 */
export function acceptStage2SnapshotResponse(params: {
  responseTaskId: string;
  selectedTaskId: string | undefined;
  responseSeq: number | undefined;
  minimumSeq: number;
  requestToken: number;
  currentToken: number;
}): boolean {
  if (params.selectedTaskId === undefined || params.responseTaskId !== params.selectedTaskId) {
    return false;
  }
  if (params.requestToken !== params.currentToken) {
    return false;
  }
  return params.responseSeq !== undefined
    ? params.responseSeq >= params.minimumSeq
    : params.minimumSeq < 0;
}

/**
 * A `stage2.snapshot_saved` notification raises the minimum acceptable sequence before
 * the refresh request is issued, so an in-flight older response can never overwrite it.
 */
export function advanceStage2SnapshotMinimum(
  currentMinimum: number,
  notifiedSeq: number | undefined,
): number {
  return typeof notifiedSeq === 'number' && Number.isFinite(notifiedSeq)
    ? Math.max(currentMinimum, notifiedSeq)
    : currentMinimum;
}
