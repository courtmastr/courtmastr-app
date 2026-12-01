// Parity checker (DDB 10.2 step 9): reads the loaded table back through the API's own read paths and compares it
// with the raw Firestore snapshot, so the check covers the transform, the load and the API's read mapping together.
// The expectations here are computed from the source documents directly (not from the transformed items):
//   - per tournament: the tournament (name, slug, status) and the public page by slug;
//   - counts of categories, registrations, players and courts;
//   - matches keyed (categoryId, levelId, bracketMatchId): count, participants (participant.name), status,
//     winner and game scores from match_scores;
//   - brackets: stage, group, round, participant and match counts per scope;
//   - standings: wins and losses per registrationId from the completed source matches;
//   - people (spec 07 7a): every roster player has a person, and a person never carries two names unless listed;
//   - attendance on the API's check-in day: the people present equal the legacy check-ins of that day;
//   - revisions: each played final match has exactly one revision (number 1) with the match_scores winner and games;
//   - calendar: each planned match on a court of the tournament is a slot of its venue day (getTournamentVenueDay).
// Attendance of earlier days has no API read path; only the current check-in day is compared.
import { formatCheckInDateKey } from "@courtmastr/domain";
import type { SourceData, SourceDoc } from "./snapshot";
import { dayOfInstant } from "@courtmastr/services-api";
import { mergeLegacyMatchScore } from "./transform/brackets";
import { iso } from "./transform/common";
import { indexSnapshot, type BracketSource } from "./transform/source-index";

export interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface ApiReader {
  get(path: string): Promise<ApiResponse>;
}

export interface ParityMismatch {
  readonly tournamentId: string;
  readonly check: string;
  readonly key: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

export interface ParityResult {
  readonly ok: boolean;
  readonly tournaments: number;
  readonly checks: number;
  readonly checksByName: Record<string, number>;
  readonly mismatches: readonly ParityMismatch[];
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strOf = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;
const docId = (doc: SourceDoc): string =>
  doc.path.slice(doc.path.lastIndexOf("/") + 1);
const live = (docs: readonly SourceDoc[]): SourceDoc[] =>
  docs.filter((d) => d.data !== null);

const FINAL = new Set(["completed", "walkover", "cancelled"]);
const REGISTRATION_STATUSES = new Set(["pending", "approved", "rejected", "withdrawn", "no_show"]);
/** checked_in is a day's CheckIn in the API and approved in the stored item, so both sides compare as approved. */
const registrationStatus = (v: unknown): string => {
  const s = v === "checked_in" ? "approved" : String(v);
  return REGISTRATION_STATUSES.has(s) ? s : "pending";
};
const WON = new Set(["completed", "walkover"]);

/** Every page of a `{items, nextCursor}` list. */
export const listAll = async (
  api: ApiReader,
  path: string,
): Promise<{ status: number; items: Json[] }> => {
  const items: Json[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 1000; page += 1) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await api.get(
      `${path}${sep}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    if (res.status !== 200) return { status: res.status, items };
    const body = obj(res.body);
    items.push(...arr(body.items).map(obj));
    cursor = strOf(body.nextCursor);
    if (!cursor) break;
  }
  return { status: 200, items };
};

interface ExpectedMatch {
  readonly p1: string | null;
  readonly p2: string | null;
  readonly status?: string;
  readonly winnerId?: string | null;
  readonly scores?: readonly [number, number][];
}

/** The source view of one bracket scope: match participants from the bracket, operational fields from match_scores. */
export const expectedMatches = (
  b: BracketSource,
): Map<string, ExpectedMatch> => {
  const names = new Map(
    live(b.tables.participant).map((d) => [
      String((d.data as SourceData).id ?? docId(d)),
      strOf((d.data as SourceData).name),
    ]),
  );
  const scores = new Map(
    live(b.matchScores).map((d) => [docId(d), d.data as SourceData]),
  );
  const out = new Map<string, ExpectedMatch>();
  for (const d of live(b.tables.match)) {
    const m = d.data as SourceData;
    const id = String(m.id ?? docId(d));
    const side = (o: unknown): string | null => {
      const opp = obj(o);
      return opp.id === null || opp.id === undefined
        ? null
        : (names.get(String(opp.id)) ?? null);
    };
    const ms = scores.get(id);
    const isBye = m.opponent1 === null || m.opponent2 === null;
    const p1 = side(m.opponent1) ?? strOf(ms?.participant1Id);
    const p2 = side(m.opponent2) ?? strOf(ms?.participant2Id);
    const status = strOf(ms?.status) ?? undefined;
    const games = Array.isArray(ms?.scores)
      ? (ms.scores as unknown[]).map(
          (g) =>
            [Number(obj(g).score1 ?? 0), Number(obj(g).score2 ?? 0)] as [
              number,
              number,
            ],
        )
      : undefined;
    // A BYE without a final legacy status is derived by the API rules (walkover or cancelled); only participants are compared.
    if (isBye && !(status && FINAL.has(status))) out.set(id, { p1, p2 });
    else
      out.set(id, {
        p1,
        p2,
        ...(status ? { status, winnerId: strOf(ms?.winnerId) } : {}),
        ...(games && games.length > 0 ? { scores: games } : {}),
      });
  }
  return out;
};

/**
 * `<tournamentId>/<row id>` -> survivor row id, from a dry-run report's `mergedPlayers` section: the transform folds
 * the tournament player row of a merged duplicate into the survivor's row and repoints its registrations.
 */
export const rosterAliasesFromReport = (report: unknown): Map<string, string> => {
  const out = new Map<string, string>();
  for (const m of arr(obj(obj(report).sections).mergedPlayers)) {
    for (const row of arr(obj(m).tournamentRows).map(obj)) {
      const t = strOf(row.tournamentId);
      const from = strOf(row.loserRowId);
      const to = strOf(row.survivorRowId);
      if (t && from && to) out.set(`${t}/${from}`, to);
    }
  }
  return out;
};

/**
 * Person ids that may carry more than one name, from a dry-run report: merged duplicates (the survivor holds every
 * merged row) and the `possible_duplicate` pairs of the People section.
 */
export const listedPersonsFromReport = (report: unknown): Set<string> => {
  const sections = obj(obj(report).sections);
  const out = new Set<string>();
  for (const m of arr(sections.mergedPlayers).map(obj)) if (strOf(m.survivorId)) out.add(String(m.survivorId));
  for (const pair of arr(obj(sections.people).possible_duplicate).map(obj))
    for (const id of [strOf(pair.personId), strOf(pair.otherPersonId)]) if (id) out.add(id);
  return out;
};

const scopePath = (t: string, c: string, level: string | null): string =>
  level
    ? `/tournaments/${t}/categories/${c}/levels/${level}/bracket`
    : `/tournaments/${t}/categories/${c}/bracket`;

export const checkParity = async (
  docs: readonly SourceDoc[],
  api: ApiReader,
  options: {
    tournaments?: readonly string[];
    checkPublic?: boolean;
    excludePaths?: ReadonlySet<string>;
    /** Merged duplicate rows (`<t>/<row>` -> survivor row): not expected on their own, and registrations move. */
    rosterAliases?: ReadonlyMap<string, string>;
    /** Person ids allowed to carry more than one name (listed in the report). */
    listedPersons?: ReadonlySet<string>;
    /** The clock for the API's check-in day (tests pin it). */
    now?: Date;
  } = {},
): Promise<ParityResult> => {
  // Documents the transform rejected (the dry-run report) are not expected in the API.
  const index = indexSnapshot(
    options.excludePaths
      ? docs.filter((d) => !options.excludePaths?.has(d.path))
      : docs,
  );
  const mismatches: ParityMismatch[] = [];
  let checks = 0;
  let tournaments = 0;
  const checksByName: Record<string, number> = {};
  const expect = (
    tournamentId: string,
    check: string,
    key: string,
    expected: unknown,
    actual: unknown,
  ): void => {
    checks += 1;
    checksByName[check] = (checksByName[check] ?? 0) + 1;
    if (JSON.stringify(expected) !== JSON.stringify(actual))
      mismatches.push({ tournamentId, check, key, expected, actual });
  };

  for (const t of [...index.tournaments.values()].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    if (!t.doc || t.doc.data === null) continue;
    if (options.tournaments && !options.tournaments.includes(t.id)) continue;
    tournaments += 1;
    const data = t.doc.data;
    const meta = await api.get(`/tournaments/${t.id}`);
    expect(t.id, "tournament_http", t.id, 200, meta.status);
    if (meta.status !== 200) continue;
    const body = obj(meta.body);
    expect(t.id, "tournament_name", t.id, strOf(data.name) ?? t.id, body.name);
    if (strOf(data.slug))
      expect(t.id, "tournament_slug", t.id, data.slug, body.slug);
    if (strOf(data.status))
      expect(t.id, "tournament_status", t.id, data.status, body.status);
    const slug = strOf(body.slug);
    // The public page is a projector read model (CloudFront + S3); it exists only once the projector has run.
    if (options.checkPublic && slug && body.status !== "draft")
      expect(
        t.id,
        "public_page_http",
        slug,
        200,
        (await api.get(`/public/tournaments/${slug}`)).status,
      );

    const liveCategories = [...t.categories.entries()]
      .filter(([, c]) => c.doc && c.doc.data !== null)
      .map(([id]) => id);
    const categories = await listAll(api, `/tournaments/${t.id}/categories`);
    expect(
      t.id,
      "count_categories",
      t.id,
      liveCategories.length,
      categories.items.length,
    );
    const rowOf = (v: unknown): string | null => {
      const id = strOf(v);
      return id ? (options.rosterAliases?.get(`${t.id}/${id}`) ?? id) : null;
    };
    const roster = live(t.players).filter((d) => !options.rosterAliases?.has(`${t.id}/${docId(d)}`));
    const registrations = (await listAll(api, `/tournaments/${t.id}/registrations`)).items;
    const players = (await listAll(api, `/tournaments/${t.id}/players`)).items;
    const courts = (await listAll(api, `/tournaments/${t.id}/courts`)).items;
    expect(t.id, "count_registrations", t.id, live(t.registrations).length, registrations.length);
    expect(t.id, "count_players", t.id, roster.length, players.length);
    expect(t.id, "count_courts", t.id, live(t.courts).length, courts.length);
    // Field checks per entity, so a corrupted item is caught, not only a missing one.
    const byId = (items: Json[]): Map<string, Json> => new Map(items.map((i) => [String(i.id), i]));
    const apiRegs = byId(registrations);
    for (const d of live(t.registrations)) {
      const r = d.data as SourceData;
      const a = apiRegs.get(docId(d));
      expect(
        t.id,
        "registration_fields",
        docId(d),
        [strOf(r.categoryId), rowOf(r.playerId), rowOf(r.partnerPlayerId), registrationStatus(r.status)],
        a ? [strOf(a.categoryId), strOf(a.playerId), strOf(a.partnerPlayerId), registrationStatus(a.status)] : null,
      );
    }
    const apiPlayers = byId(players);
    for (const d of roster) {
      const p = d.data as SourceData;
      const a = apiPlayers.get(docId(d));
      expect(t.id, "player_name", docId(d), [strOf(p.firstName) ?? "", strOf(p.lastName) ?? ""], a ? [a.firstName, a.lastName] : null);
    }
    // People: every roster row resolves to a person; one person, one name (unless the report lists it).
    const personOf = new Map<string, string>();
    const namesOf = new Map<string, Set<string>>();
    for (const a of players) {
      const person = strOf(a.globalPlayerId);
      expect(t.id, "player_person", String(a.id), true, Boolean(person));
      if (!person) continue;
      personOf.set(String(a.id), person);
      const names = namesOf.get(person) ?? new Set<string>();
      names.add(`${String(a.firstName ?? "")} ${String(a.lastName ?? "")}`.trim().toLowerCase().replace(/\s+/g, " "));
      namesOf.set(person, names);
    }
    for (const [person, names] of namesOf)
      if (!options.listedPersons?.has(person)) expect(t.id, "person_one_name", person, 1, names.size);

    // Attendance on the API's check-in day: a person present in any legacy entry that day is present (decision 2a).
    const zone = strOf(body.timezone) ?? strOf(data.timezone) ?? "America/Chicago";
    const day = formatCheckInDateKey(options.now ?? new Date(), zone);
    const legacyPresent = new Set<string>();
    for (const d of live(t.registrations)) {
      const r = d.data as SourceData;
      const daily = obj(r.dailyCheckIns);
      const fastPath = !r.dailyCheckIns && (r.status === "checked_in" || r.isCheckedIn === true) && strOf(r.checkedInAt);
      const entry = r.dailyCheckIns ? (day in daily ? obj(daily[day]) : null) : fastPath && formatCheckInDateKey(new Date(String(r.checkedInAt)), zone) === day ? { presence: r.participantPresence } : null;
      if (!entry) continue;
      const presence = entry.presence === undefined || entry.presence === null ? null : obj(entry.presence);
      // Legacy presence is keyed by the source row id; a merged row counts for its survivor's person.
      for (const source of [strOf(r.playerId), strOf(r.partnerPlayerId)]) {
        const p = rowOf(source);
        if (source && p && (presence === null || presence[source] === true)) legacyPresent.add(personOf.get(p) ?? p);
      }
    }
    const apiPresent = new Set<string>();
    for (const a of registrations)
      for (const [p, present] of Object.entries(obj(a.participantPresence)))
        if (present === true) apiPresent.add(personOf.get(p) ?? p);
    expect(t.id, "attendance_people", `${t.id}/${day}`, [...legacyPresent].sort(), [...apiPresent].sort());
    const apiCourts = byId(courts);
    for (const d of live(t.courts)) {
      const a = apiCourts.get(docId(d));
      const c = d.data as SourceData;
      const name = strOf(c.name) ?? `Court ${typeof c.number === "number" ? c.number : ""}`.trim();
      expect(t.id, "court_name", docId(d), name, a ? strOf(a.name) : null);
    }

    const apiMatches = (await listAll(api, `/tournaments/${t.id}/matches`))
      .items;
    const byKey = new Map(
      apiMatches.map((m) => [
        `${String(m.categoryId)}/${strOf(m.levelId) ?? "_"}/${String(m.bracketMatchId)}`,
        m,
      ]),
    );
    let expectedCount = 0;
    for (const b of t.brackets.values()) {
      // The legacy tournament root is archived (O14), not served as matches.
      if (!b.categoryId || !liveCategories.includes(b.categoryId)) continue;
      const expected = expectedMatches(b);
      expectedCount += expected.size;
      for (const [id, e] of expected) {
        const key = `${b.categoryId}/${b.levelId ?? "_"}/${id}`;
        const m = byKey.get(key);
        expect(t.id, "match_present", key, true, Boolean(m));
        if (!m) continue;
        expect(
          t.id,
          "match_participants",
          key,
          [e.p1, e.p2],
          [strOf(m.participant1Id), strOf(m.participant2Id)],
        );
        if (e.status) {
          expect(t.id, "match_status", key, e.status, m.status);
          expect(
            t.id,
            "match_winner",
            key,
            e.winnerId ?? null,
            strOf(m.winnerId),
          );
        }
        if (e.scores)
          expect(
            t.id,
            "match_scores",
            key,
            e.scores,
            arr(m.scores).map((g) => [
              Number(obj(g).score1 ?? 0),
              Number(obj(g).score2 ?? 0),
            ]),
          );
        // Decision 3: a played final (not a bye) has exactly revision 1, as the correction dialog reads it.
        if (e.status && WON.has(e.status) && e.p1 && e.p2) {
          const revisions = await api.get(`/tournaments/${t.id}/matches/${String(m.id)}/revisions`);
          const items = arr(obj(revisions.body).items).map(obj);
          expect(t.id, "revision_count", key, 1, revisions.status === 200 ? items.length : `http ${revisions.status}`);
          const r = items[0];
          if (r)
            expect(
              t.id,
              "revision_one",
              key,
              [1, e.winnerId ?? null, e.scores ?? []],
              [r.number, strOf(r.winnerId), arr(r.games).map((g) => [Number(obj(g).score1 ?? 0), Number(obj(g).score2 ?? 0)])],
            );
        }
      }

      const bracket = await api.get(scopePath(t.id, b.categoryId, b.levelId));
      const scopeKey = `${b.categoryId}/${b.levelId ?? "_"}`;
      const hasBracket = live(b.tables.stage).length > 0;
      expect(
        t.id,
        "bracket_http",
        scopeKey,
        hasBracket ? 200 : bracket.status === 200 ? 200 : 404,
        bracket.status,
      );
      if (bracket.status === 200) {
        const br = obj(bracket.body);
        for (const [table, field] of [
          ["stage", "stages"],
          ["group", "groups"],
          ["round", "rounds"],
          ["participant", "participants"],
          ["match", "matches"],
        ] as const) {
          expect(
            t.id,
            `bracket_${field}`,
            scopeKey,
            live(b.tables[table]).length,
            arr(br[field]).length,
          );
        }
      }

      if (!b.levelId) {
        const wins = new Map<string, { wins: number; losses: number }>();
        for (const e of expected.values()) {
          if (!e.status || !WON.has(e.status) || !e.winnerId || !e.p1 || !e.p2)
            continue;
          const loser = e.winnerId === e.p1 ? e.p2 : e.p1;
          for (const [r, k] of [
            [e.winnerId, "wins"],
            [loser, "losses"],
          ] as const) {
            const row = wins.get(r) ?? { wins: 0, losses: 0 };
            row[k] += 1;
            wins.set(r, row);
          }
        }
        const standings = await api.get(
          `/tournaments/${t.id}/categories/${b.categoryId}/standings`,
        );
        if (standings.status === 200) {
          for (const row of arr(obj(standings.body).standings).map(obj)) {
            const reg = String(row.registrationId);
            const e = wins.get(reg) ?? { wins: 0, losses: 0 };
            expect(
              t.id,
              "standings_wins_losses",
              `${scopeKey}/${reg}`,
              [e.wins, e.losses],
              [Number(row.wins), Number(row.losses)],
            );
          }
        } else expect(t.id, "standings_http", scopeKey, 200, standings.status);
      }
    }
    expect(t.id, "count_matches", t.id, expectedCount, apiMatches.length);

    // Calendar (spec 07 decision 4): each planned match on a court of the tournament is a slot of its venue day, at its
    // planned court, start and end (the match duration when no end was planned), read back through getTournamentVenueDay.
    const settings = obj(data.settings);
    const duration = typeof settings.matchDurationMinutes === "number" && settings.matchDurationMinutes >= 1 ? settings.matchDurationMinutes : 30;
    const courtIds = new Set(live(t.courts).map(docId));
    const root = [...t.brackets.values()].find((b) => !b.categoryId);
    const rootScores = new Map(live(root?.matchScores ?? []).map((d) => [docId(d), d.data as SourceData]));
    const wanted = new Map<string, { key: string; matchId: string; slot: [string, string, string] }[]>();
    for (const b of t.brackets.values()) {
      if (!b.categoryId || !liveCategories.includes(b.categoryId)) continue;
      for (const d of live(b.matchScores)) {
        const legacy = b.levelId ? undefined : rootScores.get(docId(d));
        const plan = legacy && strOf(legacy.categoryId) === b.categoryId ? mergeLegacyMatchScore(d.data, legacy).data : (d.data as SourceData);
        const startAt = iso(plan.plannedStartAt) ?? iso(plan.scheduledTime);
        const courtId = strOf(plan.plannedCourtId) ?? strOf(plan.courtId);
        const key = `${b.categoryId}/${b.levelId ?? "_"}/${docId(d)}`;
        const m = byKey.get(key);
        if (!startAt || !courtId || !courtIds.has(courtId) || !m) continue;
        const end = iso(plan.plannedEndAt);
        const endAt = end && Date.parse(end) > Date.parse(startAt) ? end : new Date(Date.parse(startAt) + duration * 60_000).toISOString();
        const day = dayOfInstant(startAt, zone);
        if (dayOfInstant(new Date(Date.parse(endAt) - 60_000).toISOString(), zone) !== day) continue;
        // Slots hold whole minutes (slotsFromPlan rounds), so a legacy time with seconds compares at its minute.
        const toMinute = (at: string): string => new Date(Math.round(Date.parse(at) / 60_000) * 60_000).toISOString();
        wanted.set(day, [...(wanted.get(day) ?? []), { key, matchId: String(m.id), slot: [courtId, toMinute(startAt), toMinute(endAt)] }]);
      }
    }
    for (const [day, slots] of [...wanted].sort(([a], [b]) => a.localeCompare(b))) {
      const res = await api.get(`/tournaments/${t.id}/venue-days/${day}`);
      expect(t.id, "venue_day_http", `${t.id}/${day}`, 200, res.status);
      const got = new Map(arr(obj(res.body).slots).map(obj).map((s) => [String(s.matchId), s]));
      for (const w of slots) {
        const s = got.get(w.matchId);
        expect(t.id, "venue_day_slot", w.key, w.slot, s ? [strOf(s.courtId), iso(s.startAt), iso(s.endAt)] : null);
      }
    }
  }
  return {
    ok: mismatches.length === 0,
    tournaments,
    checks,
    checksByName,
    mismatches,
  };
};

/** An ApiReader over HTTP with a bearer token (a dev token locally, a parity service user's token in staging). */
export const httpApiReader = (
  baseUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): ApiReader => ({
  async get(path: string): Promise<ApiResponse> {
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, "")}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, body };
  },
});
