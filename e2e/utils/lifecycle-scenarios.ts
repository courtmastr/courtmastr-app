// The completed pool-to-elimination lifecycle on the local API stack (E8 part 3). Everything is created and played
// through the API as the dev personas, like a client: an org, a 28-team men's doubles pool_to_elimination category
// in 7 pools of 4, every pool match finished, three levels (Gold, Silver, Bronze) with their brackets played to the
// final, the category and tournament completed (COMPLETED aggregates the players' stats, COR-12). Replaces the
// Firestore writes this file used to make.
import {
  TournamentClient,
  createTournament,
  expectOk,
  finishMatch,
  generateBracket,
  idem,
  request,
  tokenFor,
  type ApiMatch,
  type CreatedTournament,
} from './api-scenarios';

export interface LifecycleScenario {
  orgId: string;
  orgSlug: string;
  orgName: string;
  tournamentId: string;
  tournamentName: string;
  categoryId: string;
  categoryName: string;
  representativePlayerId: string;
  representativePlayerName: string;
  representativeTeamName: string;
  finalistPlayerId: string;
  finalistPlayerName: string;
  finalistTeamName: string;
  publicLeaderboardTeamName: string;
  expected: {
    registrationCount: number;
    tournamentPlayerCount: number;
    poolMatchCount: number;
    completedPoolMatchCount: number;
    levelCount: number;
    completedLevelMatchCount: number;
    totalCompletedMatches: number;
    checkedInRegistrations: number;
  };
}

export interface LifecycleSnapshot {
  orgId: string;
  orgName: string;
  orgSlug: string;
  orgLogoUrl?: string | null;
  orgBannerUrl?: string | null;
  sponsorCount: number;
  tournamentId: string;
  tournamentName: string;
  tournamentStatus?: string;
  tournamentState?: string;
  categoryId: string;
  categoryName: string;
  categoryStatus?: string;
  registrationCount: number;
  checkedInRegistrations: number;
  tournamentPlayerCount: number;
  allRegistrationEmailsPresent: boolean;
  poolMatchCount: number;
  completedPoolMatchCount: number;
  levelCount: number;
  completedLevelMatchCount: number;
}

export interface LifecyclePlayerSnapshot {
  playerId: string;
  playerName: string;
  overallWins: number;
  overallLosses: number;
  tournamentsPlayed: number;
  doublesWins: number;
  doublesLosses: number;
}

const ORG_SLUG = 'courtmastr-lifecycle-club';
const ORG_NAME = 'CourtMastr Lifecycle Club';
const TOURNAMENT_NAME = 'CourtMastr Lifecycle Championship';
const LEVEL_NAMES = ['Gold Flight', 'Silver Flight', 'Bronze Flight'];
/** Top 4 to Gold, next 4 to Silver, the other 20 to Bronze. */
const LEVEL_BANDS = [4, 4, 20];
const TEAM_COUNT = 28;
const POOL_COUNT = 7;

const FIRST = [
  'Aiden', 'Bryce', 'Caleb', 'Dev', 'Ethan', 'Faris', 'Gavin', 'Harsh', 'Ilan', 'Jared', 'Kiran', 'Logan', 'Milan', 'Nikhil',
  'Owen', 'Pranav', 'Quinn', 'Rohan', 'Shiv', 'Taran', 'Uday', 'Varun', 'Wes', 'Xavier', 'Yash', 'Zane', 'Arjun', 'Bhavesh',
  'Chris', 'Dhruv', 'Eli', 'Faiz', 'Grant', 'Hitesh', 'Ishaan', 'Jay', 'Kunal', 'Liam', 'Manav', 'Noah', 'Om', 'Parth',
  'Rishi', 'Sahil', 'Tejas', 'Utkarsh', 'Vihaan', 'Wyatt', 'Yuvan', 'Zayd', 'Aarav', 'Bodhi', 'Cyrus', 'Daksh', 'Emil', 'Finn',
];
const LAST = [
  'Patel', 'Shah', 'Rao', 'Gupta', 'Kumar', 'Menon', 'Iyer', 'Trivedi', 'Yadav', 'Patnaik', 'Reddy', 'Srinivasan', 'Mukku',
  'Mishra', 'Singh', 'Joshi', 'Desai', 'Chaudhary', 'Nair', 'Prakash', 'Madan', 'Kapoor', 'Bhat', 'Narayan', 'Saxena', 'Verma',
  'Jain', 'Sethi',
];

interface OrgRecord {
  id: string;
  name: string;
  slug: string;
  logoUrl?: string | null;
  bannerUrl?: string | null;
  sponsors?: Array<{ id: string }>;
}

interface SeededLifecycle {
  scenario: LifecycleScenario;
  levelIds: string[];
}

let lastSeeded: SeededLifecycle | null = null;

/** The lifecycle org, reset to its seeded profile (name, no sponsors) so the branding spec starts clean. */
const ensureOrg = async (admin: string): Promise<OrgRecord> => {
  const created = await request('POST', '/v1/orgs', admin, { name: ORG_NAME, slug: ORG_SLUG, contactEmail: 'lifecycle@courtmastr.local' }, idem());
  let org: OrgRecord;
  if (created.status === 200 || created.status === 201) {
    org = created.body as OrgRecord;
  } else {
    const orgs = expectOk<{ items: OrgRecord[] }>('list orgs', await request('GET', '/v1/orgs?limit=100', admin), [200]);
    const found = orgs.items.find((o) => o.slug === ORG_SLUG);
    if (!found) throw new Error(`create org: HTTP ${created.status} ${JSON.stringify(created.body)}`);
    org = expectOk<OrgRecord>('get org', await request('GET', `/v1/orgs/${found.id}`, admin), [200]);
  }
  for (const sponsor of org.sponsors ?? []) {
    expectOk('remove sponsor', await request('DELETE', `/v1/orgs/${org.id}/sponsors/${sponsor.id}`, admin), [200, 204, 404]);
  }
  expectOk('reset org profile', await request('PATCH', `/v1/orgs/${org.id}`, admin, { name: ORG_NAME }), [200]);
  // The admin's org pages (/org/profile) open the active org.
  expectOk('admin active org', await request('PATCH', '/v1/me', admin, { activeOrgId: org.id }), [200]);
  return { ...org, name: ORG_NAME };
};

const lowerIndexWins = (t: CreatedTournament, match: ApiMatch): Array<[number, number]> => {
  const order = (id: string | null | undefined): number => t.registrationIds.indexOf(id ?? '');
  return [order(match.participant1Id) < order(match.participant2Id) ? [21, 15] : [15, 21]];
};

const isOpen = (m: ApiMatch): boolean => m.status !== 'completed' && m.status !== 'walkover';

/** Plays a level bracket round by round (later rounds fill as earlier ones finish), lower seed index winning. */
const playLevel = async (t: CreatedTournament, levelId: string): Promise<ApiMatch[]> => {
  const list = async (): Promise<ApiMatch[]> =>
    (await t.client.get<{ items: ApiMatch[] }>(`/matches?limit=100&categoryId=${t.categoryId}&levelId=${levelId}`)).items;
  for (let guard = 0; guard < 16; guard += 1) {
    const playable = (await list()).filter((m) => isOpen(m) && m.participant1Id && m.participant2Id);
    if (playable.length === 0) break;
    for (const match of playable) await finishMatch(t, match.id, lowerIndexWins(t, match));
  }
  return list();
};

export const seedCompletedLifecycleScenario = async (): Promise<LifecycleScenario> => {
  const admin = await tokenFor('admin');
  const org = await ensureOrg(admin);

  const teams = Array.from({ length: TEAM_COUNT }, (_, index) => ({
    first: [FIRST[index * 2], FIRST[index * 2 + 1]],
    last: [LAST[index % LAST.length], LAST[(index + 7) % LAST.length]],
  }));
  const t = await createTournament({
    label: 'Lifecycle',
    name: `${TOURNAMENT_NAME} ${Date.now().toString(36)}`,
    orgId: org.id,
    format: 'pool_to_elimination',
    type: 'doubles',
    gamesPerMatch: 1,
    courts: 6,
    emailPrefix: 'lifecycle.team',
    teams,
  });
  const categoryName = "Men's Doubles";
  await t.client.send('PATCH', `/categories/${t.categoryId}`, { name: categoryName }, {}, [200]);

  const pools = await generateBracket(t, { poolGroupCount: POOL_COUNT });
  for (const match of pools) await finishMatch(t, match.id, lowerIndexWins(t, match));

  await t.client.send('POST', `/categories/${t.categoryId}/levels`, {
    mode: 'global_bands',
    levelCount: LEVEL_NAMES.length,
    levelNames: LEVEL_NAMES,
    globalBands: LEVEL_BANDS,
  }, {}, [200]);
  const levels = (await t.client.get<Array<{ id: string; name: string; order: number }>>(`/categories/${t.categoryId}/levels`))
    .sort((a, b) => a.order - b.order);
  if (levels.length !== LEVEL_NAMES.length) throw new Error(`expected ${LEVEL_NAMES.length} levels, got ${levels.length}`);

  const levelMatches: ApiMatch[][] = [];
  for (const level of levels) {
    await t.client.send('POST', `/categories/${t.categoryId}/levels/${level.id}/bracket`, {}, {}, [200, 201]);
    levelMatches.push(await playLevel(t, level.id));
  }

  await t.client.send('PATCH', `/categories/${t.categoryId}`, { status: 'completed' }, {}, [200]);
  // The lifecycle moves one step at a time; the shared start helper stops at REG_CLOSED. COMPLETED must succeed:
  // it aggregates the players' stats (COR-12).
  for (const to of ['SEEDING', 'BRACKET_GENERATED', 'BRACKET_LOCKED', 'LIVE']) await t.client.transition(to);
  await t.client.send('POST', '/state-transitions', { to: 'COMPLETED', unlock: false }, {}, [200]);

  // The Gold final: the latest round of the first level.
  const gold = levelMatches[0].filter((m) => m.participant1Id && m.participant2Id);
  const final = gold.reduce((latest, m) => (m.round > latest.round ? m : latest), gold[0]);
  if (!final?.winnerId) throw new Error('the Gold Flight final has no winner');
  const championIndex = t.registrationIds.indexOf(final.winnerId);
  const finalistIndex = t.registrationIds.indexOf(final.participant1Id === final.winnerId ? final.participant2Id ?? '' : final.participant1Id ?? '');

  const players = await t.client.get<{ items: Array<{ id: string; globalPlayerId?: string | null }> }>('/players?limit=100');
  const globalIdOf = (tournamentPlayerId: string): string =>
    players.items.find((p) => p.id === tournamentPlayerId)?.globalPlayerId ?? tournamentPlayerId;

  const completedPool = pools.length;
  // Every match record of the category, as the reports page counts them: level-bracket byes are walkovers.
  const allMatches = await t.client.matches(t.categoryId);
  const finishedRecords = allMatches.filter((m) => m.status === 'completed' || m.status === 'walkover').length;
  const completedLevel = levelMatches.reduce((sum, list) => sum + list.filter((m) => m.status === 'completed').length, 0);
  const scenario: LifecycleScenario = {
    orgId: org.id,
    orgSlug: ORG_SLUG,
    orgName: org.name,
    tournamentId: t.tournamentId,
    tournamentName: (await t.client.get<{ name: string }>('')).name,
    categoryId: t.categoryId,
    categoryName,
    representativePlayerId: globalIdOf(t.playerIds[championIndex][0]),
    representativePlayerName: `${teams[championIndex].first[0]} ${teams[championIndex].last[0]}`,
    representativeTeamName: t.teamNames[championIndex],
    finalistPlayerId: globalIdOf(t.playerIds[finalistIndex][0]),
    finalistPlayerName: `${teams[finalistIndex].first[0]} ${teams[finalistIndex].last[0]}`,
    finalistTeamName: t.teamNames[finalistIndex],
    publicLeaderboardTeamName: t.teamNames[championIndex],
    expected: {
      registrationCount: TEAM_COUNT,
      tournamentPlayerCount: TEAM_COUNT * 2,
      poolMatchCount: pools.length,
      completedPoolMatchCount: completedPool,
      levelCount: levels.length,
      completedLevelMatchCount: completedLevel,
      totalCompletedMatches: finishedRecords,
      checkedInRegistrations: TEAM_COUNT,
    },
  };
  lastSeeded = { scenario, levelIds: levels.map((l) => l.id) };
  return scenario;
};

/** The seeded lifecycle as the API holds it now (read as the platform admin). */
export const getLifecycleSnapshot = async (): Promise<LifecycleSnapshot> => {
  if (!lastSeeded) throw new Error('seedCompletedLifecycleScenario() has not run');
  const { scenario, levelIds } = lastSeeded;
  const admin = await tokenFor('admin');
  const client = new TournamentClient(scenario.tournamentId, admin);

  const org = expectOk<OrgRecord>('get org', await request('GET', `/v1/orgs/${scenario.orgId}`, admin), [200]);
  const tournament = await client.get<{ name: string; status?: string; state?: string }>('');
  const category = await client.get<{ name: string; status?: string }>(`/categories/${scenario.categoryId}`);
  const registrations = (await client.get<{ items: Array<{ status: string; playerId?: string; partnerPlayerId?: string | null }> }>('/registrations?limit=100')).items;
  const players = (await client.get<{ items: Array<{ id: string; email?: string | null }> }>('/players?limit=100')).items;
  // Level matches carry a levelId; pool matches have a group and no level.
  const pool = (await client.matches(scenario.categoryId)).filter((m) => Boolean(m.groupId) && !m.levelId);
  let completedLevelMatchCount = 0;
  for (const levelId of levelIds) {
    const page = await client.get<{ items: ApiMatch[] }>(`/matches?limit=100&categoryId=${scenario.categoryId}&levelId=${levelId}`);
    completedLevelMatchCount += page.items.filter((m) => m.status === 'completed').length;
  }
  const levels = await client.get<unknown[]>(`/categories/${scenario.categoryId}/levels`);
  const emailOf = (id: string | null | undefined): string | null | undefined => players.find((p) => p.id === id)?.email;

  return {
    orgId: org.id,
    orgName: org.name,
    orgSlug: org.slug,
    orgLogoUrl: org.logoUrl ?? null,
    orgBannerUrl: org.bannerUrl ?? null,
    sponsorCount: org.sponsors?.length ?? 0,
    tournamentId: scenario.tournamentId,
    tournamentName: tournament.name,
    tournamentStatus: tournament.status,
    tournamentState: tournament.state,
    categoryId: scenario.categoryId,
    categoryName: category.name,
    categoryStatus: category.status,
    registrationCount: registrations.length,
    checkedInRegistrations: registrations.filter((r) => r.status === 'checked_in').length,
    tournamentPlayerCount: players.length,
    allRegistrationEmailsPresent: registrations.every((r) => Boolean(emailOf(r.playerId)) && Boolean(emailOf(r.partnerPlayerId))),
    poolMatchCount: pool.length,
    completedPoolMatchCount: pool.filter((m) => m.status === 'completed').length,
    levelCount: levels.length,
    completedLevelMatchCount,
  };
};

/** A global player's stats as GET /players/{id}/stats returns them (aggregated when the tournament completed). */
export const getLifecyclePlayerSnapshot = async (playerId: string): Promise<LifecyclePlayerSnapshot | null> => {
  const admin = await tokenFor('admin');
  const player = await request('GET', `/v1/players/${playerId}`, admin);
  if (player.status !== 200) return null;
  const { firstName, lastName } = player.body as { firstName: string; lastName: string };
  const result = await request('GET', `/v1/players/${playerId}/stats`, admin);
  if (result.status !== 200) return null;
  const { stats } = result.body as {
    stats: { overall: { wins: number; losses: number; tournamentsPlayed: number }; badminton?: { doubles?: { wins: number; losses: number } } };
  };
  return {
    playerId,
    playerName: `${firstName} ${lastName}`,
    overallWins: stats.overall.wins,
    overallLosses: stats.overall.losses,
    tournamentsPlayed: stats.overall.tournamentsPlayed,
    doublesWins: stats.badminton?.doubles?.wins ?? 0,
    doublesLosses: stats.badminton?.doubles?.losses ?? 0,
  };
};
