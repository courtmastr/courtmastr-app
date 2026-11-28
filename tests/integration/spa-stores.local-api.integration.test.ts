// Real integration (ADR-001 4.7, TO-06): the SPA's Pinia stores and the generated API client talk over HTTP to the
// real API app behind the local shim (services/api/dev/server.ts). Nothing is mocked: the token comes from the local
// dev issuer, authz and validation run in the handlers, and data lands in the in-process DynamoDB fake, or in DynamoDB
// Local when DDB_ENDPOINT is set (the api-integration CI job).
// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Category, Player, Registration, Tournament } from '@/types';
import { startHarness, type Harness, type TestUser } from '../../services/api/test/support/harness';

type ApiModule = typeof import('@/services/api');
type TournamentStoreModule = typeof import('@/stores/tournaments');
type RegistrationStoreModule = typeof import('@/stores/registrations');

describe('SPA stores against the local API', () => {
  let h: Harness;
  let organizer: TestUser;
  let stranger: TestUser;
  let orgId: string;
  let apiModule: ApiModule;
  let tournamentsModule: TournamentStoreModule;
  let registrationsModule: RegistrationStoreModule;
  let currentToken: string | null = null;

  beforeAll(async () => {
    h = await startHarness();
    organizer = await h.user('spa-organizer');
    stranger = await h.user('spa-stranger');
    orgId = await h.org(organizer);
    // The client reads its base URL at module load, so point it at this suite's server before importing it.
    vi.stubEnv('VITE_API_BASE_URL', `${h.server.url}/v1`);
    vi.resetModules();
    apiModule = await import('@/services/api');
    tournamentsModule = await import('@/stores/tournaments');
    registrationsModule = await import('@/stores/registrations');
    apiModule.setAccessTokenProvider(() => currentToken);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.close();
  });

  beforeEach(() => {
    setActivePinia(createPinia());
    currentToken = organizer.token;
  });

  const createTournament = async (name: string): Promise<string> => {
    const store = tournamentsModule.useTournamentStore();
    const input = {
      name,
      format: 'single_elimination',
      startDate: new Date('2026-12-05T08:00:00Z'),
      endDate: new Date('2026-12-06T18:00:00Z'),
      orgId,
      slug: `${h.prefix}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      settings: { matchDurationMinutes: 30 },
    } as unknown as Omit<Tournament, 'id' | 'createdAt' | 'updatedAt'>;
    return store.createTournament(input);
  };

  const addCategory = (tournamentId: string): Promise<string> =>
    tournamentsModule.useTournamentStore().addCategory(tournamentId, {
      name: "Men's Singles",
      type: 'singles',
      gender: 'men',
      ageGroup: 'open',
      format: 'single_elimination',
      seedingEnabled: true,
    } as unknown as Omit<Category, 'id' | 'tournamentId' | 'createdAt' | 'updatedAt'>);

  it('creates a tournament through the store and reads it back from the server', async () => {
    const id = await createTournament('Store Open');
    const store = tournamentsModule.useTournamentStore();
    setActivePinia(createPinia());
    const fresh = tournamentsModule.useTournamentStore();
    await fresh.fetchTournament(id);
    expect(fresh.currentTournament?.id).toBe(id);
    expect(fresh.currentTournament?.name).toBe('Store Open');
    expect(fresh.currentTournament?.orgId).toBe(orgId);
    expect(store.tournaments.map((t) => t.id)).toContain(id);

    const stored = (await h.scanTable()).filter((item) => String(item.PK).includes(id));
    expect(stored.length).toBeGreaterThan(0);
  });

  it('adds a category, a player and a registration, then checks it in', async () => {
    const tournamentId = await createTournament('Check-in Open');
    const categoryId = await addCategory(tournamentId);
    const registrations = registrationsModule.useRegistrationStore();
    const playerId = await registrations.addPlayer(tournamentId, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: `${h.prefix}-ada@example.com`,
    } as unknown as Omit<Player, 'id' | 'createdAt' | 'updatedAt'>);
    const registrationId = await registrations.createRegistration(tournamentId, {
      tournamentId,
      categoryId,
      participantType: 'player',
      playerId,
      status: 'approved',
      paymentStatus: 'unpaid',
    } as unknown as Omit<Registration, 'id' | 'registeredAt' | 'approvedAt' | 'approvedBy'>);

    await registrations.checkInRegistration(tournamentId, registrationId);

    setActivePinia(createPinia());
    const fresh = registrationsModule.useRegistrationStore();
    await fresh.fetchRegistrations(tournamentId);
    const registration = fresh.registrations.find((r) => r.id === registrationId);
    expect(registration?.categoryId).toBe(categoryId);
    expect(registration?.playerId).toBe(playerId);
    expect(registration?.status).toBe('checked_in');
  });

  it('surfaces a server authz denial as a typed ApiError', async () => {
    const tournamentId = await createTournament('Locked Open');
    currentToken = stranger.token;
    const failure = await addCategory(tournamentId).then(
      () => null,
      (err: unknown) => err,
    );
    expect(apiModule.isApiError(failure)).toBe(true);
    expect(apiModule.isApiErrorWith(failure, { status: 403 })).toBe(true);
  });

  it('rejects anonymous writes with 401', async () => {
    currentToken = null;
    const failure = await createTournament('Anonymous Open').then(
      () => null,
      (err: unknown) => err,
    );
    expect(apiModule.isApiErrorWith(failure, { status: 401 })).toBe(true);
  });
});
