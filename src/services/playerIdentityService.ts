import type { GlobalPlayer } from '@/types';
import { api, call, newIdempotencyKey } from '@/services/api';
import { mapGlobalPlayer, mapPlayerSummary } from '@/services/apiMappers';

// ============================================
// Pure ranking logic (unit-testable, no Firestore)
// ============================================

export type CandidateSignal = 'userId' | 'name+phone' | 'name+email' | 'email' | 'name';

const SIGNAL_SCORE: Record<CandidateSignal, number> = {
  userId: 100,
  'name+phone': 50,
  'name+email': 40,
  email: 8,
  name: 5,
};

export interface CandidateMatch {
  player: GlobalPlayer;
  matchScore: number;
  matchedSignals: CandidateSignal[];
}

export interface PlayerInput {
  firstName: string;
  lastName: string;
  email?: string | null;
  phone?: string | null;
  userId?: string | null;
}

function stripNonDigits(value: string): string {
  return value.replace(/\D/g, '');
}

function namesMatch(player: GlobalPlayer, input: PlayerInput): boolean {
  return (
    player.firstName.toLowerCase() === input.firstName.toLowerCase() &&
    player.lastName.toLowerCase() === input.lastName.toLowerCase()
  );
}

function emailsMatch(player: GlobalPlayer, input: PlayerInput): boolean {
  if (!input.email || !player.emailNormalized) return false;
  return player.emailNormalized.toLowerCase() === input.email.toLowerCase();
}

function phonesMatch(player: GlobalPlayer, input: PlayerInput): boolean {
  if (!input.phone || !player.phone) return false;
  return stripNonDigits(player.phone) === stripNonDigits(input.phone);
}

export function rankCandidates(
  players: GlobalPlayer[],
  input: PlayerInput,
  maxResults = 5,
): CandidateMatch[] {
  const results: CandidateMatch[] = [];

  for (const player of players) {
    // Skip merged/inactive players
    if (player.identityStatus === 'merged' || !player.isActive) {
      continue;
    }

    const signals: CandidateSignal[] = [];

    // userId signal (highest priority)
    if (input.userId && player.userId && player.userId === input.userId) {
      signals.push('userId');
    }

    const nameMatch = namesMatch(player, input);
    const emailMatch = emailsMatch(player, input);
    const phoneMatch = phonesMatch(player, input);

    // name+phone: names match AND phone digits match
    if (nameMatch && phoneMatch) {
      signals.push('name+phone');
    }

    // name+email: names match AND emailNormalized match
    if (nameMatch && emailMatch) {
      signals.push('name+email');
    }

    // email: emailNormalized match but names do NOT match (email-only case)
    if (emailMatch && !nameMatch) {
      signals.push('email');
    }

    // name: names match but no other signal matched
    if (nameMatch && signals.length === 0) {
      signals.push('name');
    }

    // Only include players with at least one signal
    if (signals.length === 0) {
      continue;
    }

    const matchScore = signals.reduce((sum, signal) => sum + SIGNAL_SCORE[signal], 0);

    results.push({ player, matchScore, matchedSignals: signals });
  }

  // Sort descending by score
  results.sort((a, b) => b.matchScore - a.matchScore);

  return results.slice(0, maxResults);
}

// ============================================
// API operations (the server owns identity matching; these feed the organizer's candidate picker)
// ============================================

export async function findPlayerCandidates(input: PlayerInput): Promise<CandidateMatch[]> {
  const playerMap = new Map<string, GlobalPlayer>();

  if (input.email) {
    const byEmail = await call(api.GET('/players', { params: { query: { email: input.email.trim(), limit: 20 } } }), { toast: false });
    for (const summary of byEmail.items) {
      // The summary carries no contact details; the server matched this email.
      playerMap.set(summary.id, { ...mapPlayerSummary(summary), emailNormalized: input.email.trim().toLowerCase() });
    }
  }

  if (input.lastName.trim().length >= 2) {
    const byName = await call(api.GET('/players', { params: { query: { q: input.lastName.trim(), limit: 50 } } }), { toast: false });
    for (const summary of byName.items) {
      if (!playerMap.has(summary.id)) playerMap.set(summary.id, mapPlayerSummary(summary));
    }
  }

  return rankCandidates(Array.from(playerMap.values()), input);
}

export async function linkOrCreatePlayer(
  input: PlayerInput,
  chosenPlayerId: string | null,
): Promise<string> {
  if (chosenPlayerId !== null) {
    const player = mapGlobalPlayer(
      await call(api.GET('/players/{playerId}', { params: { path: { playerId: chosenPlayerId } } }), { toast: false }),
    );
    if (!player.isActive) {
      throw new Error(`Player ${chosenPlayerId} is not active`);
    }
    if (player.identityStatus === 'merged') {
      throw new Error(`Player ${chosenPlayerId} has been merged into another player`);
    }
    return chosenPlayerId;
  }

  const created = await call(
    api.POST('/players', {
      params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
      body: {
        firstName: input.firstName,
        lastName: input.lastName,
        email: input.email ?? undefined,
        phone: input.phone ?? undefined,
      },
    }),
    { toast: false },
  );
  return created.id;
}
