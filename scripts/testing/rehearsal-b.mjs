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
// Steps 3 and 4 and the corrections of step 5 need fixtures on courts; the publish route is not built yet (spec 05
// 5a-2), so they are reported as gaps with their step numbers.
import { pathToFileURL } from 'node:url';
import { apiClient, createRecorder, jsonDiff, loadTokens, optionsFrom, parseArgs, playerEmail, playerToken, race, staffRoles, writeResults, zonedInstant } from './rehearsal-runner.mjs';

const TZ = 'America/Chicago';
const ROLES = ['admin', 'organizer', 'staff2'];
const PEOPLE = ['Ana', 'Ben', 'Cal', 'Dee', 'Eli'];
const PUBLISH_GAP = 'Fixtures cannot be published onto courts through the API yet (spec 05 5a-2).';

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
    const league = must('create league', await v1('POST', '/tournaments', { token: organizer, body: { name: `Rehearsal B league ${tag} ${label}`, orgId, kind: 'league', sport: 'badminton', format: 'single_elimination', timezone: zone, startDate: at('08:00', zone), endDate: at('23:00', zone), settings: { gamesPerMatch: 1, pointsToWin: 21, mustWinBy: 2, maxPoints: 30, minRestTimeMinutes: 5 } } }));
    const venueId = read.venueId ?? tournament.id;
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
        return null;
      },
    });
    // Planner ruling (b): the loser is COURT_WINDOW_CONFLICT, or STALE_WRITE then COURT_WINDOW_CONFLICT on one retry; counts per outcome are reported.
    rec.check('1.race', 'every run: one accepted, the other named directly or after one retry; no 5xx', r, r.ok, null);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '1.race', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });

  // ── Step 2: individual attendance and lineup lock ────────────────────────────
  // Eli's phone: a player sign-in linked to Eli's roster entry by verified email (main copy only).
  const eliEmail = playerEmail(tokens, 'Eli', `eli.${tag}@rehearsal.test`);
  const seedLeague = async (copy, phone = false) => {
    const people = {};
    for (const name of PEOPLE) {
      const p = must(`player ${name}`, await v1('POST', `/tournaments/${copy.league.id}/players`, { token: organizer, body: { firstName: name, lastName: `Rehearsal ${tag}`, ...(phone && name === 'Eli' ? { email: eliEmail } : {}) } }));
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
  rec.gap('2.1', 'Publish before any lock: LINEUP_NOT_LOCKED', PUBLISH_GAP);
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
  for (const [step, expectation] of [
    ['3.1', 'Publish: three fixtures on C2 at 19:00, 19:30, 20:00 in the AB-CD, AC-BD, AD-BC rotation'],
    ['3.2', 'Publish retries: same key returns the stored response; new key keeps the same three fixture ids'],
    ['3.3', 'Substitute Eli for Dee in round 2: NOT_IN_LINEUP'],
    ['3.4', 'Re-lock with round 1 started keeps round 1 and replaces rounds 2 and 3 in place'],
    ['3.5', 'Withdraw Dee after round 1 started: rounds 2 and 3 incomplete, count for nobody'],
    ['3.6', 'Publish with Ana in a tournament match at 19:30: PERSON_OVERLAP'],
    ['3.race', 'Two staff sessions publish together: three fixtures'],
    ['4.1', 'Assign round 1 to C1: COURT_NOT_HELD naming the tournament'],
    ['4.2', 'Round 1 on C2: Ana and Ben win 21-15'],
    ['4.3', 'Round 2 two minutes later: REST_VIOLATION 2 of 5 minutes, then accepted'],
    ['4.4', 'Standings Ana 2 +7, Ben 2 +5, Cal 2 -1, Dee 0 -11'],
    ['4.5', 'Finalise retries: same key stored, new key refused as final'],
    ['4.6', 'Ana finalises from her phone: not authorised; 21-20 refused by score validation'],
  ]) rec.gap(step, expectation, PUBLISH_GAP);

  // ── Step 5: close (the correction parts need results on fixtures) ────────────
  rec.gap('5.1', 'Correction first, then close: snapshot 1 with the corrected table', PUBLISH_GAP);
  const close = (copy, s, expectedCounter, key, token = organizer) => v1('POST', `/tournaments/${copy.league.id}/league-sessions/${s.id}/close`, { token, body: { expectedCounter }, key });
  await rec.step('5.2', 'Close first: snapshot 1; reopen needs a reason; close again gives snapshot 2', async () => {
    const before = (await readSession(main, session)).session ?? locked;
    const closed = await close(main, session, before.counter);
    const reopenBlank = await v1('POST', `/tournaments/${main.league.id}/league-sessions/${session.id}/reopen`, { token: organizer, body: { reason: '  ' } });
    const reopened = await v1('POST', `/tournaments/${main.league.id}/league-sessions/${session.id}/reopen`, { token: organizer, body: { reason: 'Rehearsal B: correction after close' } });
    const again = await close(main, session, ((await readSession(main, session)).session ?? {}).counter);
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
  rec.gap('5.3b', 'Correction retries: same key stored; new key naming revision 1 gives 412 STALE_REVISION', PUBLISH_GAP);
  rec.gap('5.race', 'Correction and close together: never a snapshot that disagrees with official revisions', PUBLISH_GAP);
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
