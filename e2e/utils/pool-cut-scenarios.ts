// Pool cut scenarios on the local API stack (E8 part 2): seeded through the API by api-scenarios.ts.
import { readQualifiedRegistrationIds, seedPoolCutScenario, type PoolCutScenario } from './api-scenarios';

export type { PoolCutScenario };
export { readQualifiedRegistrationIds, seedPoolCutScenario };

/** A separate tournament for the test that generates the elimination bracket. */
export const seedPoolCutGenerateScenario = (): Promise<PoolCutScenario> => seedPoolCutScenario();
