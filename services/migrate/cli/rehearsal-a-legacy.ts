// Spec 07 7b: the Rehearsal A setup in the legacy Firestore shape, for `seed-legacy --rehearsal-a`. After extract,
// transform and load, `scripts/testing/rehearsal-a.mjs --seed migrated --org <org> --tournament-slug rehearsal-a`
// runs against it. All data is synthetic.
//   - an org with the organizer as admin, and a tournament of that org (slug, timezone, rest 15, matches 30);
//   - Pat, Quinn, Rae, Sam, Lee, Tao, Uma, Vic and Wen; courts C1 and C2;
//   - singles knockout of four (seeds Pat 1, Rae 2, Sam 3, Quinn 4: SF1 Pat v Quinn, SF2 Rae v Sam, then the final);
//   - doubles pool of three pairs (Pat/Lee, Tao/Uma, Vic/Wen), round robin;
//   - nothing played and nobody checked in: the rehearsal starts at "before 09:00";
//   - Pat, Lee, Rae and Quinn carry a synthetic email for the phone checks.
// The brackets come from brackets-manager itself (numeric ids, as the legacy client wrote them).
import { BracketsManager, type CrudInterface } from 'brackets-manager';

export const REHEARSAL_A_TOURNAMENT = 'rehearsalA01';
export const REHEARSAL_A_ORG = 'rehearsalOrgA';
export const REHEARSAL_A_SLUG = 'rehearsal-a';
/** The people whose phones Rehearsal A reads, and their synthetic roster email. */
export const REHEARSAL_A_PHONES = ['Pat', 'Lee', 'Rae', 'Quinn'];
export const rehearsalAPhoneEmail = (name: string): string => `${name.toLowerCase()}.rehearsal-a@example.test`;

type Row = Record<string, unknown> & { id: number };
const TABLES = ['participant', 'stage', 'group', 'round', 'match', 'match_game'] as const;

/** The smallest CrudInterface brackets-manager needs: numeric ids per table, filters by equality. */
const memoryStorage = (): { crud: CrudInterface; rows: Map<string, Row[]> } => {
  const rows = new Map<string, Row[]>(TABLES.map((t) => [t, []]));
  const list = (t: string): Row[] => rows.get(t) as Row[];
  const hit = (row: Row, filter: Record<string, unknown>): boolean => Object.entries(filter).every(([k, v]) => v === undefined || row[k] === v);
  const crud = {
    insert: async (t: string, value: Record<string, unknown> | Record<string, unknown>[]) => {
      const add = (v: Record<string, unknown>): number => {
        const id = list(t).length;
        list(t).push({ ...structuredClone(v), id });
        return id;
      };
      if (Array.isArray(value)) {
        value.forEach(add);
        return true;
      }
      return add(value);
    },
    select: async (t: string, arg?: number | Record<string, unknown>) => {
      if (arg === undefined) return list(t).map((r) => structuredClone(r));
      if (typeof arg !== 'object') return structuredClone(list(t).find((r) => r.id === arg) ?? null);
      return list(t).filter((r) => hit(r, arg)).map((r) => structuredClone(r));
    },
    update: async (t: string, arg: number | Record<string, unknown>, value: Record<string, unknown>) => {
      const targets = typeof arg === 'object' ? list(t).filter((r) => hit(r, arg)) : list(t).filter((r) => r.id === arg);
      for (const r of targets) Object.assign(r, structuredClone(value), { id: r.id });
      return true;
    },
    delete: async (t: string, filter?: Record<string, unknown>) => {
      rows.set(t, filter ? list(t).filter((r) => !hit(r, filter)) : []);
      return true;
    },
  };
  return { crud: crud as unknown as CrudInterface, rows };
};

const bracketDocs = async (categoryPath: string, categoryId: string, type: 'single_elimination' | 'round_robin', seeding: string[]): Promise<Record<string, Record<string, unknown>>> => {
  const { crud, rows } = memoryStorage();
  await new BracketsManager(crud).create.stage({
    tournamentId: categoryId as unknown as number,
    name: type === 'round_robin' ? 'Pool Play' : 'Main',
    type,
    seeding,
    settings: type === 'round_robin' ? { groupCount: 1 } : { seedOrdering: ['inner_outer'] },
  });
  const out: Record<string, Record<string, unknown>> = {};
  for (const t of TABLES) for (const r of rows.get(t) as Row[]) out[`${categoryPath}/${t}/${r.id}`] = r;
  return out;
};

/** Path -> fields for every legacy document of the Rehearsal A setup. `day` is the venue day (YYYY-MM-DD, UTC dates). */
export const rehearsalADocs = async (organizerUid: string, day: string): Promise<Record<string, Record<string, unknown>>> => {
  const at = (hhmm: string): string => new Date(`${day}T${hhmm}:00.000Z`).toISOString();
  const t = `tournaments/${REHEARSAL_A_TOURNAMENT}`;
  const people = ['Pat', 'Quinn', 'Rae', 'Sam', 'Lee', 'Tao', 'Uma', 'Vic', 'Wen'];
  const playerId = (name: string): string => `ra${name}`;
  const docs: Record<string, Record<string, unknown>> = {
    [`organizations/${REHEARSAL_A_ORG}`]: { name: 'Rehearsal A Club', slug: 'rehearsal-a-club', timezone: 'America/Chicago', createdBy: organizerUid, createdAt: at('01:00') },
    [`organizations/${REHEARSAL_A_ORG}/members/${organizerUid}`]: { role: 'admin', joinedAt: at('01:00') },
    [t]: {
      name: 'Rehearsal A Open',
      slug: REHEARSAL_A_SLUG,
      orgId: REHEARSAL_A_ORG,
      timezone: 'America/Chicago',
      status: 'active',
      format: 'single_elimination',
      sport: 'badminton',
      startDate: at('13:00'),
      endDate: at('23:00'),
      createdBy: organizerUid,
      organizerIds: [organizerUid],
      createdAt: at('02:00'),
      updatedAt: at('02:00'),
      settings: { minRestTimeMinutes: 15, matchDurationMinutes: 30, requireCheckIn: true, gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 },
    },
    [`${t}/courts/raC1`]: { name: 'C1', number: 1, status: 'available', createdAt: at('02:00') },
    [`${t}/courts/raC2`]: { name: 'C2', number: 2, status: 'available', createdAt: at('02:00') },
  };
  // The phone people have a legacy global player with a synthetic email (the email claim the API links a verified
  // sign-in by; a roster row alone claims no email). Same rule as scripts/testing/rehearsal-a.mjs legacyPhoneEmail.
  for (const name of people) {
    const phone = REHEARSAL_A_PHONES.includes(name);
    if (phone) docs[`players/gp${name}Rehearsal`] = { firstName: name, lastName: 'Rehearsal', email: rehearsalAPhoneEmail(name), identityStatus: 'active', isActive: true, createdAt: at('02:00') };
    docs[`${t}/players/${playerId(name)}`] = { firstName: name, lastName: 'Rehearsal', ...(phone ? { email: rehearsalAPhoneEmail(name), globalPlayerId: `gp${name}Rehearsal` } : {}), createdAt: at('02:00') };
  }
  // Singles: registration ids are the participant names brackets-manager stores (the legacy registration-id rule).
  const singles = 'raSingles';
  const seeds: [string, number][] = [['Pat', 1], ['Rae', 2], ['Sam', 3], ['Quinn', 4]];
  docs[`${t}/categories/${singles}`] = { name: 'Singles', type: 'singles', format: 'single_elimination', status: 'active', gender: 'open', ageGroup: 'open', seedingEnabled: true, gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30, createdAt: at('02:00') };
  for (const [name, seed] of seeds) docs[`${t}/registrations/raS${name}`] = { categoryId: singles, playerId: playerId(name), participantType: 'player', status: 'approved', seed, registeredAt: at('02:00'), createdAt: at('02:00') };
  Object.assign(docs, await bracketDocs(`${t}/categories/${singles}`, singles, 'single_elimination', seeds.map(([name]) => `raS${name}`)));
  // Doubles pool of three pairs.
  const doubles = 'raDoubles';
  const pairs = [['Pat', 'Lee'], ['Tao', 'Uma'], ['Vic', 'Wen']];
  docs[`${t}/categories/${doubles}`] = { name: 'Doubles', type: 'doubles', format: 'round_robin', status: 'active', gender: 'open', ageGroup: 'open', gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30, createdAt: at('02:00') };
  for (const [a, b] of pairs) docs[`${t}/registrations/raD${a}${b}`] = { categoryId: doubles, playerId: playerId(a), partnerPlayerId: playerId(b), teamName: `${a}/${b}`, participantType: 'team', status: 'approved', registeredAt: at('02:00'), createdAt: at('02:00') };
  Object.assign(docs, await bracketDocs(`${t}/categories/${doubles}`, doubles, 'round_robin', pairs.map(([a, b]) => `raD${a}${b}`)));
  return docs;
};
