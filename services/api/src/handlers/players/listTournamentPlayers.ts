// GET /tournaments/{tournamentId}/players: the roster; check-in staff get it without email and phone (SEC-09).
import { defineHandler } from '../../context';
import { json, pageLimit, queryString } from '../../handler-support';
import { loadTournament } from '../../matches/support';
import { offsetPage, playerToApi } from '../../views/workspace';
import { searchText } from '../../workspace/common';
import { mayReadTournamentContact, tournamentContacts } from '../../workspace/tournament-players';

export default defineHandler('listTournamentPlayers', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  await loadTournament(ctx, tournamentId);
  const q = queryString(ctx, 'q');
  const needle = q ? searchText(q) : null;
  const players = (await ctx.deps.repos.players.list(tournamentId))
    .filter((p) => (needle ? searchText(`${p.firstName} ${p.lastName}`).includes(needle) : true))
    .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName) || a.id.localeCompare(b.id));
  const contacts = mayReadTournamentContact(ctx) ? await tournamentContacts(ctx, tournamentId) : null;
  const page = offsetPage(players, queryString(ctx, 'cursor'), pageLimit(ctx));
  return json(200, { items: page.items.map((p) => playerToApi(p, contacts ? (contacts.get(p.id) ?? {}) : undefined)), nextCursor: page.nextCursor });
});
