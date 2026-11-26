// Registration ordering for bracket generation (seeded first, then a shuffle; pool seeding methods).
// Ported from functions/src/bracketHelpers.ts (sortRegistrationsBySeed, orderRegistrationsForPool) for the
// server-side generator (ADR-001 E6). Randomness is injected so a request's rngSeed reproduces the draw.
import { SeededRng } from '../pools/poolAssignment';

export type PoolSeedingMethod = 'serpentine' | 'random_in_tiers' | 'fully_random';

export interface SeedableRegistration {
  id: string;
  seed?: number | null;
}

/** Turns an arbitrary string (the request's rngSeed) into a 32-bit seed (FNV-1a). */
export function rngSeedFromString(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Seeded registrations ascending by seed (ties by id), then the unseeded ones shuffled with `rng`. */
export function sortRegistrationsBySeed<T extends SeedableRegistration>(registrations: T[], rng: SeededRng): T[] {
  const seeded = registrations
    .filter((r) => r.seed !== undefined && r.seed !== null)
    .sort((a, b) => (a.seed ?? 0) - (b.seed ?? 0) || a.id.localeCompare(b.id));
  const unseeded = registrations
    .filter((r) => r.seed === undefined || r.seed === null)
    .sort((a, b) => a.id.localeCompare(b.id));
  return [...seeded, ...rng.shuffle(unseeded)];
}

/**
 * Orders ranked registrations for pool play. The pool stage itself always uses brackets-manager's
 * `groups.effort_balanced` ordering, which deals participants into pools in serpentine order.
 */
export function orderRegistrationsForPool<T>(sortedByRank: T[], method: PoolSeedingMethod, numPools: number, rng: SeededRng): T[] {
  if (method === 'fully_random') return rng.shuffle(sortedByRank);
  if (method === 'random_in_tiers') {
    const tierSize = Math.max(1, numPools);
    const tiered: T[] = [];
    for (let i = 0; i < sortedByRank.length; i += tierSize) tiered.push(...rng.shuffle(sortedByRank.slice(i, i + tierSize)));
    return tiered;
  }
  return [...sortedByRank];
}
