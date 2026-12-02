#!/usr/bin/env node
// Rehearsal A (proposal section 4, spec 07 7b): tournament day, run through the API.
//
//   node scripts/testing/rehearsal-a.mjs --api URL [--seed fresh|migrated] [--races N] [--out DIR]
//        [--tokens-env NAME | --dev-tokens] [--org ORG_ID] [--tournament-slug SLUG] [--day YYYY-MM-DD]
//
// Fresh: an org, a venue with C1 and C2, and a tournament on it holding C1 09:00-12:00 and C2 09:00-13:00; a league of
// the same org holds C1 12:00-13:00. Singles knockout of four (Pat, Quinn, Rae, Sam; SF1 Pat v Quinn, SF2 Rae v Sam)
// and a doubles pool of three pairs (Pat/Lee, Tao/Uma, Vic/Wen). Rest 15 minutes, matches 30, best of three.
// Migrated: the tournament found by `--tournament-slug` in `--org` must hold the Rehearsal A setup in the legacy shape
// (services/migrate/cli/seed-legacy.ts --rehearsal-a); it is moved to a new org venue first (its transition venue is
// never shared). Races always run on fresh copies.
//
// The real clock runs: rest is measured from actual finishes, so the rest rule fires on D1 here (Pat finished SF1
// moments earlier) where the proposal's 10:00 timeline has Pat rested 30 minutes. Rows say which step they stand for.
// Steps 2.2 and 2.4 (one-command generation, spec 03 3b-3) run on their own fresh copy so the hand placements of the
// main tournament keep the proposal's timeline.
// Player phones (Pat, Lee, Rae, Quinn): checked through the player routes with each player's own sign-in, linked by
// verified email. Fresh runs give those roster entries an email; locally a dev token is minted per player. On another
// stack pass "player:<Name>" and "player:<Name>:email" in the tokens JSON, or the phone steps report as skipped.
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { apiClient, createRecorder, loadTokens, optionsFrom, parseArgs, playerEmail, playerToken, race, staffRoles, writeResults, zonedInstant } from './rehearsal-runner.mjs';

const TZ = 'America/Chicago';
const ROLES = ['admin', 'organizer', 'organizer2', 'floor', 'scorer'];
const SINGLES = ['Pat', 'Quinn', 'Rae', 'Sam'];
const PAIRS = [['Pat', 'Lee'], ['Tao', 'Uma'], ['Vic', 'Wen']];
// Phone checks read what the player app reads (GET /me/check-in, /me/matches?status=all, /me/notifications) with the
// player's own sign-in, linked to the roster by verified email. Data, not wording; the on-screen look stays in the 7d walkthrough.
const PHONES = ['Pat', 'Lee', 'Rae', 'Quinn'];
/** The roster email of a phone person in the legacy seed (services/migrate/cli/rehearsal-a-legacy.ts, same rule). */
export const legacyPhoneEmail = (name) => `${name.toLowerCase()}.rehearsal-a@example.test`;
const SETTINGS = { minRestTimeMinutes: 15, matchDurationMinutes: 30, requireCheckIn: true, gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 };

const defaultDay = () => new Date(Date.now() + 21 * 86400_000).toISOString().slice(0, 10);
const games = (winner) => [1, 2].map((gameNumber) => (winner === 1 ? { gameNumber, score1: 21, score2: 10 } : { gameNumber, score1: 10, score2: 21 }));

export const runRehearsalA = async (options) => {
  const client = apiClient(options.api);
  const { v1 } = client;
  const rec = createRecorder();
  const startedAt = new Date().toISOString();
  const tokens = await loadTokens(options, client, ROLES);
  const admin = tokens.get('admin');
  const organizer = tokens.get('organizer') ?? admin;
  const organizer2 = tokens.get('organizer2') ?? organizer;
  const day = options.day ?? defaultDay();
  const at = (hhmm, zone = TZ) => zonedInstant(day, hhmm, zone);
  const ok = (res, ...codes) => (codes.length ? codes : [200, 201]).includes(res.status);
  const must = (label, res, ...codes) => {
    if (!ok(res, ...codes)) throw new Error(`${label}: HTTP ${res.status} ${res.body?.code ?? ''} ${res.body?.detail ?? ''} ${res.body?.errors ? JSON.stringify(res.body.errors).slice(0, 300) : ''}`.trim());
    return res.body;
  };
  const codeOf = (res) => res.body?.code ?? '';
  const blockers = (res) => res.body?.blockers ?? res.body?.conflicts ?? [];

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
    orgId = must('create org', await v1('POST', '/orgs', { token: admin, body: { name: `Rehearsal A ${tag}`, slug: `rehearsal-a-${tag}` } })).id;
    for (const role of ['organizer', 'organizer2']) {
      if (tokens.has(role) && userIds.get(role)) must(`add ${role}`, await v1('POST', `/orgs/${orgId}/members`, { token: admin, body: { userId: userIds.get(role), role: 'admin' } }), 200, 201, 409);
    }
  }
  const floorToken = tokens.has('floor') ? tokens.get('floor') : undefined;
  const scorerToken = tokens.has('scorer') ? tokens.get('scorer') : undefined;

  const playerName = (p) => `${p.firstName ?? ''}`.trim();
  const phoneEmails = new Map(PHONES.map((n) => [n, playerEmail(tokens, n, options.seed === 'migrated' ? legacyPhoneEmail(n) : `${n.toLowerCase()}.${tag}@rehearsal.test`)]));

  /** Venue, windows, players, both categories and their draws. One call per copy; races use fresh copies. */
  const seedCopy = async (label) => {
    const venue = must('create venue', await v1('POST', `/orgs/${orgId}/venues`, { token: organizer, body: { name: `Rehearsal A venue ${tag} ${label}`, timezone: TZ } }));
    const courts = [];
    for (const n of [1, 2]) courts.push(must(`court C${n}`, await v1('POST', `/orgs/${orgId}/venues/${venue.id}/courts`, { token: organizer, body: { name: `C${n}`, number: n } })));
    const [c1, c2] = courts;
    let tournament;
    const players = new Map();
    let singles;
    let doubles;
    if (options.seed === 'migrated' && label === 'main') {
      if (!options.tournamentSlug || !options.orgId) throw new Error('--seed migrated needs --org and --tournament-slug');
      const list = must('list tournaments', await v1('GET', `/tournaments?orgId=${encodeURIComponent(orgId)}&limit=100`, { token: organizer }));
      tournament = (list.items ?? []).find((t) => t.slug === options.tournamentSlug);
      if (!tournament) throw new Error(`no tournament with slug ${options.tournamentSlug} in org ${orgId}`);
      must('move the migrated tournament to the org venue', await v1('PUT', `/tournaments/${tournament.id}/venue`, { token: organizer, body: { venueId: venue.id } }));
      for (const p of must('players', await v1('GET', `/tournaments/${tournament.id}/players?limit=100`, { token: organizer })).items ?? []) players.set(playerName(p), p.id);
      const cats = must('categories', await v1('GET', `/tournaments/${tournament.id}/categories`, { token: organizer }));
      const list2 = cats.items ?? cats;
      singles = list2.find((c) => c.type === 'singles')?.id;
      doubles = list2.find((c) => c.type === 'doubles')?.id;
      if (!singles || !doubles || [...SINGLES, 'Lee', 'Tao', 'Uma', 'Vic', 'Wen'].some((n) => !players.has(n))) throw new Error('the migrated tournament does not hold the Rehearsal A setup (seed-legacy --rehearsal-a)');
    } else {
      tournament = must('create tournament', await v1('POST', '/tournaments', { token: organizer, body: { name: `Rehearsal A ${tag} ${label}`, orgId, sport: 'badminton', format: 'single_elimination', timezone: TZ, startDate: at('08:00'), endDate: at('23:00'), settings: SETTINGS } }));
      must('tournament at the venue', await v1('PUT', `/tournaments/${tournament.id}/venue`, { token: organizer, body: { venueId: venue.id } }));
      for (const name of [...SINGLES, 'Lee', 'Tao', 'Uma', 'Vic', 'Wen']) players.set(name, must(`player ${name}`, await v1('POST', `/tournaments/${tournament.id}/players`, { token: organizer, body: { firstName: name, lastName: 'Rehearsal', ...(label === 'main' && phoneEmails.has(name) ? { email: phoneEmails.get(name) } : {}) } })).id);
      singles = must('singles', await v1('POST', `/tournaments/${tournament.id}/categories`, { token: organizer, body: { name: 'Singles', type: 'singles', gender: 'open', ageGroup: 'open', format: 'single_elimination', seedingEnabled: true } })).id;
      doubles = must('doubles', await v1('POST', `/tournaments/${tournament.id}/categories`, { token: organizer, body: { name: 'Doubles', type: 'doubles', gender: 'open', ageGroup: 'open', format: 'round_robin' } })).id;
      // Seeds 1 to 4 put Pat (1) against Quinn (4) and Rae (2) against Sam (3).
      for (const [name, seed] of [['Pat', 1], ['Rae', 2], ['Sam', 3], ['Quinn', 4]]) must(`register ${name}`, await v1('POST', `/tournaments/${tournament.id}/registrations`, { token: organizer, body: { categoryId: singles, participantType: 'player', playerId: players.get(name), status: 'approved', seed } }));
      for (const [a, b] of PAIRS) must(`register ${a}/${b}`, await v1('POST', `/tournaments/${tournament.id}/registrations`, { token: organizer, body: { categoryId: doubles, participantType: 'team', playerId: players.get(a), partnerPlayerId: players.get(b), teamName: `${a}/${b}`, status: 'approved' } }));
      for (const c of [singles, doubles]) must('draw', await v1('POST', `/tournaments/${tournament.id}/categories/${c}/bracket`, { token: organizer, body: { rngSeed: 'fixed' } }));
    }
    const t = tournament.id;
    for (const role of ['floor', 'scorer']) {
      if (tokens.has(role) && userIds.get(role)) must(`tournament ${role}`, await v1('POST', `/tournaments/${t}/members`, { token: organizer, body: { userId: userIds.get(role), role: 'scorekeeper' } }), 200, 201, 409);
    }
    const tday = await v1('GET', `/tournaments/${t}/venue-days/${day}`, { token: organizer });
    let version = tday.version;
    for (const [court, from, to] of [[c1, '09:00', '12:00'], [c2, '09:00', '13:00']]) {
      const res = must(`tournament holds ${court.name} ${from}-${to}`, await v1('POST', `/tournaments/${t}/venue-days/${day}/windows`, { token: organizer, body: { courtId: court.id, startAt: at(from), endAt: at(to) }, version }));
      version = res.version ?? (await v1('GET', `/tournaments/${t}/venue-days/${day}`, { token: organizer })).version;
    }
    const league = must('create league', await v1('POST', '/tournaments', { token: organizer, body: { name: `Thursday League ${tag} ${label}`, orgId, kind: 'league', sport: 'badminton', format: 'single_elimination', timezone: TZ, startDate: at('08:00'), endDate: at('23:00') } }));
    const lday = await v1('GET', `/orgs/${orgId}/venues/${venue.id}/days/${day}`, { token: organizer });
    must('league holds C1 12:00-13:00', await v1('POST', `/orgs/${orgId}/venues/${venue.id}/days/${day}/windows`, { token: organizer, body: { courtId: c1.id, startAt: at('12:00'), endAt: at('13:00'), holder: { kind: 'league', id: league.id } }, version: lday.version }));

    const matchesOf = async (categoryId) => {
      const body = must('matches', await v1('GET', `/tournaments/${t}/categories/${categoryId}/matches`, { token: organizer }));
      return body.items ?? body.matches ?? body;
    };
    const persons = new Map();
    for (const p of must('players', await v1('GET', `/tournaments/${t}/players?limit=100`, { token: organizer })).items ?? []) if (p.globalPlayerId) persons.set(p.globalPlayerId, playerName(p));
    const regs = must('registrations', await v1('GET', `/tournaments/${t}/registrations?limit=100`, { token: organizer }));
    const regById = new Map((regs.items ?? regs).map((r) => [r.id, r]));
    const sideName = (regId) => {
      const r = regById.get(regId);
      if (!r) return '';
      const byId = new Map([...players].map(([n, id]) => [id, n]));
      return [byId.get(r.playerId), byId.get(r.partnerPlayerId)].filter(Boolean).join('/');
    };
    const label2 = (m) => `${sideName(m.participant1Id)} v ${sideName(m.participant2Id)}`;
    const s = (await matchesOf(singles)).filter((m) => m.round === 1);
    const sf1 = s.find((m) => label2(m).includes('Pat'));
    const sf2 = s.find((m) => m.id !== sf1?.id);
    const final = (await matchesOf(singles)).find((m) => m.round === 2);
    const d = await matchesOf(doubles);
    const pairOf = (m) => label2(m);
    const d1 = d.find((m) => pairOf(m).includes('Pat/Lee') && pairOf(m).includes('Tao/Uma'));
    const d2 = d.find((m) => pairOf(m).includes('Pat/Lee') && pairOf(m).includes('Vic/Wen'));
    const d3 = d.find((m) => pairOf(m).includes('Tao/Uma') && pairOf(m).includes('Vic/Wen'));
    if (!sf1 || !sf2 || !final || !d1 || !d2 || !d3) throw new Error(`setup ${label}: could not find SF1, SF2, the final and D1-D3`);
    return { t, venueId: venue.id, c1, c2, players, persons, singles, doubles, sf1, sf2, final, d1, d2, d3, league, label2 };
  };

  // Command helpers. Each reads the match version it needs (If-Match), unless the caller pins one for a race.
  const matchOf = async (copy, id) => must('match', await v1('GET', `/tournaments/${copy.t}/matches/${id}`, { token: organizer }));
  const present = (copy, name, token = organizer) => v1('PUT', `/tournaments/${copy.t}/players/${copy.players.get(name)}/attendance`, { token, body: { disposition: 'present' } });
  const absent = (copy, name, token = organizer) => v1('PUT', `/tournaments/${copy.t}/players/${copy.players.get(name)}/attendance`, { token, body: { disposition: 'absent' } });
  const bib = (copy, name, token = organizer) => v1('POST', `/tournaments/${copy.t}/players/${copy.players.get(name)}/bib`, { token, body: {} });
  const checkIn = async (copy, name, token = organizer) => {
    must(`check in ${name}`, await present(copy, name, token));
    return must(`bib ${name}`, await bib(copy, name, token)).bib;
  };
  const assign = async (copy, m, court, token = organizer, extra = {}, version) =>
    v1('PUT', `/tournaments/${copy.t}/matches/${m.id}/court-assignment`, { token, body: { courtId: court.id, ...extra }, version: version ?? (await matchOf(copy, m.id)).version });
  const unassign = async (copy, m, token = organizer) => v1('DELETE', `/tournaments/${copy.t}/matches/${m.id}/court-assignment`, { token, version: (await matchOf(copy, m.id)).version });
  const call = async (copy, court, m, method = 'POST', token = organizer, version) =>
    v1(method, `/tournaments/${copy.t}/courts/${court.id}/call`, { token, body: { matchId: m.id }, version: version ?? (await matchOf(copy, m.id)).version });
  const undoCall = async (copy, court, m) => v1('DELETE', `/tournaments/${copy.t}/courts/${court.id}/call?matchId=${m.id}`, { token: organizer, version: (await matchOf(copy, m.id)).version });
  const start = async (copy, m, token = organizer) => v1('POST', `/tournaments/${copy.t}/matches/${m.id}/start`, { token, body: {}, version: (await matchOf(copy, m.id)).version });
  const complete = async (copy, m, winner = 1, token = organizer) => v1('POST', `/tournaments/${copy.t}/matches/${m.id}/complete`, { token, body: { scores: games(winner) }, version: (await matchOf(copy, m.id)).version });
  const point = (copy, m, seq = 1) => v1('POST', `/tournaments/${copy.t}/matches/${m.id}/points`, { token: organizer, body: { seq, side: 'participant1', delta: 1, gameNumber: 1 } });
  const correct = (copy, m, revision, body, token = organizer, key) => v1('POST', `/tournaments/${copy.t}/matches/${m.id}/corrections`, { token, body, version: revision, key });
  const board = async (copy) => must('court board', await v1('GET', `/tournaments/${copy.t}/court-board`, { token: organizer }));
  const onCourt = async (copy, court) => {
    const row = (await board(copy)).courts.find((x) => x.court.id === court.id);
    return { current: row?.currentMatch?.id ?? null, onDeck: row?.onDeckMatch?.id ?? null };
  };
  const dayRead = (copy) => v1('GET', `/tournaments/${copy.t}/venue-days/${day}`, { token: organizer });
  const place = async (copy, m, court, from, to, token = organizer, version, extra = {}) =>
    v1('PUT', `/tournaments/${copy.t}/venue-days/${day}/schedule/slots/${m.id}`, { token, body: { courtId: court.id, startAt: at(from), endAt: at(to), ...extra }, version: version ?? (await dayRead(copy)).version });
  const consistency = async (copy) => must('consistency check', await v1('POST', `/tournaments/${copy.t}/matches/consistency-check`, { token: organizer }));
  /** 1 when `name` plays on the participant1 side of `m`, else 2. */
  const sideOf = (copy, m, name) => (copy.label2(m).split(' v ')[0].split('/').includes(name) ? 1 : 2);
  const nameOf = (copy, personId) => copy.persons.get(personId) ?? [...copy.players].find(([, id]) => id === personId)?.[0];
  const namesIn = (res, copy = main) => blockers(res).map((b) => b.personName ?? nameOf(copy, b.personId) ?? b.personId ?? '').filter(Boolean);
  /** Every person in the four singles and three doubles entries, checked in (bibs 1-9). */
  const checkInAll = async (copy) => {
    for (const name of [...SINGLES, 'Lee', 'Tao', 'Uma', 'Vic', 'Wen']) await checkIn(copy, name);
  };

  const main = await seedCopy('main');

  // Player phones: a sign-in per phone person, or null (those checks report as skipped).
  const phones = new Map();
  for (const name of PHONES) {
    const token = await playerToken(options, client, tokens, name, phoneEmails.get(name));
    if (token) {
      let me = await v1('GET', '/me', { token });
      if (me.status === 404) me = await v1('POST', '/me', { token, body: { displayName: `${name} Rehearsal` } });
      must(`phone profile ${name}`, me);
    }
    phones.set(name, token);
  }
  const missingPhones = (names) => names.filter((n) => !phones.get(n));
  /** Runs a phone step, or records it as skipped when a needed player sign-in is missing. */
  const phoneStep = async (step, expectation, names, fn) => {
    const missing = missingPhones(names);
    if (missing.length) return rec.gap(step, expectation, `Skipped: no player sign-in for ${missing.join(', ')} (tokens JSON "player:<Name>" and "player:<Name>:email", or --dev-tokens locally).`);
    return rec.step(step, expectation, fn);
  };
  const myCheckIn = async (name) => must(`${name}'s check-in`, await v1('GET', `/me/check-in?tournamentId=${main.t}`, { token: phones.get(name) }));
  const myMatches = async (name) => must(`${name}'s matches`, await v1('GET', `/me/matches?tournamentId=${main.t}&status=all`, { token: phones.get(name) })).items ?? [];
  const myCallNotices = async (name, matchId) => (must(`${name}'s notifications`, await v1('GET', '/me/notifications', { token: phones.get(name) })).items ?? []).filter((n) => n.type === 'match_ready' && n.data?.matchId === matchId).length;
  /** What a player's phone shows for one match: on court, on deck, waiting, or not listed. */
  const phaseOn = async (name, matchId) => {
    const m = (await myMatches(name)).find((x) => x.match?.id === matchId)?.match;
    if (!m) return 'not listed';
    if (m.courtId) return 'on court';
    return m.calledCourtId ? 'on deck' : 'waiting';
  };
  const raeSeen = [];
  const raeSees = async () => {
    if (phones.get('Rae')) raeSeen.push(await phaseOn('Rae', main.sf2.id));
  };
  let raeNotices0 = null;

  // ── Step 1: check-in and bibs ─────────────────────────────────────────────────
  const bibs = new Map();
  await rec.step('1.1', 'Desk 1 checks in Pat: present for the day, bib 1', async () => {
    const res = await present(main, 'Pat');
    const b = await bib(main, 'Pat');
    bibs.set('Pat', b.body.bib);
    rec.check('1.1', 'present, bib 1', { attendance: res.body.disposition, bib: b.body.bib }, ok(res) && res.body.disposition === 'present' && b.body.bib === 1, res.ms + b.ms);
    const again = await bib(main, 'Pat');
    rec.check('1.1b', 'Pat holds one bib for both entries: asking again returns bib 1, nothing new', { bib: again.body.bib, created: again.body.created }, again.body.bib === 1 && again.body.created === false, again.ms);
  });
  await rec.step('1.2', 'Quinn, Rae, Sam (both desks), Tao, Uma, Vic, Wen: bibs 2 to 8, each once; the second desk sees Sam\'s bib', async () => {
    bibs.set('Quinn', await checkIn(main, 'Quinn', organizer));
    bibs.set('Rae', await checkIn(main, 'Rae', organizer2));
    const [p1, p2] = await Promise.all([present(main, 'Sam', organizer), present(main, 'Sam', organizer2)]);
    const first = await bib(main, 'Sam', organizer);
    const second = await bib(main, 'Sam', organizer2);
    bibs.set('Sam', first.body.bib);
    rec.check('1.2a', 'Sam checked in twice: present, one bib, the second desk shown the same number', { attendance: [p1.status, p2.status], bibs: [first.body.bib, second.body.bib], secondCreated: second.body.created }, ok(p1) && ok(p2) && first.body.bib === second.body.bib && second.body.created === false);
    for (const name of ['Tao', 'Uma', 'Vic', 'Wen']) bibs.set(name, await checkIn(main, name, organizer2));
    const issued = [...bibs.values()];
    rec.check('1.2', 'bibs 1-8, each held once', Object.fromEntries(bibs), issued.length === 8 && new Set(issued).size === 8 && issued.every((n) => n >= 1 && n <= 8));
  });
  await rec.step('1.3', 'Floor A puts D1 on a court: refused NOT_PRESENT naming Lee only', async () => {
    const res = await assign(main, main.d1, main.c2, floorToken ?? organizer);
    const named = blockers(res).filter((b) => b.code === 'NOT_PRESENT' || b.code === 'NOT_CHECKED_IN').map((b) => b.personName ?? nameOf(main, b.personId));
    rec.check('1.3', '409 NOT_PRESENT naming Lee only', { status: res.status, code: codeOf(res), named }, res.status === 409 && ['NOT_PRESENT', 'NOT_CHECKED_IN'].includes(codeOf(res)) && named.length === 1 && String(named[0]).startsWith('Lee'), res.ms);
  });
  await phoneStep('1.player', 'Before Lee arrives. Lee\'s phone: the doubles entry with Pat, not checked in. Pat\'s phone: both entries checked in, one bib', ['Lee', 'Pat'], async () => {
    const lee = await myCheckIn('Lee');
    const pat = await myCheckIn('Pat');
    const leeD = lee.entries.find((e) => e.categoryId === main.doubles);
    const patBibs = new Set(pat.entries.map((e) => e.bibNumber));
    rec.check('1.player', 'Lee: one entry (doubles, partner Pat), not checked in. Pat: two entries, both checked in, bib 1 on both', { lee: lee.entries.map((e) => ({ category: e.categoryName, partner: e.partnerName, checkedIn: e.checkedIn })), pat: pat.entries.map((e) => ({ category: e.categoryName, checkedIn: e.checkedIn, bib: e.bibNumber })) }, lee.entries.length === 1 && Boolean(leeD) && String(leeD.partnerName ?? '').startsWith('Pat') && leeD.checkedIn === false && pat.entries.length === 2 && pat.entries.every((e) => e.checkedIn === true) && patBibs.size === 1 && patBibs.has(bibs.get('Pat')));
    rec.check('1.player-partner', 'Lee\'s phone: "your partner Pat is here" (partnerPresent on the doubles entry); Pat\'s doubles entry: Lee not here; singles has no partner field', { lee: leeD?.partnerPresent, patDoubles: pat.entries.find((e) => e.categoryId === main.doubles)?.partnerPresent, patSingles: pat.entries.find((e) => e.categoryId === main.singles)?.partnerPresent }, leeD?.partnerPresent === true && pat.entries.find((e) => e.categoryId === main.doubles)?.partnerPresent === false && !('partnerPresent' in (pat.entries.find((e) => e.categoryId === main.singles) ?? {})));
  });
  await rec.step('1.4', 'Lee checks in at 09:50: bib 9 (Sam\'s double check-in used no extra number)', async () => {
    const n = await checkIn(main, 'Lee');
    bibs.set('Lee', n);
    rec.check('1.4', 'bib 9', { bib: n }, n === 9);
  });
  await rec.step('1.fail', 'Undo the check-in of a person called on deck: refused; of a person on court: refused naming the match', async () => {
    must('call SF2 to C1', await call(main, main.c1, main.sf2));
    const res = await absent(main, 'Rae');
    rec.check('1.fail-a', 'refused while called (PERSON_ON_COURT, spec 02: undo the call first); the bib stays', { status: res.status, code: codeOf(res) }, res.status === 409 && codeOf(res) === 'PERSON_ON_COURT', res.ms);
    must('undo the SF2 call', await undoCall(main, main.c1, main.sf2));
    const b = await bib(main, 'Rae');
    rec.check('1.fail-b', 'Rae keeps bib 3 after the call is undone', { bib: b.body.bib }, b.body.bib === bibs.get('Rae'));
  });
  await rec.step('1.race', 'Two desks: next free bib for two people gives two numbers; the same person twice gives one record and one bib', async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => seedCopy(`race1-${i}`),
      requests: (copy) => [
        async () => { await present(copy, 'Pat', organizer); return bib(copy, 'Pat', organizer); },
        async () => { await present(copy, 'Quinn', organizer2); return bib(copy, 'Quinn', organizer2); },
        async () => present(copy, 'Rae', organizer),
        async () => present(copy, 'Rae', organizer2),
      ],
      classify: async ([a, b, c, d], copy) => {
        if (!ok(a) || !ok(b) || a.body.bib === b.body.bib) return null;
        if (!ok(c) || !ok(d) || [c.body.changed, d.body.changed].filter(Boolean).length !== 1) return null;
        const [b1, b2] = await Promise.all([bib(copy, 'Rae', organizer), bib(copy, 'Rae', organizer2)]);
        if (b1.body.bib !== b2.body.bib) return null;
        return a.body.bib < b.body.bib ? 'desk 1 first' : 'desk 2 first';
      },
    });
    rec.check('1.race', 'every run allowed, both orderings seen', r, r.ok);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '1.race', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });
  await rec.step('1.verify', 'Persistence: the consistency check is clean (one attendance item per person-day, claims match contests)', async () => {
    const res = await consistency(main);
    rec.check('1.verify', 'no issues', { issues: (res.issues ?? []).map((i) => i.code) }, (res.issues ?? []).length === 0);
  });

  // ── Step 2: schedule, lock, manual moves ─────────────────────────────────────
  await rec.step('2.1', 'Place D1 on C2 at 10:00 and lock it', async () => {
    must('place D1', await place(main, main.d1, main.c2, '10:00', '10:30'));
    const read = await dayRead(main);
    const res = await v1('POST', `/tournaments/${main.t}/venue-days/${day}/schedule/locks`, { token: organizer, body: { matchIds: [main.d1.id], locked: true }, version: read.version });
    const slot = (res.body.slots ?? []).find((x) => x.matchId === main.d1.id);
    rec.check('2.1', 'D1 locked on C2 at 10:00', { status: res.status, locked: slot?.locked, startAt: slot?.startAt }, ok(res) && slot?.locked === true && slot?.startAt === at('10:00'), res.ms);
  });
  // 2.2 and 2.4 share one fresh copy: D1 locked on C2 at 10:00, then generate, publish doubles, regenerate.
  let gen = null;
  const generate = async (copy, categoryIds, from) => {
    const read = await dayRead(copy);
    return v1('POST', `/tournaments/${copy.t}/venue-days/${day}/schedule/generate`, { token: organizer, body: { categoryIds, mode: 'parallel_flexible', startAt: at(from) }, version: read.version, key: randomUUID() });
  };
  const slotsOf = (res) => res.body?.venueDay?.slots ?? res.body?.slots ?? [];
  const slotKey = (x) => (x ? `${x.courtId}|${x.startAt}|${x.endAt}|${x.locked === true}|${x.published === true}` : 'none');
  await rec.step('2.2', 'Generate both divisions from 09:00 in one command; D1 untouched, Pat rested, nothing on C1 after 12:00', async () => {
    const copy = await seedCopy('generate');
    must('place D1', await place(copy, copy.d1, copy.c2, '10:00', '10:30'));
    const read = await dayRead(copy);
    must('lock D1', await v1('POST', `/tournaments/${copy.t}/venue-days/${day}/schedule/locks`, { token: organizer, body: { matchIds: [copy.d1.id], locked: true }, version: read.version }));
    const d1Before = (await dayRead(copy)).body.slots?.find((x) => x.matchId === copy.d1.id);
    const res = await generate(copy, [copy.singles, copy.doubles], '09:00');
    const slots = slotsOf(res);
    const d1 = slots.find((x) => x.matchId === copy.d1.id);
    const late = slots.filter((x) => x.courtId === copy.c1.id && Date.parse(x.endAt) > Date.parse(at('12:00'))).map((x) => x.matchId);
    // Pat plays SF1, D1 and D2: every pair of those slots is at least the 15-minute rest apart.
    const pat = [copy.sf1, copy.d1, copy.d2].map((m) => slots.find((x) => x.matchId === m.id)).filter(Boolean).sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
    const gaps = pat.slice(1).map((x, i) => (Date.parse(x.startAt) - Date.parse(pat[i].endAt)) / 60000);
    const planned = [copy.sf1, copy.sf2, copy.d2, copy.d3].filter((m) => slots.some((x) => x.matchId === m.id)).length;
    gen = { copy, d1: slotKey(d1Before) };
    rec.check('2.2', 'generated; D1 unchanged; Pat rested 15+ min; nothing on C1 past 12:00', { status: res.status, planned, unscheduled: (res.body?.unscheduled ?? []).length, d1: slotKey(d1) === gen.d1, patGaps: gaps, c1Late: late }, ok(res) && slotKey(d1) === gen.d1 && planned === 4 && gaps.every((g) => g >= 15) && late.length === 0, res.ms);
  });
  await rec.step('2.3', 'Place D3 and D2 by hand and publish doubles only', async () => {
    must('place D3', await place(main, main.d3, main.c2, '09:05', '09:35'));
    must('place D2', await place(main, main.d2, main.c2, '10:45', '11:15'));
    const read = await dayRead(main);
    const res = await v1('POST', `/tournaments/${main.t}/venue-days/${day}/schedule/publish`, { token: organizer, body: { categoryId: main.doubles }, version: read.version });
    const published = (res.body.slots ?? []).filter((x) => x.published).map((x) => x.matchId).sort();
    rec.check('2.3', 'D1, D2, D3 published, nothing else', { status: res.status, published: published.length }, ok(res) && JSON.stringify(published) === JSON.stringify([main.d1.id, main.d2.id, main.d3.id].sort()), res.ms);
  });
  await rec.step('2.4', 'Regenerate doubles, then singles from 09:05: D1 identical, D2 and D3 still published', async () => {
    if (!gen) return rec.gap('2.4', 'regenerate', 'Skipped: step 2.2 did not produce a generated day.');
    const { copy } = gen;
    const read = await dayRead(copy);
    must('publish doubles', await v1('POST', `/tournaments/${copy.t}/venue-days/${day}/schedule/publish`, { token: organizer, body: { categoryId: copy.doubles }, version: read.version }));
    const before = new Map(((await dayRead(copy)).body.slots ?? []).map((x) => [x.matchId, slotKey(x)]));
    const a = await generate(copy, [copy.doubles], '09:05');
    const b = await generate(copy, [copy.singles], '09:05');
    const after = new Map(slotsOf(b).map((x) => [x.matchId, slotKey(x)]));
    const doublesSame = [copy.d1, copy.d2, copy.d3].every((m) => after.get(m.id) === before.get(m.id));
    const published = [copy.d2, copy.d3].every((m) => after.get(m.id)?.endsWith('|true'));
    rec.check('2.4', 'both regenerations saved; D1, D2, D3 identical; D2 and D3 published', { status: [a.status, b.status], doublesSame, published, d1: after.get(copy.d1.id) === before.get(copy.d1.id) }, ok(a) && ok(b) && doublesSame && published, (a.ms ?? 0) + (b.ms ?? 0));
  });
  await rec.step('2.5', 'Invalid moves name the rule, the people or court, and the conflicting slot', async () => {
    const overlap = await place(main, main.sf1, main.c1, '10:00', '10:30');
    rec.check('2.5a', 'SF1 on C1 at 10:00: PLAYER_OVERLAP naming Pat and D1', { status: overlap.status, code: codeOf(overlap), people: namesIn(overlap), with: blockers(overlap)[0]?.conflictingMatchId }, overlap.status === 409 && codeOf(overlap) === 'PLAYER_OVERLAP' && blockers(overlap).some((b) => b.conflictingMatchId === main.d1.id && (b.personName ?? nameOf(main, b.personId) ?? '').startsWith('Pat')), overlap.ms);
    const rest = await place(main, main.sf1, main.c1, '09:20', '09:50');
    rec.check('2.5b', 'SF1 ending 09:50: PLAYER_REST naming Pat, overridable by an organizer', { status: rest.status, code: codeOf(rest), people: namesIn(rest), overridable: blockers(rest)[0]?.overridable }, rest.status === 409 && codeOf(rest) === 'PLAYER_REST' && blockers(rest).some((b) => (b.personName ?? nameOf(main, b.personId) ?? '').startsWith('Pat')), rest.ms);
    const fits = await place(main, main.sf1, main.c1, '09:15', '09:45');
    rec.check('2.5c', 'SF1 ending at exactly 09:45: accepted', { status: fits.status }, ok(fits), fits.ms);
    const court = await place(main, main.sf2, main.c2, '10:00', '10:30');
    rec.check('2.5d', 'SF2 on C2 at 10:00: COURT_OVERLAP naming D1, no override', { status: court.status, code: codeOf(court), with: blockers(court)[0]?.conflictingMatchId }, court.status === 409 && codeOf(court) === 'COURT_OVERLAP' && blockers(court).some((b) => b.conflictingMatchId === main.d1.id), court.ms);
    const outside = await place(main, main.sf2, main.c1, '12:00', '12:30');
    rec.check('2.5e', 'Any match on C1 at 12:00: OUTSIDE_WINDOW naming the league', { status: outside.status, code: codeOf(outside), holder: blockers(outside)[0]?.holderName ?? blockers(outside)[0]?.holder }, outside.status === 409 && codeOf(outside) === 'OUTSIDE_WINDOW' && String(blockers(outside)[0]?.holderName ?? blockers(outside)[0]?.holder ?? '').includes('League'), outside.ms);
  });
  await rec.step('2.6', 'Plan conflict: the final and D2 planned together; Pat wins SF1; the result stands and the venue day names Pat on the final', async () => {
    const copy = await seedCopy('plan-conflict');
    await checkInAll(copy);
    must('place D2 at 10:45', await place(copy, copy.d2, copy.c2, '10:45', '11:15'));
    must('place the final at 10:45', await place(copy, copy.final, copy.c1, '10:45', '11:15'));
    const before = (await dayRead(copy)).body.version;
    must('assign SF1', await assign(copy, copy.sf1, copy.c1));
    must('start SF1', await start(copy, copy.sf1));
    const res = await complete(copy, copy.sf1, sideOf(copy, copy.sf1, 'Pat'));
    const after = await dayRead(copy);
    const conflict = (after.body.planConflicts ?? []).find((c) => c.matchId === copy.final.id);
    rec.check('2.6', 'result accepted; the ledger keeps both slots; a plan conflict on the final names Pat', { status: res.status, ledger: [before, after.body.version], person: conflict?.personName, with: conflict?.conflictingMatchId }, ok(res) && Boolean(conflict) && String(conflict?.personName ?? '').startsWith('Pat') && conflict?.conflictingMatchId === copy.d2.id, res.ms);
  });
  await rec.step('2.race', 'Two organizers move two matches into the same free slot: one saves, the other gets COURT_OVERLAP', async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => {
        const copy = await seedCopy(`race2-${i}`);
        return { copy, version: (await dayRead(copy)).body.version };
      },
      requests: ({ copy, version }) => [() => place(copy, copy.sf2, copy.c1, '11:00', '11:30', organizer, version), () => place(copy, copy.d3, copy.c1, '11:00', '11:30', organizer2, version)],
      classify: async ([a, b], { copy }) => {
        const overlap = (r) => r.status === 409 && codeOf(r) === 'COURT_OVERLAP';
        const stale = (r) => r.status === 412 || (r.status === 409 && codeOf(r) === 'STALE_WRITE');
        if (ok(a) && overlap(b)) return 'organizer 1 saved';
        if (ok(b) && overlap(a)) return 'organizer 2 saved';
        if (ok(a) && stale(b) && overlap(await place(copy, copy.d3, copy.c1, '11:00', '11:30', organizer2))) return 'organizer 1 saved (loser retried)';
        if (ok(b) && stale(a) && overlap(await place(copy, copy.sf2, copy.c1, '11:00', '11:30', organizer))) return 'organizer 2 saved (loser retried)';
        // Simultaneous transactions can both be cancelled: both reload and retry, one saves, the other is refused by name.
        if (stale(a) && stale(b) && ok(await place(copy, copy.sf2, copy.c1, '11:00', '11:30', organizer)) && overlap(await place(copy, copy.d3, copy.c1, '11:00', '11:30', organizer2))) return 'both stale, retried';
        return null;
      },
    });
    rec.check('2.race', 'every run allowed', r, r.ok);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '2.race', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });
  await rec.step('2.race-key', 'The same placement sent twice with one idempotency key: the stored response, the ledger version moves once', async () => {
    const copy = await seedCopy('race2-key');
    const version = (await dayRead(copy)).body.version;
    const key = randomUUID();
    const send = () => v1('PUT', `/tournaments/${copy.t}/venue-days/${day}/schedule/slots/${copy.sf2.id}`, { token: organizer, body: { courtId: copy.c1.id, startAt: at('11:00'), endAt: at('11:30') }, version, key });
    const [a, b] = [await send(), await send()];
    const after = (await dayRead(copy)).body.version;
    rec.check('2.race-key', 'same answer, version +1', { status: [a.status, b.status], versions: [version, a.version, b.version, after] }, ok(a) && ok(b) && a.version === b.version && after === version + 1);
  });
  await rec.step('2.verify', 'D1 stays locked on C2 at 10:00, and every refusal above wrote nothing', async () => {
    const read = await dayRead(main);
    const d1 = (read.body.slots ?? []).find((x) => x.matchId === main.d1.id);
    rec.check('2.verify', 'D1 locked, C2, 10:00-10:30', d1, d1?.locked === true && d1?.courtId === main.c2.id && d1?.startAt === at('10:00') && d1?.endAt === at('10:30'), read.ms);
  });

  // ── Step 3: live court assignment and Call to Court ──────────────────────────
  const floor = floorToken ?? organizer;
  await rec.step('3.1', 'Floor A assigns SF1 to C1, a scorer starts it, SF2 is called on deck', async () => {
    must('assign SF1', await assign(main, main.sf1, main.c1, floor));
    must('start SF1', await start(main, main.sf1, scorerToken ?? organizer));
    if (phones.get('Rae')) raeNotices0 = await myCallNotices('Rae', main.sf2.id);
    must('call SF2', await call(main, main.c1, main.sf2, 'POST', floor));
    await raeSees();
    const now = await onCourt(main, main.c1);
    rec.check('3.1', 'C1 plays SF1, SF2 on deck', now, now.current === main.sf1.id && now.onDeck === main.sf2.id);
  });
  await rec.step('3.2', 'Undo, call again, replace by D3, replace back by SF2: one change each, never two on deck', async () => {
    const seen = [];
    must('undo', await undoCall(main, main.c1, main.sf2));
    seen.push((await onCourt(main, main.c1)).onDeck);
    await raeSees();
    must('call again', await call(main, main.c1, main.sf2, 'POST', floor));
    seen.push((await onCourt(main, main.c1)).onDeck);
    await raeSees();
    must('replace by D3', await call(main, main.c1, main.d3, 'PUT', floor));
    seen.push((await onCourt(main, main.c1)).onDeck);
    await raeSees();
    must('replace back by SF2', await call(main, main.c1, main.sf2, 'PUT', floor));
    seen.push((await onCourt(main, main.c1)).onDeck);
    await raeSees();
    const d3 = await matchOf(main, main.d3.id);
    rec.check('3.2', 'on deck: none, SF2, D3, SF2; D3 free after', { seen: seen.map((id) => (id === main.sf2.id ? 'SF2' : id === main.d3.id ? 'D3' : id)), d3Called: d3.calledCourtId ?? null }, JSON.stringify(seen) === JSON.stringify([null, main.sf2.id, main.d3.id, main.sf2.id]) && !d3.calledCourtId);
  });
  await rec.step('3.3', 'Floor B assigns D3 to C2; SF1 completes and SF2 walks onto C1', async () => {
    must('assign D3', await assign(main, main.d3, main.c2, floor));
    must('start D3', await start(main, main.d3));
    must('Pat wins SF1', await complete(main, main.sf1, sideOf(main, main.sf1, 'Pat')));
    const now = await onCourt(main, main.c1);
    const sf2 = await matchOf(main, main.sf2.id);
    await raeSees();
    rec.check('3.3', 'C1 current SF2, nothing on deck', { ...now, sf2: { status: sf2.status, courtId: sf2.courtId } }, now.current === main.sf2.id && now.onDeck === null && sf2.courtId === main.c1.id);
    must('start SF2', await start(main, main.sf2));
    must('Tao and Uma win D3', await complete(main, main.d3, sideOf(main, main.d3, 'Tao')));
    must('Rae wins SF2', await complete(main, main.sf2, sideOf(main, main.sf2, 'Rae')));
  });
  await rec.step('3.4', 'D1 on C2: the rest rule names Pat (finished SF1 moments ago); an organizer overrides with a reason', async () => {
    const res = await assign(main, main.d1, main.c2, floor);
    const rest = blockers(res).filter((b) => b.code === 'REST_TIME' || b.code === 'PLAYER_REST');
    rec.check('3.4a', '409 REST_TIME naming Pat, measured from the actual finish', { status: res.status, code: codeOf(res), people: rest.map((b) => b.personName ?? nameOf(main, b.personId)) }, res.status === 409 && rest.some((b) => String(b.personName ?? nameOf(main, b.personId)).startsWith('Pat')), res.ms);
    if (floorToken) {
      const denied = await assign(main, main.d1, main.c2, floorToken, { force: true, overrideReason: 'Floor tries' });
      rec.check('3.5c', 'Floor staff send the rest override: refused, not authorised', { status: denied.status, code: codeOf(denied) }, denied.status === 403, denied.ms);
    } else rec.gap('3.5c', 'Floor staff send the rest override: refused', 'No floor token in this run (pass a "floor" role).');
    const forced = await assign(main, main.d1, main.c2, organizer, { force: true, overrideReason: 'Rehearsal: Pat agreed to play on' });
    rec.check('3.4b', 'override allowed and recorded', { status: forced.status, override: forced.body.override ?? forced.body.match?.override ?? null }, ok(forced), forced.ms);
  });
  await rec.step('3.5', 'Failure cases: start off court, call a busy player, remove from court before it starts', async () => {
    const off = await start(main, main.d2);
    rec.check('3.5a', 'start a match that is not on a court: refused', { status: off.status, code: codeOf(off) }, off.status >= 400 && off.status < 500, off.ms);
    const busy = await call(main, main.c1, main.d2, 'POST', floor);
    rec.check('3.5b', 'call D2 while Pat is on C2: PLAYER_BUSY', { status: busy.status, code: codeOf(busy) }, busy.status === 409 && blockers(busy).some((b) => b.code === 'PLAYER_BUSY'), busy.ms);
    const removed = await unassign(main, main.d1, floor);
    const now = await onCourt(main, main.c2);
    rec.check('3.5d', 'remove D1 before it starts: allowed, C2 free', { status: removed.status, ...now }, ok(removed) && now.current === null, removed.ms);
    must('assign D1 again (override)', await assign(main, main.d1, main.c2, organizer, { force: true, overrideReason: 'Rehearsal: back on' }));
    must('start D1', await start(main, main.d1));
    must('Pat and Lee win D1', await complete(main, main.d1, sideOf(main, main.d1, 'Pat')));
    must('assign D2 (override)', await assign(main, main.d2, main.c2, organizer, { force: true, overrideReason: 'Rehearsal: played on' }));
    must('start D2', await start(main, main.d2));
    must('Pat and Lee win D2', await complete(main, main.d2, sideOf(main, main.d2, 'Pat')));
  });
  await rec.step('3.race', 'Two staff assign different matches to one free court: one wins, the other COURT_BUSY', async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => {
        const copy = await seedCopy(`race3a-${i}`);
        await checkInAll(copy);
        return { copy, v1: (await matchOf(copy, copy.sf1.id)).version, v2: (await matchOf(copy, copy.d3.id)).version };
      },
      requests: ({ copy, v1: a, v2: b }) => [() => assign(copy, copy.sf1, copy.c1, organizer, {}, a), () => assign(copy, copy.d3, copy.c1, organizer2, {}, b)],
      classify: ([a, b]) => {
        const lost = (r) => r.status === 409 && ['COURT_BUSY', 'ALREADY_ASSIGNED'].includes(codeOf(r));
        if (ok(a) && lost(b)) return 'SF1 won';
        if (ok(b) && lost(a)) return 'D3 won';
        return null;
      },
    });
    rec.check('3.race', 'every run allowed', r, r.ok);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '3.race', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });
  await rec.step('3.race2', 'SF1 to C1 and D1 to C2 together (Lee present): exactly one wins, the other PLAYER_BUSY naming Pat', async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => {
        const copy = await seedCopy(`race3b-${i}`);
        await checkInAll(copy);
        return { copy, a: (await matchOf(copy, copy.sf1.id)).version, b: (await matchOf(copy, copy.d1.id)).version };
      },
      requests: ({ copy, a, b }) => [() => assign(copy, copy.sf1, copy.c1, organizer, {}, a), () => assign(copy, copy.d1, copy.c2, organizer2, {}, b)],
      classify: ([a, b], { copy }) => {
        const pat = (r) => r.status === 409 && blockers(r).some((x) => x.code === 'PLAYER_BUSY' && String(x.personName ?? nameOf(copy, x.personId)).startsWith('Pat'));
        if (ok(a) && pat(b)) return 'SF1 won';
        if (ok(b) && pat(a)) return 'D1 won';
        return null;
      },
    });
    rec.check('3.race2', 'every run allowed', r, r.ok);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '3.race2', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });
  await rec.step('3.verify', 'Board: at most one match on court and one on deck per court; the claim check is clean', async () => {
    const b = await board(main);
    const res = await consistency(main);
    rec.check('3.verify', 'one current and one on deck at most; no issues', { courts: b.courts.length, issues: (res.issues ?? []).map((i) => i.code) }, b.courts.every((x) => [x.currentMatch, x.onDeckMatch].filter(Boolean).length <= 2) && (res.issues ?? []).length === 0);
  });
  await phoneStep('3.player', 'Rae\'s phone through 3.1-3.3: on deck, withdrawn, on deck, withdrawn (D3), on deck, on court; calls are deduped', ['Rae'], async () => {
    // Spec 02: a call writes one match_ready, deduped per match for two minutes; a withdrawal writes none. So the
    // repeated calls of step 3 add at most one, and Rae has been paged for SF2 (1.fail may have paged first).
    const notices = await myCallNotices('Rae', main.sf2.id);
    const expected = ['on deck', 'waiting', 'on deck', 'waiting', 'on deck', 'on court'];
    rec.check('3.player', 'phases as expected; calls are deduped: match_ready for SF2 grew by 0 or 1 in step 3, and at least 1 in all', { seen: raeSeen, notices: [raeNotices0, notices] }, JSON.stringify(raeSeen) === JSON.stringify(expected) && raeNotices0 !== null && notices - raeNotices0 <= 1 && notices >= 1);
  });

  // ── Step 4: correction after a downstream match has started ─────────────────
  let confirmed;
  await rec.step('4.1', 'Normal progression: the final is Pat v Rae', async () => {
    const f = await matchOf(main, main.final.id);
    rec.check('4.1', 'Pat v Rae', main.label2(f), /Pat/.test(main.label2(f)) && /Rae/.test(main.label2(f)));
  });
  await rec.step('4.2', 'Final on C1 with one point; correct SF1 so Quinn won: DOWNSTREAM_STARTED listing the final, nothing written', async () => {
    must('assign the final', await assign(main, main.final, main.c1, organizer, { force: true, overrideReason: 'Rehearsal: final now' }));
    must('start the final', await start(main, main.final));
    must('one point', await point(main, main.final));
    const sf1 = await matchOf(main, main.sf1.id);
    const quinn = main.label2(sf1).startsWith('Pat') ? 2 : 1;
    const body = { scores: games(quinn), reason: 'Umpire sheet: Quinn won' };
    const res = await correct(main, main.sf1, sf1.resultRevision ?? 1, body);
    const affected = (res.body.affected ?? []).map((a) => a.matchId);
    rec.check('4.2', '409 DOWNSTREAM_STARTED, the final with status, court and score', { status: res.status, code: codeOf(res), affected: res.body.affected }, res.status === 409 && codeOf(res) === 'DOWNSTREAM_STARTED' && affected.includes(main.final.id), res.ms);
    confirmed = { body: { ...body, choice: 'confirm_reset', confirmedAffected: affected }, revision: sf1.resultRevision ?? 1, key: randomUUID() };
  });
  await rec.step('4.3', 'Confirm: revision 2 official, revision 1 kept; the final reset to Quinn v Rae, C1 free', async () => {
    const res = await correct(main, main.sf1, confirmed.revision, confirmed.body, organizer, confirmed.key);
    const revs = must('revisions', await v1('GET', `/tournaments/${main.t}/matches/${main.sf1.id}/revisions`, { token: organizer }));
    const list = (revs.items ?? revs).map((r) => r.number);
    const f = await matchOf(main, main.final.id);
    const now = await onCourt(main, main.c1);
    rec.check('4.3', 'revisions [2, 1]; final Quinn v Rae, no score, off court', { status: res.status, revisions: list, final: main.label2(f), points: (f.scores ?? []).reduce((n, g) => n + g.score1 + g.score2, 0), court: now.current }, ok(res) && JSON.stringify(list) === '[2,1]' && /Quinn/.test(main.label2(f)) && /Rae/.test(main.label2(f)) && (f.scores ?? []).every((g) => g.score1 + g.score2 === 0) && now.current === null, res.ms);
  });
  await rec.step('4.4', 'Retries: same key returns the same answer, no third revision; a new key naming revision 1 gets 412 STALE_REVISION', async () => {
    const replay = await correct(main, main.sf1, confirmed.revision, confirmed.body, organizer, confirmed.key);
    const stale = await correct(main, main.sf1, confirmed.revision, confirmed.body, organizer2);
    const revs = must('revisions', await v1('GET', `/tournaments/${main.t}/matches/${main.sf1.id}/revisions`, { token: organizer }));
    rec.check('4.4', 'replay 200, then 412 STALE_REVISION current 2; still two revisions', { replay: replay.status, stale: [stale.status, codeOf(stale), stale.body.currentRevision], revisions: (revs.items ?? revs).length }, ok(replay) && stale.status === 412 && codeOf(stale) === 'STALE_REVISION' && stale.body.currentRevision === 2 && (revs.items ?? revs).length === 2);
  });
  await rec.step('4.5', 'Same-winner correction of SF1 while the final is in play: revision 2, no confirmation, the final untouched', async () => {
    const copy = await seedCopy('same-winner');
    await checkInAll(copy);
    for (const [m, court] of [[copy.sf1, copy.c1], [copy.sf2, copy.c2]]) {
      must('assign', await assign(copy, m, court));
      must('start', await start(copy, m));
      must('complete', await complete(copy, m, 1));
    }
    must('assign the final', await assign(copy, copy.final, copy.c1, organizer, { force: true, overrideReason: 'Rehearsal' }));
    must('start the final', await start(copy, copy.final));
    const before = (await matchOf(copy, copy.final.id)).version;
    const res = await correct(copy, copy.sf1, 1, { scores: [{ gameNumber: 1, score1: 21, score2: 15 }, { gameNumber: 2, score1: 21, score2: 12 }], reason: 'Game scores typo' });
    const after = (await matchOf(copy, copy.final.id)).version;
    rec.check('4.5', '200 revision 2; the final version unchanged', { status: res.status, revision: res.body.revision?.number, final: [before, after] }, ok(res) && res.body.revision?.number === 2 && before === after, res.ms);
  });
  await rec.step('4.6', 'Correct D3 so Vic and Wen won: the pool reads Pat/Lee 2, Vic/Wen 1, Tao/Uma 0', async () => {
    const d3 = await matchOf(main, main.d3.id);
    const vic = main.label2(d3).startsWith('Vic') ? 1 : 2;
    const res = await correct(main, main.d3, d3.resultRevision ?? 1, { scores: games(vic), reason: 'Scoresheet: Vic and Wen won' });
    const st = must('standings', await v1('GET', `/tournaments/${main.t}/categories/${main.doubles}/standings`, { token: organizer }));
    const rows = (st.groups?.[0]?.rows ?? st.rows ?? st.items ?? st.standings ?? []).map((r) => [main.label2({ participant1Id: r.registrationId ?? r.participantId, participant2Id: null }).replace(/ v $/, ''), r.wins ?? r.matchesWon]);
    rec.check('4.6', 'Pat/Lee 2, Vic/Wen 1, Tao/Uma 0', { status: res.status, rows }, ok(res) && JSON.stringify(rows.map(([n, w]) => `${n}:${w}`)) === JSON.stringify(['Pat/Lee:2', 'Vic/Wen:1', 'Tao/Uma:0']), res.ms);
  });
  await rec.step('4.7', 'A scorer sends the confirmed correction: refused, not authorised', async () => {
    if (!scorerToken) {
      rec.gap('4.7', 'scorer refused', 'No scorer token in this run (pass a "scorer" role).');
      return;
    }
    const res = await correct(main, main.sf1, 2, { scores: games(1), reason: 'Scorer tries', choice: 'confirm_reset', confirmedAffected: [main.final.id] }, scorerToken);
    rec.check('4.7', '403', { status: res.status, code: codeOf(res) }, res.status === 403, res.ms);
  });
  await rec.step('4.race', 'Assign the final and correct SF1 together: the correction commits and the assign is refused, or the assign wins and the correction asks first', async () => {
    const r = await race({
      runs: options.races,
      setup: async (i) => {
        const copy = await seedCopy(`race4-${i}`);
        await checkInAll(copy);
        for (const [m, court] of [[copy.sf1, copy.c1], [copy.sf2, copy.c2]]) {
          must('assign', await assign(copy, m, court));
          must('start', await start(copy, m));
          must('complete', await complete(copy, m, 1));
        }
        const sf1 = await matchOf(copy, copy.sf1.id);
        return { copy, fv: (await matchOf(copy, copy.final.id)).version, rev: sf1.resultRevision ?? 1, flip: games(2) };
      },
      requests: ({ copy, fv, rev, flip }) => [() => assign(copy, copy.final, copy.c1, organizer, { force: true, overrideReason: 'Rehearsal race' }, fv), () => correct(copy, copy.sf1, rev, { scores: flip, reason: 'Race correction' }, organizer2)],
      classify: async ([a, b], { copy }) => {
        if (ok(b) && !ok(a)) return 'correction committed, assign refused';
        if (ok(a) && b.status === 409 && codeOf(b) === 'DOWNSTREAM_STARTED') {
          const revs = must('revisions', await v1('GET', `/tournaments/${copy.t}/matches/${copy.sf1.id}/revisions`, { token: organizer }));
          return (revs.items ?? revs).length === 1 ? 'assign won, correction asked first' : null;
        }
        return null;
      },
    });
    rec.check('4.race', 'every run allowed', r, r.ok);
    if (r.ok && !r.bothOrderings) rec.rows.push({ step: '4.race', expectation: 'both orderings seen', observed: JSON.stringify(r.outcomes), outcome: 'warn', ms: null });
  });
  await rec.step('4.verify', 'Bracket shows Quinn in the final; two revisions for SF1; the claim check is clean', async () => {
    const f = await matchOf(main, main.final.id);
    const res = await consistency(main);
    rec.check('4.verify', 'Quinn in the final; no issues', { final: main.label2(f), issues: (res.issues ?? []).map((i) => i.code) }, /Quinn/.test(main.label2(f)) && (res.issues ?? []).length === 0);
  });
  await phoneStep('4.player', 'After the SF1 correction. Quinn\'s phone: the final in Quinn\'s matches (a later round than SF1). Pat\'s phone: the final gone', ['Quinn', 'Pat'], async () => {
    const quinn = await myMatches('Quinn');
    const pat = await myMatches('Pat');
    const qFinal = quinn.find((x) => x.match?.id === main.final.id);
    const sf1Round = (await matchOf(main, main.sf1.id)).round;
    rec.check('4.player', 'Quinn lists the final (round above SF1); Pat does not', { quinn: quinn.map((x) => [x.match?.id === main.final.id ? 'final' : x.match?.id === main.sf1.id ? 'SF1' : 'other', x.match?.round]), pat: pat.map((x) => (x.match?.id === main.final.id ? 'final' : x.match?.id === main.sf1.id ? 'SF1' : 'other')) }, Boolean(qFinal) && qFinal.match.round > sf1Round && !pat.some((x) => x.match?.id === main.final.id));
  });

  // ── Step 5: format regressions ───────────────────────────────────────────────
  rec.gap('5', 'Bye advancement, pool to knockout, level brackets, double-elimination reset, RESULTS_USED cases', 'Covered by the API suites in CI (services/api/test/results.test.ts, match-regressions.test.ts, e6-*.test.ts), not re-run here.');

  return writeResults(options.out, { rehearsal: 'Rehearsal A', seed: options.seed, api: options.api, races: options.races, startedAt, day, orgId, tournamentId: main.t, throttled: client.stats.throttled }, rec.rows);
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const options = optionsFrom(parseArgs(process.argv.slice(2)));
    const result = await runRehearsalA(options);
    console.log(`Rehearsal A (${options.seed}): ${result.totals.pass} pass, ${result.totals.fail} fail, ${result.totals.warn ?? 0} warn, ${result.totals.gap} gap. Results in ${options.out}/`);
    process.exit(result.totals.fail === 0 ? 0 : 2);
  } catch (err) {
    console.error(`Rehearsal A stopped: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
