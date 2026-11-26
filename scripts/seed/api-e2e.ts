/**
 * E2E seed for the local API stack (E8). Replaces the Firebase seed (scripts/seed/local.ts) for the areas the SPA
 * now reads through the API: users, orgs, tournaments, categories, courts, players, registrations, members and
 * volunteer PINs. Everything goes through the API as personas (dev token issuer), so seeding exercises authn,
 * authz and validation like a real client.
 *
 * Run:  npm run api:dev   (in another terminal)
 *       npx tsx scripts/seed/api-e2e.ts
 * Env:  API_URL (default http://127.0.0.1:3010)
 *
 * Brackets, matches and scoring are not seeded here: those SPA areas still read Firestore until E8 part 2
 * (see docs/migration/E8_BACKEND_SPLIT.md).
 */

const API = (process.env.API_URL ?? 'http://127.0.0.1:3010').replace(/\/$/, '');

/** Kept in step with DEV_PERSONAS in src/services/auth/LocalDevAuthProvider.ts. */
const PERSONAS = {
  admin: { email: 'admin@courtmastr.com', displayName: 'Tournament Admin', groups: ['admin'] },
  organizer: { email: 'organizer@courtmastr.com', displayName: 'Org Organizer', groups: [] },
  scorekeeper: { email: 'scorekeeper@courtmastr.com', displayName: 'Court Scorekeeper', groups: [] },
  checkin: { email: 'checkin@courtmastr.com', displayName: 'Check-in Desk', groups: [] },
  player: { email: 'player@courtmastr.com', displayName: 'Seed Player', groups: [] },
} as const;

type PersonaKey = keyof typeof PERSONAS;

/** 6-8 digits (the API rejects shorter PINs). The volunteer E2E specs use the check-in PIN. */
export const E2E_PINS = {
  checkin: process.env.E2E_CHECKIN_PIN ?? '753146',
  scorekeeper: process.env.E2E_SCOREKEEPER_PIN ?? '864205',
} as const;

const ORG = { name: 'CourtMastr Demo Club', slug: 'demo-club' };

interface CategorySeed {
  readonly key: 'mens_singles' | 'mens_doubles' | 'mixed_doubles';
  readonly name: string;
  readonly type: 'singles' | 'doubles' | 'mixed_doubles';
  readonly gender: 'men' | 'mixed';
  readonly format: 'single_elimination' | 'double_elimination' | 'pool_to_elimination';
  readonly count: number;
}

/** Same three categories as the Firebase seed (scripts/seed/core.ts). */
const CATEGORIES: readonly CategorySeed[] = [
  { key: 'mens_singles', name: "Men's Singles", type: 'singles', gender: 'men', format: 'single_elimination', count: 15 },
  { key: 'mens_doubles', name: "Men's Doubles", type: 'doubles', gender: 'men', format: 'pool_to_elimination', count: 23 },
  { key: 'mixed_doubles', name: 'Mixed Doubles', type: 'mixed_doubles', gender: 'mixed', format: 'double_elimination', count: 13 },
];

const MALE = ['James', 'Robert', 'Michael', 'William', 'David', 'Richard', 'Joseph', 'Thomas', 'Charles', 'Daniel', 'Matthew', 'Anthony', 'Mark', 'Donald', 'Steven', 'Paul', 'Andrew', 'Joshua', 'Kenneth', 'Kevin'];
const FEMALE = ['Emma', 'Olivia', 'Sophia', 'Ava', 'Isabella', 'Mia', 'Charlotte', 'Amelia', 'Harper', 'Evelyn'];
const LAST = ['Anderson', 'Baker', 'Carter', 'Davis', 'Evans', 'Foster', 'Garcia', 'Harris', 'Irving', 'Jones', 'King', 'Lopez', 'Martin', 'Nelson', 'Oliver', 'Parker', 'Quinn', 'Roberts', 'Smith', 'Taylor'];

interface Name {
  readonly first: string;
  readonly last: string;
}

const roster = (firsts: readonly string[], count: number, offset: number): Name[] =>
  Array.from({ length: count }, (_, i) => {
    const idx = offset + i;
    return { first: firsts[idx % firsts.length], last: LAST[Math.floor(idx / firsts.length) % LAST.length] };
  });

interface Result {
  readonly status: number;
  readonly body: unknown;
}

const request = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    // keep the raw text for the error message
  }
  return { status: res.status, body: parsed };
};

const expectOk = <T>(label: string, result: Result, ok: readonly number[] = [200, 201]): T => {
  if (!ok.includes(result.status)) throw new Error(`${label}: HTTP ${result.status} ${JSON.stringify(result.body)}`);
  return result.body as T;
};

const idem = (): Record<string, string> => ({ 'idempotency-key': crypto.randomUUID() });

/** The dev issuer subject for an email, exactly as LocalDevAuthProvider derives it. */
const personaSubject = (email: string): string =>
  `dev-${email.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 128);

const tokenFor = async (key: PersonaKey): Promise<string> => {
  const persona = PERSONAS[key];
  // Naming groups (re)defines them in the local user directory; the SPA's later logins (which send none) get them.
  const issued = expectOk<{ accessToken: string }>(
    `token ${key}`,
    await request('POST', '/__dev/token', undefined, { sub: personaSubject(persona.email), email: persona.email, groups: [...persona.groups] }),
    [200],
  );
  return issued.accessToken;
};

/** Runs `tasks` with at most `limit` in flight. */
const pool = async <T>(limit: number, tasks: readonly (() => Promise<T>)[]): Promise<T[]> => {
  const results: T[] = new Array<T>(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      results[index] = await tasks[index]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return results;
};

const main = async (): Promise<void> => {
  console.log(`Seeding the local API at ${API}`);
  const health = await request('GET', '/v1/public/health').catch(() => null);
  if (!health) throw new Error(`The local API is not reachable at ${API} (start it with npm run api:dev)`);

  const tokens = {} as Record<PersonaKey, string>;
  const userIds = {} as Record<PersonaKey, string>;
  for (const key of Object.keys(PERSONAS) as PersonaKey[]) {
    tokens[key] = await tokenFor(key);
    const me = await request('GET', '/v1/me', tokens[key]);
    const profile =
      me.status === 200
        ? (me.body as { user: { id: string } })
        : expectOk<{ user: { id: string } }>(`POST /me ${key}`, await request('POST', '/v1/me', tokens[key], { displayName: PERSONAS[key].displayName }));
    userIds[key] = profile.user.id;
  }
  console.log('  Personas ready: ' + Object.keys(PERSONAS).join(', '));

  // Org: the platform admin creates it (and becomes its first org admin); the organizer joins as org organizer.
  let orgId: string;
  const createdOrg = await request('POST', '/v1/orgs', tokens.admin, ORG, idem());
  if (createdOrg.status === 201 || createdOrg.status === 200) {
    orgId = (createdOrg.body as { id: string }).id;
  } else if (createdOrg.status === 409) {
    const orgs = expectOk<{ items: { id: string; slug: string }[] }>('list orgs', await request('GET', '/v1/orgs?limit=100', tokens.admin));
    const found = orgs.items.find((o) => o.slug === ORG.slug);
    if (!found) throw new Error(`org slug ${ORG.slug} is taken`);
    orgId = found.id;
  } else {
    throw new Error(`create org: HTTP ${createdOrg.status} ${JSON.stringify(createdOrg.body)}`);
  }
  expectOk('add org organizer', await request('POST', `/v1/orgs/${orgId}/members`, tokens.admin, { userId: userIds.organizer, role: 'organizer' }, idem()), [200, 201, 409]);
  expectOk('organizer active org', await request('PATCH', '/v1/me', tokens.organizer, { activeOrgId: orgId }), [200]);
  console.log(`  Org: ${orgId} (/${ORG.slug})`);

  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 1);
  start.setUTCHours(9, 0, 0, 0);
  const tournament = expectOk<{ id: string; slug?: string }>(
    'create tournament',
    await request(
      'POST',
      '/v1/tournaments',
      tokens.admin,
      {
        name: 'Seed Tournament - Levels Ready',
        description: 'Seeded tournament for API-stack E2E runs',
        sport: 'badminton',
        format: 'pool_to_elimination',
        startDate: start.toISOString(),
        endDate: new Date(start.getTime() + 8 * 3_600_000).toISOString(),
        location: 'Test Sports Complex',
        maxParticipants: 128,
        orgId,
        settings: {
          minRestTimeMinutes: 15,
          matchDurationMinutes: 20,
          allowSelfRegistration: true,
          requireApproval: false,
          gamesPerMatch: 3,
          pointsToWin: 21,
          mustWinBy: 2,
          maxPoints: 30,
        },
      },
      idem(),
    ),
  );
  const tournamentId = tournament.id;
  const t = `/v1/tournaments/${tournamentId}`;
  expectOk('open registration', await request('POST', `${t}/state-transitions`, tokens.admin, { to: 'REG_OPEN', unlock: false }, idem()), [200]);

  for (const [key, role] of [['organizer', 'organizer'], ['scorekeeper', 'scorekeeper'], ['checkin', 'checkin']] as const) {
    expectOk(`add ${key}`, await request('POST', `${t}/members`, tokens.admin, { userId: userIds[key], role }, idem()), [200, 201, 409]);
  }

  await pool(
    6,
    Array.from({ length: 6 }, (_, i) => () =>
      request('POST', `${t}/courts`, tokens.admin, { name: `Court ${i + 1}`, number: i + 1 }, idem()).then((r) => expectOk(`court ${i + 1}`, r)),
    ),
  );

  const categoryIds = {} as Record<CategorySeed['key'], string>;
  for (const c of CATEGORIES) {
    const created = expectOk<{ id: string }>(
      `category ${c.name}`,
      await request('POST', `${t}/categories`, tokens.admin, { name: c.name, type: c.type, gender: c.gender, ageGroup: 'open', format: c.format, seedingEnabled: true, maxParticipants: c.count }, idem()),
    );
    categoryIds[c.key] = created.id;
  }
  console.log(`  ${CATEGORIES.length} categories, 6 courts`);

  const playerIds = new Map<string, string>();
  let playerCounter = 0;
  const playerFor = async (name: Name, skillLevel: number): Promise<string> => {
    const key = `${name.first}.${name.last}`.toLowerCase();
    const existing = playerIds.get(key);
    if (existing) return existing;
    playerCounter += 1;
    const created = expectOk<{ id: string }>(
      `player ${key}`,
      await request('POST', `${t}/players`, tokens.admin, {
        firstName: name.first,
        lastName: name.last,
        email: `${key}@seed.local`,
        phone: `555-${String(1000 + playerCounter).slice(-4)}`,
        skillLevel,
      }, idem()),
    );
    playerIds.set(key, created.id);
    return created.id;
  };

  const singles = roster(MALE, 15, 0);
  const doubles = [...singles.slice(0, 4), ...roster(MALE, 23 * 2 - 4, 60)];
  const mixedMen = [...singles.slice(0, 8), ...roster(MALE, 5, 140)];
  const mixedWomen = roster(FEMALE, 13, 20);

  // Players first (sequentially: shared names must resolve to one player), then registrations in parallel.
  const registrations: { categoryId: string; participantType: 'player' | 'team'; playerId: string; partnerPlayerId?: string; teamName?: string; seed: number }[] = [];
  for (const [i, p] of singles.entries()) {
    registrations.push({ categoryId: categoryIds.mens_singles, participantType: 'player', playerId: await playerFor(p, Math.max(1, 10 - (i % 10))), seed: i + 1 });
  }
  for (let i = 0; i < 23; i += 1) {
    const [a, b] = [doubles[i * 2], doubles[i * 2 + 1]];
    registrations.push({
      categoryId: categoryIds.mens_doubles,
      participantType: 'team',
      playerId: await playerFor(a, Math.max(1, 10 - (i % 10))),
      partnerPlayerId: await playerFor(b, Math.max(1, 10 - ((i + 3) % 10))),
      teamName: `${a.first} ${a.last} / ${b.first} ${b.last}`,
      seed: i + 1,
    });
  }
  for (let i = 0; i < 13; i += 1) {
    const [m, w] = [mixedMen[i], mixedWomen[i]];
    registrations.push({
      categoryId: categoryIds.mixed_doubles,
      participantType: 'team',
      playerId: await playerFor(m, Math.max(1, 10 - (i % 10))),
      partnerPlayerId: await playerFor(w, Math.max(1, 10 - ((i + 2) % 10))),
      teamName: `${m.first} ${m.last} / ${w.first} ${w.last}`,
      seed: i + 1,
    });
  }
  await pool(
    8,
    registrations.map((r, i) => () => request('POST', `${t}/registrations`, tokens.admin, { ...r, status: 'approved' }, idem()).then((res) => expectOk(`registration ${i}`, res))),
  );
  console.log(`  ${playerIds.size} players, ${registrations.length} approved registrations`);

  for (const role of ['checkin', 'scorekeeper'] as const) {
    expectOk(`${role} PIN`, await request('PUT', `${t}/volunteer-access/${role}`, tokens.admin, { enabled: true, pin: E2E_PINS[role], generate: false }, idem()), [200]);
  }
  for (const c of CATEGORIES) {
    expectOk(`check-in window ${c.name}`, await request('PUT', `${t}/categories/${categoryIds[c.key]}/check-in-window`, tokens.admin, { open: true }, idem()), [200]);
  }

  console.log('\n  Seed completed');
  console.log(`  Tournament ID: ${tournamentId}`);
  console.log(`  Org ID: ${orgId}`);
  console.log(`  Org slug: ${ORG.slug}`);
  console.log(`  Check-in PIN: ${E2E_PINS.checkin}  Scorekeeper PIN: ${E2E_PINS.scorekeeper}`);
  console.log('  Logins (any password, dev issuer): ' + Object.values(PERSONAS).map((p) => p.email).join(', '));
};

main().catch((err: unknown) => {
  console.error('API seed failed:', err);
  process.exit(1);
});
