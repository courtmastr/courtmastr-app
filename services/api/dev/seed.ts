// `npm run api:seed` (skeleton, ADR-001 4.7): seeds a running local API through the API itself, as personas,
// so seeding exercises authn, authz and validation. Orgs are bootstrapped through the dev-only /__dev/orgs
// endpoint until the org routes exist (E5); org members are added through addOrgMember. Volunteer PINs are set
// through setVolunteerPin (SEED_SCOREKEEPER_PIN / SEED_CHECKIN_PIN, 6-8 digits) and exchanged for sessions through
// the real PIN flow, so the printed tokens are what a volunteer device would get. Re-running is safe: profiles,
// tournament and members are kept; setting the PINs again bumps pinRevision, which ends earlier volunteer sessions.
const API = (process.env.API_URL ?? 'http://127.0.0.1:3010').replace(/\/$/, '');

interface Persona {
  readonly sub: string;
  readonly displayName: string;
  readonly groups?: string[];
}

const PERSONAS = {
  platformAdmin: { sub: 'seed-platform-admin', displayName: 'Platform Admin', groups: ['admin'] },
  orgAdmin: { sub: 'seed-org-admin', displayName: 'Org Admin' },
  organizer: { sub: 'seed-organizer', displayName: 'Tournament Organizer' },
  scorekeeper: { sub: 'seed-scorekeeper', displayName: 'Scorekeeper' },
  checkin: { sub: 'seed-checkin', displayName: 'Check-in Desk' },
} satisfies Record<string, Persona>;

const SEED_ORG = { id: 'seed-org', name: 'Seed Badminton Club', slug: 'seed-badminton-club' };
const SEED_TOURNAMENT_SLUG = 'seed-open-2026';
const SEED_IDEMPOTENCY_KEY = '00000000-0000-4000-8000-00000000c0de';
const PINS = {
  scorekeeper: process.env.SEED_SCOREKEEPER_PIN ?? '480315',
  checkin: process.env.SEED_CHECKIN_PIN ?? '729046',
} as const;

const call = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> => {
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
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : undefined };
};

const expectStatus = (label: string, result: { status: number; body: unknown }, ok: number[]): void => {
  if (!ok.includes(result.status)) throw new Error(`${label}: HTTP ${result.status} ${JSON.stringify(result.body)}`);
};

const tokenFor = async (persona: Persona): Promise<string> => {
  const result = await call('POST', '/__dev/token', undefined, { sub: persona.sub, groups: persona.groups ?? [] });
  expectStatus(`token ${persona.sub}`, result, [200]);
  return (result.body as { accessToken: string }).accessToken;
};

const main = async (): Promise<void> => {
  const tokens: Record<string, string> = {};
  const userIds: Record<string, string> = {};
  for (const [name, persona] of Object.entries(PERSONAS)) {
    tokens[name] = await tokenFor(persona);
    const created = await call('POST', '/v1/me', tokens[name], { displayName: persona.displayName });
    expectStatus(`POST /me ${name}`, created, [200, 201]);
    userIds[name] = (created.body as { user: { id: string } }).user.id;
  }

  const org = await call('POST', '/__dev/orgs', undefined, { ...SEED_ORG, adminUserId: userIds.orgAdmin });
  expectStatus('bootstrap org', org, [201]);

  const created = await call(
    'POST',
    '/v1/tournaments',
    tokens.orgAdmin,
    {
      name: 'Seed Open 2026',
      format: 'pool_to_elimination',
      startDate: '2026-12-05T08:00:00Z',
      endDate: '2026-12-06T20:00:00Z',
      orgId: SEED_ORG.id,
      slug: SEED_TOURNAMENT_SLUG,
      location: 'Local Sports Hall',
    },
    { 'idempotency-key': SEED_IDEMPOTENCY_KEY },
  );
  let tournamentId: string;
  if (created.status === 201) {
    tournamentId = (created.body as { id: string }).id;
  } else if (created.status === 409) {
    const list = await call('GET', `/v1/tournaments?orgId=${SEED_ORG.id}`, tokens.orgAdmin);
    expectStatus('list tournaments', list, [200]);
    const found = (list.body as { items: { id: string; slug: string }[] }).items.find((t) => t.slug === SEED_TOURNAMENT_SLUG);
    if (!found) throw new Error('seed tournament slug is taken by another tournament');
    tournamentId = found.id;
  } else {
    throw new Error(`create tournament: HTTP ${created.status} ${JSON.stringify(created.body)}`);
  }

  for (const [name, role] of [
    ['organizer', 'organizer'],
    ['scorekeeper', 'scorekeeper'],
    ['checkin', 'checkin'],
  ] as const) {
    const added = await call('POST', `/v1/tournaments/${tournamentId}/members`, tokens.orgAdmin, { userId: userIds[name], role });
    expectStatus(`add ${name}`, added, [201, 409]);
  }

  const orgOrganizer = await call('POST', `/v1/orgs/${SEED_ORG.id}/members`, tokens.orgAdmin, { userId: userIds.organizer, role: 'organizer' });
  expectStatus('add org organizer', orgOrganizer, [201, 409]);

  for (const role of ['scorekeeper', 'checkin'] as const) {
    const set = await call('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/${role}`, tokens.organizer, { enabled: true, pin: PINS[role] });
    expectStatus(`set ${role} PIN`, set, [200]);
  }
  const volunteerSessions: Record<string, string> = {};
  for (const [label, role, mode] of [
    ['scorekeeper', 'scorekeeper', 'staff'],
    ['checkin', 'checkin', 'staff'],
    ['kiosk', 'checkin', 'kiosk'],
  ] as const) {
    const issued = await call('POST', '/v1/public/volunteer-sessions', undefined, { tournamentId, role, pin: PINS[role], mode, deviceLabel: `seed ${label}` });
    expectStatus(`volunteer session ${label}`, issued, [201]);
    volunteerSessions[label] = (issued.body as { sessionToken: string }).sessionToken;
  }

  console.log(
    JSON.stringify(
      { api: API, orgId: SEED_ORG.id, tournamentId, users: userIds, volunteerPins: PINS, volunteerSessions },
      null,
      2,
    ),
  );
};

main().catch((err: unknown) => {
  console.error('api:seed failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
