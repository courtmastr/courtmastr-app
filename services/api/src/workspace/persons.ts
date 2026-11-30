// Person resolution (competition core, slice 2a): every time-and-place rule (claims, attendance, bibs) is keyed on the
// person, the global player behind a roster entry, never on the registration. A roster entry made before slice 2a
// may have no global player; its roster id stands in as the person id (documented in COMPETITION_CORE.md).
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { TournamentPlayerRecord } from '../data/repositories';
import type { TournamentRecord } from '../data/repositories/tournaments';
import { withoutKeys } from './common';

export interface Person {
  readonly personId: string;
  readonly playerId: string;
  readonly name: string;
}

/** The one person rule: the global player, else the roster entry itself (legacy rows without a global player). */
export const personIdOf = (player: Pick<TournamentPlayerRecord, 'id' | 'globalPlayerId'>): string => player.globalPlayerId ?? player.id;

const nameOf = (player: TournamentPlayerRecord): string => `${player.firstName} ${player.lastName}`.trim() || player.id;

/** The claim partition: the organization (claims hold across its competitions), else the org-less tournament (O20). */
export const claimPartition = (tournament: Pick<TournamentRecord, 'id' | 'orgId'>): string =>
  tournament.orgId ? keys.orgPartition(tournament.orgId) : keys.tournamentPartition(tournament.id);

/** Roster entries by id, one consistent BatchGet. Missing entries are left out. */
export const personsOfPlayers = async (ctx: RequestContext, tournamentId: string, playerIds: readonly string[]): Promise<Map<string, Person>> => {
  const unique = [...new Set(playerIds)];
  if (unique.length === 0) return new Map();
  const items = await ctx.deps.table.batchGet(unique.map((p) => keys.player(tournamentId, p)), { consistent: true });
  const out = new Map<string, Person>();
  for (const item of items) {
    const player = withoutKeys(item) as unknown as TournamentPlayerRecord;
    out.set(player.id, { personId: personIdOf(player), playerId: player.id, name: nameOf(player) });
  }
  return out;
};

/** The people of each registration (both partners of a doubles entry), by registration id. */
export const personsOfRegistrations = async (ctx: RequestContext, tournamentId: string, registrationIds: readonly string[]): Promise<Map<string, Person[]>> => {
  const unique = [...new Set(registrationIds)];
  if (unique.length === 0) return new Map();
  const regs = await ctx.deps.table.batchGet(unique.map((r) => keys.registration(tournamentId, r)), { consistent: true });
  const playersByReg = new Map<string, string[]>();
  for (const item of regs) {
    const players = [item.playerId, item.partnerPlayerId].filter((p): p is string => typeof p === 'string' && p.length > 0);
    playersByReg.set(String(item.id), players);
  }
  const persons = await personsOfPlayers(ctx, tournamentId, [...playersByReg.values()].flat());
  return new Map([...playersByReg].map(([reg, players]) => [reg, players.map((p) => persons.get(p)).filter((p): p is Person => p !== undefined)]));
};

/** One roster entry's person, or null when the entry does not exist. */
export const personOfPlayer = async (ctx: RequestContext, tournamentId: string, playerId: string): Promise<Person | null> =>
  (await personsOfPlayers(ctx, tournamentId, [playerId])).get(playerId) ?? null;
