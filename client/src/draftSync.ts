/** Client-only draft save decisions; no network, state mutation, or persistence. */
export interface DraftSave {
  sessionId: number;
  draftText: string;
  targetMemberIds: readonly number[];
}
interface DraftReply {
  accepted: boolean;
  draftRevision: number;
  serverDraftText: string;
  serverTargetIds: readonly number[];
}

export function canFlushDraft(
  draft: DraftSave, inFlight: ReadonlySet<number>, conflicts: ReadonlySet<number>,
): boolean {
  return !inFlight.has(draft.sessionId) && !conflicts.has(draft.sessionId);
}

export function settleDraftReply(draft: DraftSave, reply: DraftReply, currentRevision: number) {
  const sameTargets = () => {
    const sort = (ids: readonly number[]) => [...ids].sort((a, b) => a - b);
    const left = sort(draft.targetMemberIds);
    const right = sort(reply.serverTargetIds);
    return left.length === right.length && left.every((id, i) => id === right[i]);
  };
  if (reply.accepted || (draft.draftText === reply.serverDraftText && sameTargets())) {
    return { kind: "synced" as const, revision: Math.max(currentRevision, reply.draftRevision) };
  }
  // Keep the local base revision until the user chooses a conflict action.
  return { kind: "conflict" as const, revision: currentRevision };
}
