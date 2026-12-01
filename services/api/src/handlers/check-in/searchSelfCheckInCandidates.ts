// GET /tournaments/{tournamentId}/kiosk/check-in-candidates: at most 20 approved registrations of categories with
// check-in open, as a minimal projection: no player IDs, contact or other registrations (SEC-08). Also the desk
// header counter (counts only): players of approved and no-show registrations, and how many of them are here today.
import { defineHandler } from '../../context';
import { json, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { searchText, todayKey } from '../../workspace/common';
import { checkInsOfDay, isListedRegistration, playersOf } from '../../workspace/registrations';

const initials = (first: string, last: string): string => `${first} ${last.slice(0, 1)}.`.trim();

export default defineHandler('searchSelfCheckInCandidates', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const query = queryString(ctx, 'q');
  const needle = searchText(query ?? '');
  const [categories, registrations, players] = await Promise.all([
    ctx.deps.repos.categories.list(tournamentId),
    ctx.deps.repos.registrations.list(tournamentId),
    ctx.deps.repos.players.list(tournamentId),
  ]);
  const open = new Map(categories.filter((c) => c.checkInOpen === true).map((c) => [c.id, c]));
  const roster = new Map(players.map((p) => [p.id, p]));
  const today = await checkInsOfDay(ctx, tournamentId, await todayKey(ctx, tournament));
  // Same people count as the staff desk header (item 26): a no-show counts in the total and is never checked in.
  const checkInSummary = { checkedInPlayers: 0, totalPlayers: 0 };
  for (const r of registrations.filter(isListedRegistration)) {
    if (r.status !== 'approved' && r.status !== 'checked_in' && r.status !== 'no_show') continue;
    const people = playersOf(r);
    checkInSummary.totalPlayers += people.length;
    if (r.status === 'no_show') continue;
    const checkIn = today.get(r.id);
    checkInSummary.checkedInPlayers += checkIn?.allPresent === true ? people.length : people.filter((p) => checkIn?.presence[p] === true).length;
  }
  if (query === undefined) return json(200, { items: [], checkInSummary });
  const items = registrations
    .filter((r) => r.status === 'approved' && open.has(r.categoryId))
    .filter((r) => {
      const names = [r.teamName, ...[r.playerId, r.partnerPlayerId].map((p) => (p ? `${roster.get(p)?.firstName ?? ''} ${roster.get(p)?.lastName ?? ''}` : ''))];
      return names.some((n) => n && searchText(n).includes(needle));
    })
    .slice(0, 20)
    .map((r) => {
      const checkIn = today.get(r.id);
      const participants = (
        [
          ['player', r.playerId],
          ['partner', r.partnerPlayerId],
        ] as const
      )
        .filter(([, p]) => Boolean(p))
        .map(([participantKey, p]) => ({
          participantKey,
          displayName: initials(roster.get(p!)?.firstName ?? '', roster.get(p!)?.lastName ?? ''),
          present: checkIn?.presence[p!] === true,
        }));
      return {
        registrationId: r.id,
        categoryName: open.get(r.categoryId)!.name,
        displayName: r.teamName ?? participants.map((p) => p.displayName).join(' / '),
        participants,
        checkedIn: checkIn?.allPresent === true,
      };
    });
  return json(200, { items, checkInSummary });
});
