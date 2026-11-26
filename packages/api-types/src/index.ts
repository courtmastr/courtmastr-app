export type { components, operations, paths } from './openapi.gen';

import type { components, operations } from './openapi.gen';

/** A named schema from `components.schemas`, e.g. `Schema<'Match'>`. */
export type Schema<Name extends keyof components['schemas']> = components['schemas'][Name];

/** The operationIds of the contract. */
export type OperationName = keyof operations;
