#!/usr/bin/env node
// Rehearsal B (proposal section 5, spec 07 7b): the staffed rotating-doubles league night, run through the API.
//
//   node scripts/testing/rehearsal-b.mjs --api URL [--seed fresh|migrated] [--races N] [--out DIR]
//        [--tokens-env NAME | --dev-tokens] [--org ORG_ID] [--tournament-slug SLUG] [--day YYYY-MM-DD]
//
// Fresh: creates an org (platform admin token), a tournament with courts C1 and C2, and a league next to it.
// Migrated: Rehearsal B has no legacy form (spec 07 decision 10). The migrated tournament found by `--tournament-slug`
// in `--org` is moved to a new org venue with C1 and C2 (its transition venue is never shared), and the league is
// created new next to it.
//
// Fixtures go on courts through publishLeagueFixtures (spec 05 5a-2). Where the API names a refusal differently from
// the proposal, the row says the API's code: REST_TIME (proposal REST_VIOLATION), OUTSIDE_WINDOW naming the holder
// (COURT_NOT_HELD), FIXTURE_STARTED for a change to a started pairing (NOT_IN_LINEUP; there is no per-round
// substitution route, a change is a re-lock).
import { pathToFileURL } from 'node:url';
import { apiClient, createRecorder, jsonDiff, loadTokens, optionsFrom, parseArgs, playerEmail, playerToken, race, staffRoles, writeResults, zonedInstant } from './rehearsal-runner.mjs';

const TZ = 'America/Chicago';
const ROLES = ['admin', 'organizer', 'staff2'];
const PEOPLE = ['Ana', 'Ben', 'Cal', 'Dee', 'Eli'];
const OVERLAP_GAP = 'Needs one person in both the tournament and the league; the API seed does not link person identity across competitions. The planning unit tests cover PLAYER_OVERLAP across holders.';

const defaultDay = () => new Date(Date.now() + 21 * 86400_000).toISOString().slice(0, 10);

export const runRehearsalB = async (options) => {
  const client = apiClient(options.api);
  const { v1 } = client;
  const rec = createRecorder();
  const startedAt = new Date().toISOString();
  const tokens = await loadTokens(options, client, ROLES);
  const admin = tokens.get('admin');
  const organizer = tokens.get('organizer') ?? admin;
  const staff2 = tokens.get('staff2') ?? organizer;
  const day = options.day ?? defaultDay();
  const at = (hhmm, zone = TZ) => zonedInstant(day, hhmm, zone);
  const ok = (res, ...codes) => (codes.length ? codes : [200, 201]).includes(res.status);
  const must = (label, res, ...codes) => {
    if (!ok(res, ...codes)) throw new Error(`${label}: HTTP ${res.status} ${res.body?.code ?? ''} ${res.body?.detail ?? ''}`.trim());
    return res.body;
  };

  const userIds = new Map();
  for (const [role, token] of staffRoles(tokens)) {
    let me = await v1('GET', '/me', { token });
    if (me.status === 404) me = await v1('POST', '/me', { token, body: { displayName: `Rehearsal ${role}` } });
    userIds.set(role, must(`profile ${role}`, me).user?.id);
  }

  // ── Setup ─────────────────────────────────────────────────────────────────────
  const tag = Math.random().toString(36).slice(2, 7);
  let orgId = options.orgId;
  if (!orgId) {
    orgId = must('create org', await v1('POST', '/orgs', { token: admin, body: { name: `Rehearsal B ${tag}`, slug: `rehearsal-b-${tag}` } })).id;
    for (const role of ['organizer', 'staff2']) {
      if (tokens.has(role) && userIds.get(role)) must(`add ${role}`, await v1('POST', `/orgs/${orgId}/members`, { token: admin, body: { userId: userIds.get(role), role: 'admin' } }), 200, 201, 409);
    }
  }

  /** A tournament holding C1 18:00-20:00 at its venue, and a league of the same org. Fresh copies for races. */
  const seedCopy = async (label) => {
    let tournament;
    let courts;
    if (options.seed === 'migrated' && label === 'main') {
      // Planner ruling (a): a migrated tournament sits on its own transition venue, which is never shared. Move it to
      // an org venue with C1 and C2 first (setTournamentVenue), then book league windows there.
      if (!options.tournamentSlug || !options.orgId) throw new Error('--seed migrated needs --org and --tournament-slug');
      const list = must('list tournaments', await v1('GET', `/tournaments?orgId=${encodeURIComponent(orgId)}&limit=100`, { token: organizer }));
      tournament = (list.items ?? []).find((t) => t.slug === options.tournamentSlug);
      if (!tournament) throw new Error(`no tournament with slug ${options.tournamentSlug} in org ${orgId}`);
      const zone0 = tournament.timezone ?? TZ;
      const venue = must('create venue', await v1('POST', `/orgs/${orgId}/venues`, { token: organizer, body: { name: `Rehearsal B venue ${tag}`, timezone: zone0 } }));
      courts = [];
      for (const n of [1, 2]) courts.push(must(`court C${n}`, await v1('POST', `/orgs/${orgId}/venues/${venue.id}/courts`, { token: organizer, body: { name: `C${n}`, number: n } })));
      must('move the migrated tournament to the org venue', await v1('PUT', `/tournaments/${tournament.id}/venue`, { token: organizer, body: { venueId: venue.id } }));
    } else {
      // An org venue with C1 and C2: only an org venue takes league windows (a tournament's own transition venue does not).
      const venue = must('create venue', await v1('POST', `/orgs/${orgId}/venues`, { token: organizer, body: { name: `Rehearsal B venue ${tag} ${label}`, timezone: TZ } }));
      courts = [];
      for (const n of [1, 2]) courts.push(must(`court C${n}`, await v1('POST', `/orgs/${orgId}/venues/${venue.id}/courts`, { token: organizer, body: { name: `C${n}`, number: n } })));
      tournament = must('create tournament', await v1('POST', '/tournaments', { token: organizer, body: { name: `Rehearsal B tournament ${tag} ${label}`, orgId, sport: 'badminton', format: 'single_elimination', timezone: TZ, startDate: at('08:00'), endDate: at('23:00') } }));
      must('tournament at the venue', await v1('PUT', `/tournaments/${tournament.id}/venue`, { token: organizer, body: { venueId: venue.id } }));
    }
    const read = must('tournament', await v1('GET', `/tournaments/${tournament.id}`, { token: organizer }));
    const zone = read.timezone ?? TZ;
    const [c1, c2] = courts;
    const tday = await v1('GET', `/tournaments/${tournament.id}/venue-days/${day}`, { token: organizer });
    must('tournament holds C1 18:00-20:00', await v1('POST', `/tournaments/${tournament.id}/venue-days/${day}/windows`, { token: organizer, body: { courtId: c1.id, startAt: at('18:00', zone), endAt: at('20:00', zone) }, version: tday.version }), 201, 200, 409);
    const league = must('create league', await v1('POST', '/tournaments', { token: organizer, body: { name: `Rehearsal B league ${tag} ${label}`, orgId, kind: 'league', sport: 'badminton', format: 'single_elimination', timezone: zone, startDate: at('08:00', zone), endDate: at('23:00', zone), settings: { gamesPerMatch: 1, pointsToWin: 21, mustWinBy: 2, maxPoints: 30, minRestTimeMinutes: 5, matchDurationMinutes: 25, bufferMinutes: 5 } } }));
    const venueId = read.venueId ?? tournament.id;
    // Fixtures are planned at the league's venue: the same org venue as the tournament.
    must('league at the venue', await v1('PUT', `/tournaments/${league.id}/venue`, { token: organizer, body: { venueId } }));
    return { tournament, league, venueId, c1, c2, zone };
  };

  // Both routes take the venue day's version as If-Match. `version` lets a race build both requests on one read.
  const leagueDayVersion = async (copy) => (await v1('GET', `/orgs/${orgId}/venues/${copy.venueId}/days/${day}`, { token: organizer })).version;
  const tournamentDayVersion = async (copy) => (await v1('GET', `/tournaments/${copy.tournament.id}/venue-days/${day}`, { token: organizer })).version;
  const bookLeague = async (copy, court, from, to, token = organizer, version) =>
    v1('POST', `/orgs/${orgId}/venues/${copy.venueId}/days/${day}/windows`, { token, body: { courtId: court.id, startAt: at(from, copy.zone), endAt: at(to, copy.zone), holder: { kind: 'league', id: copy.league.id } }, version: version ?? (await leagueDayVersion(copy)) });
  const bookTournament = async (copy, court, from, to, token = organizer, version) =>
    v1('POST', `/tournaments/${copy.tournament.id}/venue-days/${day}/windows`, { token, body: { courtId: court.id, startAt: at(from, copy.zone), endAt: at(to, copy.zone) }, version: version ?? (await tournamentDayVersion(copy)) });

  const main = await seedCopy('main');

  // ── Step 1: the shared court calendar ────────────────────────────────────────
  await rec.step('1.1', 'League books C1 19:00-20:30: COURT_WINDOW_CONFLICT naming the tournament and its window', async () => {
    const res = await bookLeague(main, main.c1, '19:00', '20:30');
    rec.check('1.1', 'COURT_WINDOW_CONFLICT naming the tournament, until 20:00', { status: res.status, code: res.body.code, holderName: res.body.holderName, until: res.body.until }, res.status === 409 && res.body.code === 'COURT_WINDOW_CONFLICT' && Boolean(res.body.holderName) && res.body.until === at('20:00', main.zone), res.ms);
  });
  await rec.step('1.2', 'League books C2 19:00-20:30: accepted', async () => {
    const res = await bookLeague(main, main.c2, '19:00', '20:30');
    rec.check('1.2', 'accepted', { status: res.status }, ok(res), res.ms);
  });
  await rec.step('1.3', 'Tournament extends onto C2 at 19:30: refused naming the league', async () => {
    const res = await bookTournament(main, main.c2, '19:30', '20:30');
    rec.check('1.3', 'COURT_WINDOW_CONFLICT naming the league', { status: res.status, code: res.body.code, holderName: res.body.holderName }, res.status === 409 && res.body.code === 'COURT_WINDOW_CONFLICT' && String(res.body.holderName ?? '').includes('league'), res.ms);
  });
  await rec.step('1.verify', 'Venue-day read: exactly two windows, C1 tournament and C2 league', async () => {
    const res = await v1('GET', `/orgs/${orgId}/venues/${main.venueId}/days/${day}`, { token: organizer });
    const windows = (res.body.windows ?? []).map((w) => `${w.courtId === main.c1.id ? 'C1' : w.courtId === main.c2.id ? 'C2' : w.courtId}:${w.holder?.kind}`).sort();
    rec.check('1.verify', 'C1:tournament, C2:league', windows, res.status === 200 && JSON.stringify(windows) === JSON.stringify(['C1:tournament', 'C2:league']), res.ms);
  });
  await rec.step('1.race', 'League and tournament book the same free court: one wins, the other is refused naming the winner', async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => {
        const copy = await seedCopy(`race1-${i}`);
        return { copy, lv: await leagueDayVersion(copy), tv: await tournamentDayVersion(copy) };
      },
      requests: ({ copy, lv, tv }) => [() => bookLeague(copy, copy.c2, '19:00', '20:00', organizer, lv), () => bookTournament(copy, copy.c2, '19:00', '20:00', staff2, tv)],
      // The loser is refused by name (COURT_WINDOW_CONFLICT). When both read the same version the loser's write is
      // stale (STALE_WRITE or 412); a client re-reads and retries once, and that retry must name the winner.
      classify: async ([a, b], { copy }) => {
        const named = (r) => r.status === 409 && r.body.code === 'COURT_WINDOW_CONFLICT';
        const stale = (r) => r.status === 412 || (r.status === 409 && r.body.code === 'STALE_WRITE');
        if (ok(a) && named(b)) return 'league won';
        if (ok(b) && named(a)) return 'tournament won';
        if (ok(a) && stale(b) && named(await bookTournament(copy, copy.c2, '19:00', '20:00', staff2))) return 'league won (loser retried)';
        if (ok(b) && stale(a) && named(await bookLeague(copy, copy.c2, '19:00', '20:00'))) return 'tournament won (loser retried)';
        // Simultaneous transactions can both be cancelled: both reload and retry, one saves, the other is refused by name.
        if (stale(a) && stale(b) && ok(await bookLeague(copy, copy.c2, '19:00', '20:00')) && named(await bookTournament(copy, copy.c2, '19:00', '20:00', staff2))) return 'both stale, retried';
        return null;
      },
    });
    // Planner ruling (b): the loser is COURT_WINDOW_CONFLICT, or STALE_WRITE then COURT_WINDOW_CONFLICT on one retry (both may be stale; then one retry saves); counts per outcome are reported.
    rec.check('1.race', 'every run: one accepted, the other named directly or after one retry; no 5xx', r, r.ok, null);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '1.race', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });

  // ── Step 2: individual attendance and lineup lock ────────────────────────────
  // Eli's phone: a player sign-in linked to Eli's roster entry by verified email (main copy only).
  const eliEmail = playerEmail(tokens, 'Eli', `eli.${tag}@rehearsal.test`);
  const anaEmail = playerEmail(tokens, 'Ana', `ana.${tag}@rehearsal.test`);
  const seedLeague = async (copy, phone = false) => {
    const people = {};
    for (const name of PEOPLE) {
      const p = must(`player ${name}`, await v1('POST', `/tournaments/${copy.league.id}/players`, { token: organizer, body: { firstName: name, lastName: `Rehearsal ${tag}`, ...(phone && name === 'Eli' ? { email: eliEmail } : {}), ...(phone && name === 'Ana' ? { email: anaEmail } : {}) } }));
      people[name] = { playerId: p.id, personId: p.globalPlayerId ?? null };
    }
    const session = must('session 1', await v1('POST', `/tournaments/${copy.league.id}/league-sessions`, { token: organizer, body: { name: 'Session 1', day, startAt: at('19:00', copy.zone), endAt: at('20:30', copy.zone) } }));
    if (PEOPLE.some((n) => !people[n].personId)) {
      const roster = must('roster', await v1('GET', `/tournaments/${copy.league.id}/players?limit=100`, { token: organizer }));
      for (const p of roster.items ?? []) for (const n of PEOPLE) if (people[n].playerId === p.id) people[n].personId = p.globalPlayerId;
    }
    return { people, session };
  };
  const attend = (copy, person, token = organizer) => v1('PUT', `/tournaments/${copy.league.id}/players/${person.playerId}/attendance`, { token, body: { disposition: 'present', dateKey: day } });
  const lock = (copy, session, personIds, token = organizer) => v1('POST', `/tournaments/${copy.league.id}/league-sessions/${session.id}/lineup`, { token, body: { personIds }, version: session.version });
  const readSession = async (copy, session) => must('session read', await v1('GET', `/tournaments/${copy.league.id}/league-sessions/${session.id}`, { token: organizer }));

  const { people, session } = await seedLeague(main, true);
  const eliToken = await playerToken(options, client, tokens, 'Eli', eliEmail);
  if (eliToken) {
    let me = await v1('GET', '/me', { token: eliToken });
    if (me.status === 404) me = await v1('POST', '/me', { token: eliToken, body: { displayName: 'Eli Rehearsal' } });
    must('phone profile Eli', me);
  }
  /** What Eli's phone reads for session 1: the league session row and Eli's league matches. */
  const eliSees = async () => {
    const sessions = must("Eli's league sessions", await v1('GET', '/me/league-sessions', { token: eliToken })).items ?? [];
    const row = sessions.find((x) => x.session?.id === session.id);
    const matches = must("Eli's matches", await v1('GET', `/me/matches?tournamentId=${main.league.id}&status=all`, { token: eliToken })).items ?? [];
    return { listed: Boolean(row), inLineup: row?.inLineup ?? null, standby: row?.standby ?? null, late: row?.late ?? null, fixtures: matches.length };
  };
  let eliBefore = null;
  const four = ['Ana', 'Ben', 'Cal', 'Dee'].map((n) => people[n].personId);
  const publish = async (copy, s, token = organizer, version, key) =>
    v1('POST', `/tournaments/${copy.league.id}/league-sessions/${s.id}/fixtures`, { token, body: {}, version: version ?? (await leagueDayVersion(copy)), key });
  await rec.step('2.1', 'Publish before any lock: LINEUP_NOT_LOCKED', async () => {
    const res = await publish(main, session);
    rec.check('2.1', '409 LINEUP_NOT_LOCKED', { status: res.status, code: res.body.code }, res.status === 409 && res.body.code === 'LINEUP_NOT_LOCKED', res.ms);
  });
  await rec.step('2.2', 'Record attendance for Ana, Ben, Cal and Dee, one at a time', async () => {
    const results = [];
    for (const n of ['Ana', 'Ben', 'Cal', 'Dee']) results.push((await attend(main, people[n])).status);
    rec.check('2.2', 'four 200s', results, results.every((s) => s === 200), null);
  });
  let locked = session;
  if (eliToken) eliBefore = await eliSees();
  await rec.step('2.3', 'Lock a lineup naming Eli: NOT_PRESENT naming Eli', async () => {
    const res = await lock(main, session, [...four.slice(0, 3), people.Eli.personId]);
    rec.check('2.3', 'NOT_PRESENT with Eli', { status: res.status, code: res.body.code, personIds: res.body.personIds }, res.status === 409 && res.body.code === 'NOT_PRESENT' && JSON.stringify(res.body.personIds) === JSON.stringify([people.Eli.personId]), res.ms);
  });
  await rec.step('2.4', 'Lock: four people in the order Ana, Ben, Cal, Dee; Eli enrolled, not present', async () => {
    const res = await lock(main, session, four);
    if (ok(res)) locked = res.body;
    const detail = await readSession(main, session);
    const names = (detail.lineup ?? []).map((p) => p.name.split(' ')[0]);
    const eliAbsent = (detail.enrolledNotPresent ?? []).some((p) => p.personId === people.Eli.personId);
    rec.check('2.4', 'locked; lineup Ana, Ben, Cal, Dee; Eli enrolled not present', { status: res.status, state: res.body.state, names, eliAbsent }, ok(res) && res.body.state === 'locked' && JSON.stringify(names) === JSON.stringify(['Ana', 'Ben', 'Cal', 'Dee']) && eliAbsent, res.ms);
  });
  await rec.step('2.5', 'Season game length changes to 15 after the lock: session 1 still plays to 21', async () => {
    const league = must('league', await v1('GET', `/tournaments/${main.league.id}`, { token: organizer }));
    const patched = await v1('PATCH', `/tournaments/${main.league.id}/settings`, { token: organizer, body: { pointsToWin: 15 }, version: league.version });
    const detail = await readSession(main, session);
    const rules = detail.session?.rules ?? detail.rules;
    if (rules === undefined) rec.gap('2.5', 'Session 1 still plays to 21', 'The session read does not expose its pinned rules; the API test league.test.ts step 2 covers it on the table.');
    else rec.check('2.5', 'pointsToWin 21 on the session', { patched: patched.status, pointsToWin: rules.pointsToWin }, ok(patched) && rules.pointsToWin === 21, patched.ms);
  });
  await rec.step('2.6', 'Eli arrives after the lock: recorded as late standby; no fixture changes', async () => {
    const res = await attend(main, people.Eli);
    const detail = await readSession(main, session);
    const eli = (detail.standby ?? []).find((p) => p.personId === people.Eli.personId);
    rec.check('2.6', 'standby, late', { status: res.status, standby: Boolean(eli), late: eli?.late === true, lineup: (detail.lineup ?? []).length }, res.status === 200 && eli?.late === true && (detail.lineup ?? []).length === 4, res.ms);
  });
  await rec.step('2.verify', 'Lineup read returns the same four on every call', async () => {
    const reads = [];
    for (let i = 0; i < 3; i += 1) reads.push(JSON.stringify(((await readSession(main, session)).session ?? {}).lineup));
    rec.check('2.verify', 'three identical reads of the four', reads[0], new Set(reads).size === 1 && reads[0] === JSON.stringify(four), null);
  });
  await rec.step('2.race', "Record Eli's attendance and lock together: Eli is in or late, never silently dropped", async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => {
        const copy = await seedCopy(`race2-${i}`);
        const s = await seedLeague(copy);
        for (const n of ['Ana', 'Ben', 'Cal', 'Dee']) must('attend', await attend(copy, s.people[n]));
        return { copy, ...s };
      },
      requests: ({ copy, people: p, session: s }) => [() => attend(copy, p.Eli, staff2), () => lock(copy, s, ['Ana', 'Ben', 'Cal', 'Dee'].map((n) => p[n].personId))],
      classify: async ([att, lk], { copy, people: p, session: s }) => {
        if (!ok(att) || !ok(lk)) return null;
        const detail = await readSession(copy, s);
        const eli = (detail.standby ?? []).find((x) => x.personId === p.Eli.personId);
        if (!eli) return null;
        return eli.late === true ? 'lock first, Eli late' : 'attendance first, Eli standby';
      },
    });
    rec.check('2.race', 'every run allowed; no 5xx', r, r.ok, null);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '2.race', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });
  if (!eliToken) rec.gap('2.player', "Eli's phone: no fixture before the lock; standby, no fixtures after", 'Skipped: no player sign-in for Eli (tokens JSON "player:Eli" and "player:Eli:email", or --dev-tokens locally).');
  else await rec.step('2.player', "Eli's phone: no fixture before the lock; standby (late), not in the lineup, no fixtures after", async () => {
    const after = await eliSees();
    rec.check('2.player', 'before: session listed, not in lineup, not standby, 0 fixtures; after: standby and late, not in lineup, 0 fixtures', { before: eliBefore, after }, eliBefore?.listed === true && eliBefore.inLineup === false && eliBefore.standby === false && eliBefore.fixtures === 0 && after.listed && after.inLineup === false && after.standby === true && after.late === true && after.fixtures === 0);
  });

  // ── Steps 3 and 4: fixtures on the shared court ──────────────────────────────
  const getMatch = async (copy, id) => must('match', await v1('GET', `/tournaments/${copy.league.id}/matches/${id}`, { token: organizer }));
  const games = (pairs) => pairs.map(([score1, score2], i) => ({ gameNumber: i + 1, score1, score2 }));
  const complete = async (copy, id, pairs, { token = organizer, key } = {}) =>
    v1('POST', `/tournaments/${copy.league.id}/matches/${id}/complete`, { token, body: { scores: games(pairs) }, version: (await getMatch(copy, id)).version, key });
  const correct = async (copy, id, pairs, { key, revision } = {}) => {
    const m = await getMatch(copy, id);
    return v1('POST', `/tournaments/${copy.league.id}/matches/${id}/corrections`, { token: organizer, body: { scores: games(pairs), reason: 'Rehearsal B: umpire sheet' }, version: revision ?? m.resultRevision, key });
  };
  const startOn = async (copy, id, court, extra = {}) =>
    v1('POST', `/tournaments/${copy.league.id}/matches/${id}/start`, { token: organizer, body: { courtId: court.id, ...extra }, version: (await getMatch(copy, id)).version });
  const standings = async (copy, s) => must('standings', await v1('GET', `/tournaments/${copy.league.id}/league-standings?sessionId=${s.id}`, { token: organizer }));
  const tableOf = (rows) => (rows ?? []).map((r) => `${r.name.split(' ')[0]} ${r.won} ${r.pointsDifference >= 0 ? '+' : ''}${r.pointsDifference}`);
  const byRound = (fixtures) => Object.fromEntries((fixtures ?? []).map((f) => [f.key.split('-').pop(), f.matchId]));
  // A side is a pair, not an order: names sorted inside each side.
  const names = (side, ppl) => (side ?? []).map((x) => Object.keys(ppl).find((n) => ppl[n].personId === x.personId)).sort().join('');
  // Results that give the proposal's table: AB beat CD by 6, AC beat BD by 3, BC beat AD by 2 (one game to 21).
  const RESULTS = { R1: [[21, 15]], R2: [[21, 18]], R3: [[19, 21]] };
  /** A fresh copy with a locked lineup of Ana, Ben, Cal, Dee, a C2 league window and published fixtures. */
  const publishedCopy = async (label) => {
    const copy = await seedCopy(label);
    must('league window C2', await bookLeague(copy, copy.c2, '19:00', '20:30'));
    const s = await seedLeague(copy);
    for (const n of ['Ana', 'Ben', 'Cal', 'Dee', 'Eli']) must('attend', await attend(copy, s.people[n]));
    const locked = must('lock', await lock(copy, s.session, ['Ana', 'Ben', 'Cal', 'Dee'].map((n) => s.people[n].personId)));
    const pub = must('publish', await publish(copy, s.session));
    return { copy, people: s.people, session: s.session, locked, rounds: byRound(pub.fixtures) };
  };
  const rotationOf = (detail, ppl) => (detail.fixtures ?? []).map((f) => `${names(f.sideA, ppl)}-${names(f.sideB, ppl)}`);
  const OVERRIDE = { force: true, overrideReason: 'Rehearsal B: league night runs back to back' };

  let rounds = {};
  await rec.step('3.1', 'Publish: three fixtures on C2 at 19:00, 19:30, 20:00 in the AB-CD, AC-BD, AD-BC rotation', async () => {
    const res = await publish(main, session);
    rounds = byRound(res.body.fixtures);
    const slots = (res.body.venueDay?.slots ?? []).filter((x) => Object.values(rounds).includes(x.matchId));
    const plan = ['R1', 'R2', 'R3'].map((r) => {
      const slot = slots.find((x) => x.matchId === rounds[r]);
      return slot ? `${r} ${slot.courtId === main.c2.id ? 'C2' : slot.courtId === main.c1.id ? 'C1' : slot.courtId} ${slot.startAt}` : `${r} unplanned`;
    });
    const want = [`R1 C2 ${at('19:00', main.zone)}`, `R2 C2 ${at('19:30', main.zone)}`, `R3 C2 ${at('20:00', main.zone)}`];
    const rotation = rotationOf(await readSession(main, session), people);
    rec.check('3.1', 'three fixtures planned as wanted; rotation AB-CD, AC-BD, AD-BC; nothing unscheduled', { status: res.status, code: res.body.code, plan, rotation, unscheduled: res.body.unscheduled?.length, incomplete: res.body.incomplete }, ok(res) && JSON.stringify(plan) === JSON.stringify(want) && JSON.stringify(rotation) === JSON.stringify(['AnaBen-CalDee', 'AnaCal-BenDee', 'AnaDee-BenCal']) && res.body.unscheduled?.length === 0, res.ms);
  });
  await rec.step('3.2', 'Publish retries: same key returns the stored response; new key keeps the same three fixture ids', async () => {
    const key = crypto.randomUUID();
    const version = await leagueDayVersion(main);
    const first = await publish(main, session, organizer, version, key);
    const replay = await publish(main, session, organizer, version, key);
    const fresh = await publish(main, session);
    const diff = jsonDiff(first.body, replay.body);
    const same = JSON.stringify(byRound(fresh.body.fixtures)) === JSON.stringify(rounds);
    rec.check('3.2', 'replay equals the first answer; new key: same fixture ids', { first: first.status, replay: replay.status, diff, fresh: fresh.status, same }, ok(first) && replay.status === first.status && diff.length === 0 && ok(fresh) && same, first.ms);
  });
  await rec.step('3.3', 'Round 1 started: unlock refused; Eli for Dee changes round 1, so it is refused (FIXTURE_STARTED); then 3.4', async () => {
    const c = await publishedCopy('relock');
    const started = await startOn(c.copy, c.rounds.R1, c.copy.c2);
    const busy = await v1('DELETE', `/tournaments/${c.copy.league.id}/league-sessions/${c.session.id}/lineup`, { token: organizer, version: (await readSession(c.copy, c.session)).session.version });
    must('round 1 result', await complete(c.copy, c.rounds.R1, RESULTS.R1));
    const opened = must('unlock', await v1('DELETE', `/tournaments/${c.copy.league.id}/league-sessions/${c.session.id}/lineup`, { token: organizer, version: (await readSession(c.copy, c.session)).session.version }));
    const pid = (...n) => n.map((x) => c.people[x].personId);
    const sub = await lock(c.copy, opened, pid('Ana', 'Ben', 'Cal', 'Eli'));
    rec.check('3.3', 'unlock 409 FIXTURES_IN_PLAY while on court; Eli for Dee 409 FIXTURE_STARTED naming round 1', { started: started.status, unlock: [busy.status, busy.body.code], sub: [sub.status, sub.body.code, sub.body.fixtureKeys] }, ok(started) && busy.status === 409 && busy.body.code === 'FIXTURES_IN_PLAY' && sub.status === 409 && sub.body.code === 'FIXTURE_STARTED' && JSON.stringify(sub.body.fixtureKeys) === JSON.stringify([`${c.session.id}-G1-R1`]), sub.ms);
    await rec.step('3.4', 'Re-lock with round 1 final keeps round 1 and replaces rounds 2 and 3 in place', async () => {
      // Swapping Cal and Dee keeps AB-CD; rounds 2 and 3 become AD-BC and AC-BD on the same fixture ids.
      const relock = await lock(c.copy, (await readSession(c.copy, c.session)).session, pid('Ana', 'Ben', 'Dee', 'Cal'));
      // The re-lock changes the lineup; publishing again rebuilds the unplayed rounds on their fixture ids.
      const again = await publish(c.copy, c.session);
      const detail = await readSession(c.copy, c.session);
      const rotation = rotationOf(detail, c.people);
      const ids = (detail.fixtures ?? []).map((f) => f.matchId ?? f.id);
      const sameIds = JSON.stringify(ids) === JSON.stringify([c.rounds.R1, c.rounds.R2, c.rounds.R3]);
      rec.check('3.4', 'locked; rotation AB-CD (kept), AD-BC, AC-BD; fixture ids unchanged', { status: relock.status, code: relock.body.code, publish: [again.status, again.body.code], rotation, ids, sameIds }, ok(relock) && ok(again) && JSON.stringify(rotation) === JSON.stringify(['AnaBen-CalDee', 'AnaDee-BenCal', 'AnaCal-BenDee']) && sameIds, relock.ms);
    });
  });
  await rec.step('3.5', 'Withdraw Dee after round 1 is final: rounds 2 and 3 incomplete, count for nobody', async () => {
    const c = await publishedCopy('withdraw');
    must('round 1 result', await complete(c.copy, c.rounds.R1, RESULTS.R1));
    const res = await v1('PUT', `/tournaments/${c.copy.league.id}/players/${c.people.Dee.playerId}/attendance`, { token: organizer, body: { disposition: 'withdrawn', dateKey: day } });
    const flags = ((await readSession(c.copy, c.session)).fixtures ?? []).map((f) => Boolean(f.incomplete));
    const start = await startOn(c.copy, c.rounds.R2, c.copy.c2, OVERRIDE);
    const winners = tableOf((await standings(c.copy, c.session)).rows).filter((r) => !/ 0 /.test(r));
    rec.check('3.5', 'R1 kept; R2 and R3 incomplete; R2 cannot start (FIXTURE_INCOMPLETE); only Ana and Ben have a win', { status: res.status, flags, start: [start.status, start.body.code], winners }, res.status === 200 && JSON.stringify(flags) === JSON.stringify([false, true, true]) && start.status === 409 && start.body.code === 'FIXTURE_INCOMPLETE' && winners.length === 2 && winners.every((r) => /^(Ana|Ben) 1 /.test(r)), res.ms);
  });
  rec.gap('3.6', 'Publish with Ana in a tournament match at 19:30: PERSON_OVERLAP', OVERLAP_GAP);
  await rec.step('3.race', 'Two staff sessions publish together: three fixtures', async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => {
        const copy = await seedCopy(`race3-${i}`);
        must('league window C2', await bookLeague(copy, copy.c2, '19:00', '20:30'));
        const s = await seedLeague(copy);
        for (const n of ['Ana', 'Ben', 'Cal', 'Dee']) must('attend', await attend(copy, s.people[n]));
        must('lock', await lock(copy, s.session, ['Ana', 'Ben', 'Cal', 'Dee'].map((n) => s.people[n].personId)));
        return { copy, session: s.session, version: await leagueDayVersion(copy) };
      },
      requests: ({ copy, session: s, version }) => [() => publish(copy, s, organizer, version), () => publish(copy, s, staff2, version)],
      // Both read one ledger version: one writes; the other is stale (412 or STALE_WRITE) and its retry finds the same three.
      classify: async ([a, b], { copy, session: s }) => {
        const stale = (x) => x.status === 412 || (x.status === 409 && x.body.code === 'STALE_WRITE');
        const winner = ok(a) ? a : ok(b) ? b : null;
        const loser = winner === a ? b : a;
        if (!winner || !(ok(loser) || stale(loser))) return null;
        const retry = ok(loser) ? loser : await publish(copy, s, staff2);
        const count = ((await readSession(copy, s)).fixtures ?? []).length;
        if (!ok(retry) || count !== 3 || JSON.stringify(byRound(retry.body.fixtures)) !== JSON.stringify(byRound(winner.body.fixtures))) return null;
        return winner === a ? 'organizer won' : 'staff2 won';
      },
    });
    rec.check('3.race', 'every run: three fixtures once; the loser is stale and its retry finds them; no 5xx', r, r.ok, null);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '3.race', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });

  await rec.step('4.1', "Move round 1 to C1: OUTSIDE_WINDOW, held by another event until 20:00", async () => {
    const res = await v1('PUT', `/tournaments/${main.league.id}/venue-days/${day}/schedule/slots/${rounds.R1}`, { token: organizer, body: { courtId: main.c1.id, startAt: at('19:00', main.zone), endAt: at('19:25', main.zone) }, version: await leagueDayVersion(main) });
    // The holder's name follows the venue-day naming policy (the league may see "In use"); its end time is shown to organizers.
    const c = (res.body.conflicts ?? []).find((x) => x.code === 'OUTSIDE_WINDOW') ?? {};
    rec.check('4.1', '409 OUTSIDE_WINDOW on C1 with a holder name and free at 20:00', { status: res.status, code: res.body.code, courtIsC1: c.courtId === main.c1.id, holderName: c.holderName, nextFreeAt: c.nextFreeAt }, res.status === 409 && res.body.code === 'OUTSIDE_WINDOW' && c.courtId === main.c1.id && Boolean(c.holderName) && c.nextFreeAt === at('20:00', main.zone), res.ms);
  });
  await rec.step('4.2', 'Round 1 on C2: Ana and Ben win 21-15', async () => {
    const started = await startOn(main, rounds.R1, main.c2);
    const res = await complete(main, rounds.R1, RESULTS.R1);
    rec.check('4.2', 'started on C2, completed', { started: [started.status, started.body.code], completed: [res.status, res.body.code] }, ok(started) && ok(res), res.ms);
  });
  await rec.step('4.3', 'Round 2 straight after: REST_TIME inside the 5-minute rest, then accepted with an organizer override', async () => {
    const refused = await startOn(main, rounds.R2, main.c2);
    const forced = await startOn(main, rounds.R2, main.c2, OVERRIDE);
    const done = await complete(main, rounds.R2, RESULTS.R2);
    const forcedR3 = await startOn(main, rounds.R3, main.c2, OVERRIDE);
    const doneR3 = await complete(main, rounds.R3, RESULTS.R3);
    rec.check('4.3', '409 REST_TIME, then started with force; rounds 2 and 3 completed', { refused: [refused.status, refused.body.code], forced: [forced.status, forced.body.code], done: done.status, r3: [forcedR3.status, doneR3.status] }, refused.status === 409 && refused.body.code === 'REST_TIME' && ok(forced) && ok(done) && ok(forcedR3) && ok(doneR3), refused.ms);
  });
  await rec.step('4.4', 'Standings Ana 2 +7, Ben 2 +5, Cal 2 -1, Dee 0 -11', async () => {
    const t = await standings(main, session);
    const rows = tableOf(t.rows).filter((r) => !r.startsWith('Eli'));
    rec.check('4.4', 'live table as the proposal', { source: t.source, rows }, t.source === 'live' && JSON.stringify(rows) === JSON.stringify(['Ana 2 +7', 'Ben 2 +5', 'Cal 2 -1', 'Dee 0 -11']), null);
  });
  await rec.step('4.5', 'Finalise retries: same key stored, new key refused as final', async () => {
    const c = await publishedCopy('finalise');
    const key = crypto.randomUUID();
    const version = (await getMatch(c.copy, c.rounds.R1)).version;
    const send = (k) => v1('POST', `/tournaments/${c.copy.league.id}/matches/${c.rounds.R1}/complete`, { token: organizer, body: { scores: games(RESULTS.R1) }, version, key: k });
    const first = await send(key);
    const replay = await send(key);
    const fresh = await complete(c.copy, c.rounds.R1, RESULTS.R1);
    const diff = jsonDiff(first.body, replay.body);
    rec.check('4.5', 'replay equals the first answer; new key 409 MATCH_FINAL', { first: first.status, replay: replay.status, diff, fresh: [fresh.status, fresh.body.code] }, ok(first) && replay.status === first.status && diff.length === 0 && fresh.status === 409 && fresh.body.code === 'MATCH_FINAL', first.ms);
  });
  const anaToken = await playerToken(options, client, tokens, 'Ana', anaEmail);
  if (!anaToken) rec.gap('4.6.phone', "Ana finalises from her phone: not authorised", 'Skipped: no player sign-in for Ana (tokens JSON "player:Ana", or --dev-tokens locally).');
  await rec.step('4.6', 'Ana finalises from her phone: not authorised; 21-20 refused by score validation', async () => {
    const c = await publishedCopy('phone');
    const bad = await complete(c.copy, c.rounds.R1, [[21, 20]]);
    let phone = null;
    if (anaToken) {
      let me = await v1('GET', '/me', { token: anaToken });
      if (me.status === 404) me = await v1('POST', '/me', { token: anaToken, body: { displayName: 'Ana Rehearsal' } });
      phone = await v1('POST', `/tournaments/${c.copy.league.id}/matches/${c.rounds.R1}/complete`, { token: anaToken, body: { scores: games(RESULTS.R1) }, version: (await getMatch(c.copy, c.rounds.R1)).version });
    }
    rec.check('4.6', "phone 403; organizer's 21-20 is 422", { phone: phone && [phone.status, phone.body.code], bad: [bad.status, bad.body.code] }, (phone === null || phone.status === 403) && bad.status === 422, bad.ms);
  });

  // ── Step 5: close ─────────────────────────────────────────────────────────────
  const close = (copy, s, expectedCounter, key, token = organizer) => v1('POST', `/tournaments/${copy.league.id}/league-sessions/${s.id}/close`, { token, body: { expectedCounter }, key });
  await rec.step('5.1', 'Correction first, then close: snapshot 1 with the corrected table', async () => {
    const fixed = await correct(main, rounds.R3, [[21, 19]]); // AD now beat BC by 2
    const counter = ((await readSession(main, session)).session ?? {}).counter;
    const closed = await close(main, session, counter);
    const t = await standings(main, session);
    const rows = tableOf(t.rows).filter((r) => !r.startsWith('Eli'));
    rec.check('5.1', 'corrected; closed snapshot 1; Ana 3 +11, Ben 1 +1, Cal 1 -5, Dee 1 -7', { corrected: [fixed.status, fixed.body.code], closed: [closed.status, closed.body.snapshotCount], source: t.source, rows }, ok(fixed) && ok(closed) && closed.body.snapshotCount === 1 && t.source === 'snapshot' && JSON.stringify(rows) === JSON.stringify(['Ana 3 +11', 'Ben 1 +1', 'Cal 1 -5', 'Dee 1 -7']), fixed.ms);
  });
  await rec.step('5.2', 'Close first: snapshot 1; reopen needs a reason; close again gives snapshot 2', async () => {
    const c = await publishedCopy('close-first');
    const before = (await readSession(c.copy, c.session)).session;
    const closed = await close(c.copy, c.session, before.counter);
    const reopenBlank = await v1('POST', `/tournaments/${c.copy.league.id}/league-sessions/${c.session.id}/reopen`, { token: organizer, body: { reason: '  ' } });
    const reopened = await v1('POST', `/tournaments/${c.copy.league.id}/league-sessions/${c.session.id}/reopen`, { token: organizer, body: { reason: 'Rehearsal B: correction after close' } });
    const again = await close(c.copy, c.session, ((await readSession(c.copy, c.session)).session ?? {}).counter);
    rec.check('5.2', 'closed snapshot 1; blank reason 422 REASON_REQUIRED; reopened; closed snapshot 2', { closed: [closed.status, closed.body.snapshotCount], blank: [reopenBlank.status, reopenBlank.body.code], reopened: reopened.status, again: [again.status, again.body.snapshotCount] }, ok(closed) && closed.body.snapshotCount === 1 && reopenBlank.status === 422 && reopenBlank.body.code === 'REASON_REQUIRED' && ok(reopened) && ok(again) && again.body.snapshotCount === 2, closed.ms);
  });
  await rec.step('5.3', 'Close retries: same key returns the stored response; a new key is refused as already closed', async () => {
    const copy = await seedCopy('retries');
    const s = await seedLeague(copy);
    for (const n of ['Ana', 'Ben', 'Cal', 'Dee']) must('attend', await attend(copy, s.people[n]));
    const l = must('lock', await lock(copy, s.session, ['Ana', 'Ben', 'Cal', 'Dee'].map((n) => s.people[n].personId)));
    const key = crypto.randomUUID();
    const first = await close(copy, s.session, l.counter, key);
    const replay = await close(copy, s.session, l.counter, key);
    const fresh = await close(copy, s.session, l.counter);
    const after = await readSession(copy, s.session);
    const diff = jsonDiff(first.body, replay.body);
    rec.check('5.3', 'replay equals the first answer; new key 409 ALREADY_CLOSED; one snapshot', { first: first.status, replay: replay.status, diff, fresh: [fresh.status, fresh.body.code], snapshots: after.session?.snapshotCount }, ok(first) && replay.status === first.status && diff.length === 0 && fresh.status === 409 && fresh.body.code === 'ALREADY_CLOSED' && after.session?.snapshotCount === 1, first.ms);
  });
  await rec.step('5.3b', 'Correction retries: same key stored; new key naming revision 1 gives 412 STALE_REVISION', async () => {
    const c = await publishedCopy('correct-retries');
    must('round 1 result', await complete(c.copy, c.rounds.R1, RESULTS.R1));
    const revision = (await getMatch(c.copy, c.rounds.R1)).resultRevision;
    const key = crypto.randomUUID();
    const first = await correct(c.copy, c.rounds.R1, [[21, 12]], { key, revision });
    const replay = await correct(c.copy, c.rounds.R1, [[21, 12]], { key, revision });
    const fresh = await correct(c.copy, c.rounds.R1, [[21, 10]], { revision });
    const diff = jsonDiff(first.body, replay.body);
    rec.check('5.3b', 'replay equals the first answer; new key on the old revision 412 STALE_REVISION', { revision, first: [first.status, first.body.code], replay: replay.status, diff, fresh: [fresh.status, fresh.body.code] }, ok(first) && replay.status === first.status && diff.length === 0 && fresh.status === 412 && fresh.body.code === 'STALE_REVISION', first.ms);
  });
  await rec.step('5.race', 'Correction and close together: never a snapshot that disagrees with official revisions', async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => {
        const c = await publishedCopy(`race5c-${i}`);
        for (const round of ['R1', 'R2', 'R3']) must(`${round} result`, await complete(c.copy, c.rounds[round], RESULTS[round]));
        const m = await getMatch(c.copy, c.rounds.R3);
        return { ...c, counter: ((await readSession(c.copy, c.session)).session ?? {}).counter, revision: m.resultRevision };
      },
      requests: ({ copy, session: s, rounds: rr, counter, revision }) => [() => correct(copy, rr.R3, [[21, 19]], { revision }), () => close(copy, s, counter, undefined, staff2)],
      classify: async ([fix, cl], { copy, session: s }) => {
        const rows = tableOf((await standings(copy, s)).rows).filter((r) => !r.startsWith('Eli'));
        const uncorrected = JSON.stringify(['Ana 2 +7', 'Ben 2 +5', 'Cal 2 -1', 'Dee 0 -11']);
        if (ok(cl) && fix.status === 409 && fix.body.code === 'SESSION_CLOSED' && JSON.stringify(rows) === uncorrected) return 'close first';
        if (ok(fix) && cl.status === 409 && cl.body.code === 'STALE_COUNTER') return 'correction first';
        return null;
      },
    });
    rec.check('5.race', 'every run: close first (correction SESSION_CLOSED, snapshot uncorrected) or correction first (close STALE_COUNTER); no 5xx', r, r.ok, null);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '5.race', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });
  await rec.step('5.race2', 'Two closes together: one snapshot', async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => {
        const copy = await seedCopy(`race5-${i}`);
        const s = await seedLeague(copy);
        for (const n of ['Ana', 'Ben', 'Cal', 'Dee']) must('attend', await attend(copy, s.people[n]));
        const l = must('lock', await lock(copy, s.session, ['Ana', 'Ben', 'Cal', 'Dee'].map((n) => s.people[n].personId)));
        return { copy, session: s.session, counter: l.counter };
      },
      requests: ({ copy, session: s, counter }) => [() => close(copy, s, counter), () => close(copy, s, counter, undefined, staff2)],
      classify: async (results, { copy, session: s }) => {
        const wins = results.filter((x) => ok(x)).length;
        const refused = results.filter((x) => x.status === 409).length;
        const detail = await readSession(copy, s);
        if (wins === 1 && refused === 1 && detail.session?.snapshotCount === 1) return results[0].status < 300 ? 'first won' : 'second won';
        return null;
      },
    });
    rec.check('5.race2', 'every run: one close, one 409, one snapshot; no 5xx', r, r.ok, null);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '5.race2', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });
  await rec.step('5.verify', 'Session standings equal the latest snapshot', async () => {
    const res = await v1('GET', `/tournaments/${main.league.id}/league-standings?sessionId=${session.id}`, { token: organizer });
    rec.check('5.verify', 'standings read from the snapshot', { status: res.status, source: res.body.source }, res.status === 200 && res.body.source === 'snapshot', res.ms);
  });

  return writeResults(options.out, { rehearsal: 'Rehearsal B', seed: options.seed, api: options.api, races: options.races, startedAt, day, orgId, leagueId: main.league.id, tournamentId: main.tournament.id, throttled: client.stats.throttled }, rec.rows);
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const result = await runRehearsalB(optionsFrom(parseArgs(process.argv.slice(2))));
    console.log(`Rehearsal B: ${result.totals.pass} pass, ${result.totals.fail} fail, ${result.totals.warn} warn, ${result.totals.gap} gap`);
    process.exitCode = result.totals.fail === 0 ? 0 : 2;
  } catch (err) {
    console.error(`Rehearsal B could not run: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
