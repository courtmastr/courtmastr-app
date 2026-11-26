// GET /volunteer-sessions/current: what the caller's session is for. Never echoes the token (SEC-04).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { json, volunteerPrincipal } from '../../handler-support';

/** The tournament's default scoring, from its settings (absent when the settings do not carry it). */
const scoringOf = (settings: Record<string, unknown>): Schema<'ScoringConfig'> | undefined => {
  const { gamesPerMatch, pointsToWin, mustWinBy, maxPoints } = settings;
  if (gamesPerMatch !== 1 && gamesPerMatch !== 3 && gamesPerMatch !== 5) return undefined;
  if (typeof pointsToWin !== 'number' || typeof mustWinBy !== 'number') return undefined;
  return { gamesPerMatch, pointsToWin, mustWinBy, maxPoints: typeof maxPoints === 'number' ? maxPoints : null };
};

export default defineHandler('getCurrentVolunteerSession', async (ctx) => {
  const session = volunteerPrincipal(ctx);
  const tournament = await ctx.deps.repos.tournaments.get(session.tournamentId);
  const result: Schema<'VolunteerSessionInfo'> = {
    tournamentId: session.tournamentId,
    role: session.role,
    pinRevision: session.pinRevision,
    mode: session.mode,
    expiresAtMs: session.expiresAtMs,
    ...(tournament ? { tournamentName: tournament.name, slug: tournament.slug } : {}),
  };
  const scoring = tournament ? scoringOf(tournament.settings) : undefined;
  if (scoring) result.scoring = scoring;
  return json(200, result);
});
