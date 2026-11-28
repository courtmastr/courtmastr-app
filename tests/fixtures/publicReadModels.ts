// In-memory stand-in for src/services/publicReadModels.ts. Tests set `publicFixtures`, then mock the module with
//   vi.mock('@/services/publicReadModels', async () => (await import('@tests/fixtures/publicReadModels')).publicReadModelsModule);
// and mount the view with a real Pinia, so the real usePublicTournamentStore polls these fixtures.
import { vi } from 'vitest';
import type {
  PublicAnnouncement,
  PublicBracket,
  PublicChampions,
  PublicCourtBoard,
  PublicMatch,
  PublicParticipantPage,
  PublicParticipantSchedule,
  PublicSchedule,
  PublicStandings,
  PublicTournament,
  PublicTournamentSnapshot,
  ReadModelResult,
} from '@/services/publicReadModels';

export interface PublicFixtures {
  tournament: PublicTournament | null;
  /** Legacy tournamentId → slug (the public/tid alias objects). */
  aliases: Record<string, string>;
  schedule: PublicSchedule | null;
  live: PublicMatch[];
  courts: PublicCourtBoard['courts'];
  participants: PublicParticipantPage['items'];
  participantSchedules: Record<string, PublicParticipantSchedule>;
  champions: PublicChampions | null;
  announcements: PublicAnnouncement[];
  snapshot: PublicTournamentSnapshot | null;
  matches: Record<string, PublicMatch>;
  /** Keyed by `${categoryId}|${levelId ?? ''}`. */
  brackets: Record<string, PublicBracket>;
  standings: Record<string, PublicStandings>;
}

const empty = (): PublicFixtures => ({
  tournament: null,
  aliases: {},
  schedule: null,
  live: [],
  courts: [],
  participants: [],
  participantSchedules: {},
  champions: null,
  announcements: [],
  snapshot: null,
  matches: {},
  brackets: {},
  standings: {},
});

export const publicFixtures: PublicFixtures = empty();

export const resetPublicFixtures = (): void => {
  Object.assign(publicFixtures, empty());
};

const answer = <T>(data: T | null | undefined): Promise<ReadModelResult<T>> =>
  Promise.resolve(data === null || data === undefined ? { kind: 'missing' } : { kind: 'fresh', data, etag: null });

const forSlug = <T>(slug: string, data: () => T | null | undefined): Promise<ReadModelResult<T>> =>
  answer(publicFixtures.tournament && publicFixtures.tournament.slug === slug ? data() : null);

export const makePublicTournament = (overrides: Partial<PublicTournament> = {}): PublicTournament => ({
  id: 't1',
  slug: 'spring-open',
  name: 'Spring Open',
  status: 'active',
  startDate: '2026-03-01T09:00:00.000Z',
  endDate: '2026-03-02T18:00:00.000Z',
  categories: [{ id: 'cat-1', name: "Men's Singles", format: 'single_elimination' }],
  ...overrides,
});

export const makePublicMatch = (overrides: Partial<PublicMatch> = {}): PublicMatch => ({
  id: 'm1',
  player1: 'Alex Kim',
  player2: 'Blake Lee',
  status: 'upcoming',
  categoryId: 'cat-1',
  categoryName: "Men's Singles",
  games: [],
  ...overrides,
});

export const publicReadModelsModule = {
  fetchPublicTournament: vi.fn((slug: string) => answer(publicFixtures.tournament?.slug === slug ? publicFixtures.tournament : null)),
  fetchPublicSchedule: vi.fn((slug: string) => forSlug(slug, () => publicFixtures.schedule ?? {
    tournamentId: publicFixtures.tournament?.id ?? '',
    items: [],
    nextCursor: null,
  })),
  fetchPublicLive: vi.fn((slug: string) => forSlug(slug, () => ({ items: publicFixtures.live }))),
  fetchPublicCourts: vi.fn((slug: string) => forSlug(slug, () => ({ courts: publicFixtures.courts }))),
  fetchPublicParticipants: vi.fn((slug: string) => forSlug(slug, () => ({
    items: publicFixtures.participants,
    nextCursor: null,
  } as PublicParticipantPage))),
  fetchPublicParticipantSchedule: vi.fn((slug: string, registrationId: string) =>
    forSlug(slug, () => publicFixtures.participantSchedules[registrationId])),
  fetchPublicChampions: vi.fn((slug: string) => forSlug(slug, () => publicFixtures.champions)),
  fetchPublicAnnouncements: vi.fn((slug: string) => forSlug(slug, () => ({ items: publicFixtures.announcements }))),
  fetchPublicMatch: vi.fn((slug: string, matchId: string) => forSlug(slug, () => publicFixtures.matches[matchId])),
  fetchPublicSnapshot: vi.fn((slug: string) => forSlug(slug, () => publicFixtures.snapshot)),
  fetchPublicBracket: vi.fn((slug: string, categoryId: string, levelId?: string | null) =>
    forSlug(slug, () => publicFixtures.brackets[`${categoryId}|${levelId ?? ''}`])),
  fetchPublicStandings: vi.fn((slug: string, categoryId: string, levelId?: string | null) =>
    forSlug(slug, () => publicFixtures.standings[`${categoryId}|${levelId ?? ''}`])),
  createPublicLiveTicket: vi.fn(() => Promise.reject(new Error('live tickets are off in tests'))),
  looksLikeSlug: (value: string): boolean => /^[a-z0-9][a-z0-9-]{0,62}$/.test(value),
  resolveSlugForTournamentId: vi.fn((id: string) => Promise.resolve(publicFixtures.aliases[id] ?? null)),
};
