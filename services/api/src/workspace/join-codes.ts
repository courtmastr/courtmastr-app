// Tournament join codes (PD-6): a 6-character code per tournament that volunteers type on the mobile PIN screen,
// shown as "SGP-4K7". Derived from the tournament ID (attempt 0, then 1, ... if a code is taken) and claimed on first
// read with a TJOIN#code CLAIM item, so existing tournaments get one without a migration.
import type { RequestContext } from '../context';
import { ID_PATTERN, keys, SLUG_PATTERN } from '../data/keys';
import { claimShortCode, derivedCode, normalizeShortCode } from './short-codes';

export const JOIN_CODE_LENGTH = 6;
const JOIN_CODE_ATTEMPTS = 5;
const DOMAIN = 'courtmastr/join-code/v1';

export const joinCodeCandidates = (tournamentId: string): string[] =>
  Array.from({ length: JOIN_CODE_ATTEMPTS }, (_, attempt) => derivedCode(DOMAIN, tournamentId, attempt, JOIN_CODE_LENGTH));

/** The tournament's join code, claimed now if it has none yet; null only when every candidate is taken. */
export const ensureJoinCode = (ctx: RequestContext, tournamentId: string): Promise<string | null> =>
  claimShortCode(ctx, joinCodeCandidates(tournamentId), keys.tournamentJoinCode, (item) => item.tournamentId === tournamentId, {
    type: 'TournamentJoinCode',
    tournamentId,
  });

/**
 * What a volunteer typed as the tournament: the internal ID, the join code (any case, hyphen optional) or the slug.
 * Returns the tournament ID, or null when nothing matches (the caller answers like a wrong PIN, SEC-05).
 */
export const resolveTournamentReference = async (ctx: RequestContext, raw: string): Promise<string | null> => {
  const value = raw.trim();
  if (ID_PATTERN.test(value) && (await ctx.deps.repos.tournaments.get(value))) return value;
  const code = normalizeShortCode(value, JOIN_CODE_LENGTH);
  if (code) {
    const claim = await ctx.deps.table.get(keys.tournamentJoinCode(code), { consistent: true });
    if (typeof claim?.tournamentId === 'string') return claim.tournamentId;
  }
  const slug = value.toLowerCase();
  if (SLUG_PATTERN.test(slug)) {
    const claim = await ctx.deps.table.get(keys.tournamentSlug(slug), { consistent: true });
    if (typeof claim?.tournamentId === 'string') return claim.tournamentId;
  }
  return null;
};
