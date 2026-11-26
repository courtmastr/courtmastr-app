// Downstream subtree of a bracket match (COR-01): only the matches this match fed through bracket links
// (winner and loser paths), transitively. Never "every match the participant appears in".

/**
 * Breadth-first walk from `matchId` over `nextOf` (the bracket links of a match, e.g. brackets-manager
 * `find.nextMatches`). Returns the downstream match ids in walk order, excluding `matchId` itself.
 */
export function collectDownstreamMatchIds(matchId: string, nextOf: (id: string) => readonly string[]): string[] {
  const seen = new Set<string>([matchId]);
  const order: string[] = [];
  const queue = [matchId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const next of nextOf(current)) {
      if (seen.has(next)) continue;
      seen.add(next);
      order.push(next);
      queue.push(next);
    }
  }
  return order;
}
