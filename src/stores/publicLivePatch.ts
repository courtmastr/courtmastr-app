// Live patches for the public read models (spec 01 section 6.1). A pushed PublicMatch replaces the copy with the same
// id in every model a page holds, when its version is newer, so a score lands without a refetch. Pure: no Vue. Each
// patch returns the same reference when nothing changed, so a store assigns without waking watchers.
import type { Schema } from '@courtmastr/api-types';

export type PublicMatch = Schema<'PublicMatch'>;
type MatchSnapshot = Schema<'MatchSnapshot'>;
type PublicSchedule = Schema<'PublicSchedule'>;
type PublicBracket = Schema<'PublicBracket'>;
type PublicParticipantSchedule = Schema<'PublicParticipantSchedule'>;
type TournamentSnapshot = Schema<'TournamentSnapshot'>;
type PublicCourt = Schema<'PublicCourtBoard'>['courts'][number];

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

export const isPublicMatch = (x: unknown): x is PublicMatch =>
  isRecord(x) && typeof x.id === 'string' && typeof x.player1 === 'string' && typeof x.player2 === 'string' && typeof x.status === 'string';

/** True when `incoming` should replace `held` (no copy held, or a higher version). */
export const newer = (incoming: { version?: number }, held: { version?: number } | null | undefined): boolean =>
  !held || (incoming.version ?? -1) > (held.version ?? -1);

const optional = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> => (value === undefined ? {} : ({ [key]: value } as Record<K, V>));

/** Client twin of the projector's `toMatchSnapshot` (services/projector/src/serializers.ts): same field list. */
export const toSnapshot = (m: PublicMatch): MatchSnapshot => ({
  id: m.id,
  ...optional('time', m.time),
  ...optional('endTime', m.endTime),
  ...optional('court', m.court),
  player1: m.player1,
  player2: m.player2,
  status: m.status,
  ...optional('score', m.score),
  ...optional('winnerId', m.winnerId),
  ...optional('poolLabel', m.poolLabel),
  ...optional('round', m.round),
  ...optional('servingSide', m.servingSide),
  ...optional('version', m.version),
});

/** Replaces the entry with `pm.id` when newer; the same array when nothing changed. */
const replaceIn = <T extends { id: string; version?: number }>(items: readonly T[], pm: PublicMatch, to: (held: T) => T): readonly T[] => {
  const i = items.findIndex((x) => x.id === pm.id);
  if (i < 0 || !newer(pm, items[i])) return items;
  const next = [...items];
  next[i] = to(items[i]);
  return next;
};

/** A snapshot row keeps the bracket-only fields the projector adds (matchNumber, bye). */
const snapshotRow = (pm: PublicMatch) => (held: MatchSnapshot): MatchSnapshot => ({
  ...toSnapshot(pm),
  ...optional('matchNumber', held.matchNumber),
  ...optional('bye', held.bye),
});

export const patchSchedule = (schedule: PublicSchedule | null, pm: PublicMatch): PublicSchedule | null => {
  if (!schedule) return schedule;
  const items = replaceIn(schedule.items, pm, () => pm);
  return items === schedule.items ? schedule : { ...schedule, items: [...items] };
};

/** On a court (ready or in progress), mirroring the projector's `onCourt` filter for live.json (serializers.ts toLiveMatches). */
const onCourt = (pm: PublicMatch): boolean => Boolean(pm.courtId) && pm.status !== 'completed';

/** Replaces a held live match, adds one that went on court, drops one that left (completed or off court). */
export const patchLive = (items: readonly PublicMatch[], pm: PublicMatch): readonly PublicMatch[] => {
  const held = items.find((x) => x.id === pm.id);
  if (held && !newer(pm, held)) return items;
  if (!onCourt(pm)) return held ? items.filter((x) => x.id !== pm.id) : items;
  return held ? items.map((x) => (x.id === pm.id ? pm : x)) : [...items, pm];
};

const patchCourtSlot = (slot: PublicMatch | null | undefined, pm: PublicMatch): PublicMatch | null | undefined =>
  slot && slot.id === pm.id && newer(pm, slot) ? pm : slot;

export const patchCourts = (courts: readonly PublicCourt[], pm: PublicMatch): readonly PublicCourt[] => {
  let changed = false;
  const next = courts.map((c) => {
    const currentMatch = patchCourtSlot(c.currentMatch, pm);
    const nextMatch = patchCourtSlot(c.nextMatch, pm);
    const onDeckMatch = patchCourtSlot(c.onDeckMatch, pm);
    if (currentMatch === c.currentMatch && nextMatch === c.nextMatch && onDeckMatch === c.onDeckMatch) return c;
    changed = true;
    return { ...c, currentMatch, nextMatch, onDeckMatch };
  });
  return changed ? next : courts;
};

/**
 * Applies a pushed `courtUpdated` (spec 02) to the public court list: the current match, the called match and when
 * it was called. Null when the event cannot be applied (an older server without the on-deck fields, or a court the
 * list does not hold); the caller then refetches the courts.
 */
export const patchCourtEvent = (
  courts: readonly PublicCourt[],
  event: { courtId: string; court: { status?: unknown; heldBy?: unknown }; currentMatch?: unknown; onDeckMatch?: unknown; calledAt?: string | null },
): readonly PublicCourt[] | null => {
  if (event.onDeckMatch === undefined || event.currentMatch === undefined) return null;
  const index = courts.findIndex((c) => c.id === event.courtId);
  if (index < 0) return null;
  const slot = (x: unknown): PublicMatch | null => (isPublicMatch(x) ? x : null);
  const { heldBy: _was, ...held } = courts[index];
  const status = typeof event.court.status === 'string' ? (event.court.status as PublicCourt['status']) : held.status;
  const currentMatch = slot(event.currentMatch);
  const onDeckMatch = slot(event.onDeckMatch);
  // The planned next match moved up into a slot: it is no longer "next".
  const nextMatch = held.nextMatch && (held.nextMatch.id === currentMatch?.id || held.nextMatch.id === onDeckMatch?.id) ? null : held.nextMatch;
  // A shared venue court held by another event (or released by it).
  const heldBy = isRecord(event.court.heldBy) ? { heldBy: event.court.heldBy as NonNullable<PublicCourt['heldBy']> } : {};
  const next = [...courts];
  next[index] = { ...held, ...heldBy, status, currentMatch, onDeckMatch, nextMatch, calledAt: event.calledAt ?? null };
  return next;
};

export const patchMatchMap = (matches: Record<string, PublicMatch>, pm: PublicMatch): Record<string, PublicMatch> =>
  matches[pm.id] && newer(pm, matches[pm.id]) ? { ...matches, [pm.id]: pm } : matches;

export const patchParticipantSchedules = (map: Record<string, PublicParticipantSchedule>, pm: PublicMatch): Record<string, PublicParticipantSchedule> => {
  let changed = false;
  const next: Record<string, PublicParticipantSchedule> = {};
  for (const [key, schedule] of Object.entries(map)) {
    const matches = replaceIn(schedule.matches, pm, () => pm);
    if (matches !== schedule.matches) changed = true;
    next[key] = matches === schedule.matches ? schedule : { ...schedule, matches: [...matches] };
  }
  return changed ? next : map;
};

export const patchBracket = (bracket: PublicBracket, pm: PublicMatch): PublicBracket => {
  let changed = false;
  const pools = bracket.pools?.map((pool) => {
    const matches = replaceIn(pool.matches, pm, snapshotRow(pm));
    if (matches === pool.matches) return pool;
    changed = true;
    return { ...pool, matches: [...matches] };
  });
  const rounds = bracket.bracket?.rounds.map((round) => {
    const matches = replaceIn(round.matches, pm, snapshotRow(pm));
    if (matches === round.matches) return round;
    changed = true;
    return { ...round, matches: [...matches] };
  });
  if (!changed) return bracket;
  return { ...bracket, ...(pools ? { pools } : {}), ...(bracket.bracket && rounds ? { bracket: { ...bracket.bracket, rounds } } : {}) };
};

export const patchSnapshot = (snapshot: TournamentSnapshot | null, pm: PublicMatch): TournamentSnapshot | null => {
  if (!snapshot) return snapshot;
  let changed = false;
  const categories = snapshot.categories.map((cat) => {
    const schedule = replaceIn(cat.schedule, pm, snapshotRow(pm));
    const asBracket = patchBracket({ categoryId: cat.id, pools: cat.pools, bracket: cat.bracket ?? null }, pm);
    if (schedule === cat.schedule && asBracket.pools === cat.pools && (asBracket.bracket ?? undefined) === cat.bracket) return cat;
    changed = true;
    return { ...cat, schedule: [...schedule], pools: asBracket.pools ?? cat.pools, ...(asBracket.bracket ? { bracket: asBracket.bracket } : {}) };
  });
  return changed ? { ...snapshot, categories } : snapshot;
};

/** Everything a public page may hold that carries matches. */
export interface LiveModels {
  readonly schedule: PublicSchedule | null;
  readonly liveMatches: readonly PublicMatch[];
  readonly courts: readonly PublicCourt[];
  readonly matches: Record<string, PublicMatch>;
  readonly participantSchedules: Record<string, PublicParticipantSchedule>;
  readonly brackets: Record<string, PublicBracket>;
  readonly snapshot: TournamentSnapshot | null;
}

/** Runs every patch for one pushed match. */
export const patchAll = (m: LiveModels, pm: PublicMatch): LiveModels => {
  let brackets = m.brackets;
  for (const [key, bracket] of Object.entries(m.brackets)) {
    const patched = patchBracket(bracket, pm);
    if (patched !== bracket) brackets = { ...brackets, [key]: patched };
  }
  return {
    schedule: patchSchedule(m.schedule, pm),
    liveMatches: patchLive(m.liveMatches, pm),
    courts: patchCourts(m.courts, pm),
    matches: patchMatchMap(m.matches, pm),
    participantSchedules: patchParticipantSchedules(m.participantSchedules, pm),
    brackets,
    snapshot: patchSnapshot(m.snapshot, pm),
  };
};

/** Re-applies every held live match to models fresh from a poll, so an older cached copy never rolls a score back. */
export const mergeLive = (m: LiveModels, liveById: ReadonlyMap<string, { match: PublicMatch }>): LiveModels => {
  let out = m;
  for (const { match } of liveById.values()) out = patchAll(out, match);
  return out;
};

/** Store keys of the read models that carry matches (the keyOf form: `bracket:<scope>`, `match:<id>`, `participant:<id>`). */
export const carriesMatches = (key: string): boolean =>
  ['schedule', 'live', 'courts', 'snapshot'].includes(key) || /^(bracket|match|participant):/.test(key);

/**
 * The version of match `id` in the model behind store key `key`: null when that model holds no copy (nothing there
 * can roll back), -1 for a copy without a version. Only called with a key that carriesMatches.
 */
export const copyVersionIn = (m: LiveModels, key: string, id: string): number | null => {
  const versions: number[] = [];
  const note = (x: { id: string; version?: number } | null | undefined): void => {
    if (x && x.id === id) versions.push(x.version ?? -1);
  };
  const [kind, ...rest] = key.split(':');
  const ref = rest.join(':');
  if (kind === 'schedule') m.schedule?.items.forEach(note);
  else if (kind === 'live') m.liveMatches.forEach(note);
  else if (kind === 'courts') m.courts.forEach((c) => { note(c.currentMatch); note(c.nextMatch); note(c.onDeckMatch); });
  else if (kind === 'match') note(m.matches[ref]);
  else if (kind === 'participant') m.participantSchedules[ref]?.matches.forEach(note);
  else if (kind === 'bracket') {
    const b = m.brackets[ref];
    b?.pools?.forEach((p) => p.matches.forEach(note));
    b?.bracket?.rounds.forEach((r) => r.matches.forEach(note));
  } else if (kind === 'snapshot') {
    m.snapshot?.categories.forEach((c) => {
      c.schedule.forEach(note);
      c.pools?.forEach((p) => p.matches.forEach(note));
      c.bracket?.rounds.forEach((r) => r.matches.forEach(note));
    });
  }
  return versions.length === 0 ? null : Math.min(...versions);
};
