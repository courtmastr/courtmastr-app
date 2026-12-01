// GET /tournaments/{tournamentId}/reports/summary: registration, check-in (per-person attendance) and match counters, average match length,
// court utilization (from the court assignments in the audit trail) and per-category progress with the champion of finished elimination categories.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { json } from '../../handler-support';
import { listMatchStates } from '../../matches/match-list';
import { loadTournament } from '../../matches/support';
import { personIdOf } from '../../workspace/persons';
import { registrationName } from '../../workspace/stats';
import { venueOf } from '../../workspace/venues';
import { isListedCategory, isListedRegistration } from '../../workspace/registrations';

const minutesBetween = (start?: string, end?: string): number | null => {
  if (!start || !end) return null;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isFinite(ms) && ms >= 0 ? ms / 60_000 : null;
};

export default defineHandler('getTournamentSummary', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const venueId = await venueOf(ctx, await loadTournament(ctx, tournamentId));
  const { repos, table } = ctx.deps;
  const [allRegistrations, allCategories, courts, players, matches, attendance, audit] = await Promise.all([
    repos.registrations.list(tournamentId),
    repos.categories.list(tournamentId),
    repos.courts.list(venueId),
    repos.players.list(tournamentId),
    listMatchStates(ctx, tournamentId, {}),
    table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.attendancePrefix },
    }),
    table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.tournamentLogPartition(tournamentId), ':prefix': keys.auditPrefix },
    }),
  ]);
  // Spec 05: league fixture sides and session categories are not entries or divisions.
  const registrations = allRegistrations.filter(isListedRegistration);
  const categories = allCategories.filter(isListedCategory);
  // A finished match no longer carries its court: the last court assignment in the audit trail says where it ran.
  const courtOfMatch = new Map<string, string>();
  for (const entry of audit) {
    const courtId = (entry.metadata as { courtId?: unknown } | undefined)?.courtId;
    if ((entry.action === 'match.court_assigned' || entry.action === 'match.court_auto_assigned') && typeof courtId === 'string') courtOfMatch.set(String(entry.entityId), courtId);
  }
  // Checked in = on some day every person of the entry was present (attendance is per person per day, slice 2a).
  const present = new Set(attendance.filter((a) => a.disposition === 'present').map((a) => `${String(a.dateKey)}|${String(a.personId)}`));
  const days = new Set(attendance.map((a) => String(a.dateKey)));
  const checkedInSomeDay = (r: (typeof registrations)[number]): boolean => {
    const people = [r.playerId, r.partnerPlayerId].filter((p): p is string => Boolean(p)).map((p) => playerMap.get(p));
    if (people.length === 0 || people.some((p) => !p)) return false;
    return [...days].some((day) => people.every((p) => present.has(`${day}|${personIdOf(p as (typeof players)[number])}`)));
  };
  const live = registrations.filter((r) => r.status !== 'withdrawn' && r.status !== 'rejected');
  const playerMap = new Map(players.map((p) => [p.id, p]));
  const regMap = new Map(registrations.map((r) => [r.id, r]));
  const played = matches.filter((m) => !m.bye);
  const completed = played.filter((m) => m.status === 'completed' || m.status === 'walkover');
  const durations = completed.map((m) => (m.status === 'completed' ? minutesBetween(m.startedAt, m.completedAt) : null)).filter((d): d is number => d !== null);

  // The winner of the last elimination round once every match of the category's main bracket is final.
  const champion = (category: (typeof categories)[number]): string | null => {
    if (category.format === 'round_robin') return null;
    const scoped = played.filter((m) => m.categoryId === category.id && m.levelId === null);
    if (scoped.length === 0 || scoped.some((m) => m.status !== 'completed' && m.status !== 'walkover' && m.status !== 'cancelled')) return null;
    const stageId = category.format === 'pool_to_elimination' ? category.eliminationStageId : undefined;
    const elimination = scoped.filter((m) => m.bracket !== 'losers' && (stageId ? m.stageId === stageId : true));
    const final = [...elimination].sort((a, b) => (a.bracket === 'finals' ? 1 : 0) - (b.bracket === 'finals' ? 1 : 0) || a.round - b.round).pop();
    return final?.winnerId ? registrationName(regMap.get(final.winnerId), playerMap) : null;
  };

  const result: Schema<'TournamentSummaryReport'> = {
    tournamentId,
    registrations: live.length,
    checkedIn: live.filter((r) => checkedInSomeDay(r)).length,
    noShows: registrations.filter((r) => r.status === 'no_show').length,
    matchesTotal: played.length,
    matchesCompleted: completed.length,
    walkovers: completed.filter((m) => m.status === 'walkover').length,
    averageMatchMinutes: durations.length > 0 ? Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 10) / 10 : null,
    courtUtilization: courts.map((c) => {
      const onCourt = completed.filter((m) => (m.courtId ?? courtOfMatch.get(m.apiMatchId) ?? m.plannedCourtId) === c.id);
      return { courtId: c.id, name: c.name, matches: onCourt.length, busyMinutes: Math.round(onCourt.reduce((sum, m) => sum + (minutesBetween(m.startedAt, m.completedAt) ?? 0), 0)) };
    }),
    categories: categories.map((c) => ({
      categoryId: c.id,
      name: c.name,
      registrations: live.filter((r) => r.categoryId === c.id).length,
      matchesCompleted: completed.filter((m) => m.categoryId === c.id).length,
      champion: champion(c),
    })),
  };
  return json(200, result);
});
