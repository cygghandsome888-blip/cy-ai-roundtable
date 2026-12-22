type RowIdentity = { sessionId: number; key: string };
export type LocalQueueRow = RowIdentity & { status: "sending" | "failed"; error: string };

export function sameQueueRow(row: RowIdentity, other: RowIdentity): boolean {
  return row.sessionId === other.sessionId && row.key === other.key;
}

export function settleLocalQueue<T extends LocalQueueRow>(
  rows: T[], submitted: RowIdentity, error?: string,
): T[] {
  if (error === undefined) return rows.filter(row => !sameQueueRow(row, submitted));
  return rows.map(row => sameQueueRow(row, submitted) ? { ...row, status: "failed", error } : row);
}

/** A quote copy either fits completely in the target session or isn't made. */
export function mergeRecoveredQuotes<Q extends { sessionId: number }>(
  current: readonly Q[], incoming: readonly Q[], sessionId: number, limit: number,
  keyOf: (quote: Q) => string,
): Q[] | null {
  const existing = current.filter(quote => quote.sessionId === sessionId);
  const keys = new Set(existing.map(keyOf));
  const added: Q[] = [];
  for (const quote of incoming) {
    if (quote.sessionId !== sessionId) return null;
    const key = keyOf(quote);
    if (keys.has(key)) continue;
    if (existing.length + added.length >= limit) return null;
    keys.add(key);
    added.push(quote);
  }
  return [...current, ...added];
}
