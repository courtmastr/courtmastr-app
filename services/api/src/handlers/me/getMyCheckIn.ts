// GET /me/check-in?tournamentId=: the caller's own entries in one tournament with their check-in state, for the web
// self check-in page (item 15). Only the caller's linked roster entries; linking by verified email runs first, so an
// entry the organizer made with the account's email shows without a step. No contact data of anyone.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { callerUserId, json, queryString, userPrincipal } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { bibsOfRegistrations } from '../../workspace/bibs';
import { todayKey } from '../../workspace/common';
import { linkedRegistrations, liveScoresOf, tournamentView } from '../../workspace/my-matches';
import { autoLinkQuietly } from '../../workspace/player-links';
import { getCheckIn } from '../../workspace/registrations';

const HIDDEN = new Set(['rejected', 'withdrawn']);

export default defineHandler('getMyCheckIn', async (ctx) => {
  const tournamentId = queryString(ctx, 'tournamentId');
  if (!tournamentId) throw errors.badRequest('TOURNAMENT_ID_REQUIRED', 'tournamentId is required.');
  const userId = callerUserId(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  await autoLinkQuietly(ctx, userId, userPrincipal(ctx).email);
  const registrations = (await linkedRegistrations(ctx, userId)).filter((r) => r.tournamentId === tournamentId && !HIDDEN.has(r.status));
  const [day, categories, roster] = await Promise.all([todayKey(ctx, tournament), ctx.deps.repos.categories.list(tournamentId), ctx.deps.repos.players.list(tournamentId)]);
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  const playerById = new Map(roster.map((p) => [p.id, p]));
  const entries: Schema<'MyCheckInEntry'>[] = [];
  const bibs = await bibsOfRegistrations(ctx, tournamentId, registrations.slice(0, 50));
  for (const reg of registrations.slice(0, 50)) {
    const slots = [reg.playerId, reg.partnerPlayerId].filter((p): p is string => Boolean(p));
    let mine = slots.filter((p) => playerById.get(p)?.userId === userId);
    if (mine.length === 0 && reg.selfRegistered === true && reg.registeredBy === userId) mine = [reg.playerId];
    const partnerId = slots.find((p) => !mine.includes(p));
    const partner = partnerId ? playerById.get(partnerId) : undefined;
    const checkIn = await getCheckIn(ctx, tournamentId, day, reg.id);
    const checkedIn = mine.length > 0 && mine.every((p) => checkIn?.presence[p] === true);
    const category = categoryById.get(reg.categoryId);
    entries.push({
      registrationId: reg.id,
      categoryId: reg.categoryId,
      categoryName: category?.name ?? 'Event',
      partnerName: partner ? `${partner.firstName} ${partner.lastName}`.trim() : null,
      status: reg.status === 'approved' && checkIn?.allPresent ? 'checked_in' : reg.status,
      checkInOpen: category?.checkInOpen === true,
      checkedIn,
      checkedInAt: checkedIn ? (checkIn?.checkedInAt ?? null) : null,
      // The caller's own person bib (slice 2a): the first of their slots that has one.
      bibNumber: mine.map((p) => bibs.get(p)).find((b): b is number => b !== undefined) ?? null,
      // The partner in this entry only: present or not for the day, derived from their person attendance.
      ...(partnerId ? { partnerPresent: checkIn?.presence[partnerId] === true } : {}),
    });
  }
  const result: Schema<'MyCheckIn'> = {
    tournament: tournamentView(tournament, await liveScoresOf(ctx, tournament)),
    selfCheckInEnabled: tournament.settings.allowSelfCheckIn !== false,
    dateKey: day,
    entries,
  };
  return json(200, result, { 'cache-control': 'private, no-store' });
});
