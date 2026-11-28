/**
 * usePlayerMatchHistory
 *
 * Loads a global player's match history across all tournaments from GET /players/{playerId}/history. The server
 * resolves registrations, opponents and partners, so the SPA only maps the entries.
 *
 * Architecture:
 *  - fetchPlayerMatchHistory is a pure async function (testable without Vue mocks).
 *  - usePlayerMatchHistory is the Vue composable wrapper for component consumption.
 */

import { ref, type Ref } from 'vue';
import { useAsyncOperation } from '@/composables/useAsyncOperation';
import { api, call, collectPages, toDate, type Schema } from '@/services/api';
import type { TournamentHistoryEntry } from '@/types';

const mapHistoryEntry = (e: Schema<'TournamentHistoryEntry'>): TournamentHistoryEntry => ({
  tournamentId: e.tournamentId,
  tournamentName: e.tournamentName,
  startDate: toDate(e.startDate) ?? new Date(0),
  sport: e.sport ?? null,
  categoryId: e.categoryId,
  categoryName: e.categoryName,
  categoryType: e.categoryType,
  registrationId: e.registrationId,
  matches: e.matches.map((m) => ({
    matchId: m.matchId,
    opponentName: m.opponentName,
    partnerName: m.partnerName,
    scores: m.scores.map((g) => ({ gameNumber: g.gameNumber, score1: g.score1, score2: g.score2, isComplete: g.isComplete, ...(g.winnerId ? { winnerId: g.winnerId } : {}) })),
    result: m.result,
    completedAt: toDate(m.completedAt),
    categoryType: m.categoryType,
  })),
});

// ---------------------------------------------------------------------------
// Pure async function — the testable core
// ---------------------------------------------------------------------------

export async function fetchPlayerMatchHistory(
  globalPlayerId: string
): Promise<TournamentHistoryEntry[]> {
  const items = await collectPages((cursor) =>
    call(api.GET('/players/{playerId}/history', { params: { path: { playerId: globalPlayerId }, query: { cursor, limit: 100 } } }), { toast: false }),
  );
  const entries = items.map(mapHistoryEntry);
  // Newest tournament first.
  entries.sort((a, b) => b.startDate.getTime() - a.startDate.getTime());
  return entries;
}

// ---------------------------------------------------------------------------
// Vue composable wrapper
// ---------------------------------------------------------------------------

export function usePlayerMatchHistory(): {
  history: Ref<TournamentHistoryEntry[]>;
  loading: Ref<boolean>;
  error: Ref<string | null>;
  loadHistory: (globalPlayerId: string) => Promise<void>;
} {
  const history = ref<TournamentHistoryEntry[]>([]);
  const { execute, loading, error } = useAsyncOperation<TournamentHistoryEntry[]>();

  async function loadHistory(globalPlayerId: string): Promise<void> {
    await execute(async () => {
      const result = await fetchPlayerMatchHistory(globalPlayerId);
      history.value = result;
      return result;
    });
  }

  return { history, loading, error, loadHistory };
}
