import { describe, expectTypeOf, it } from 'vitest';
import type { OperationName, Schema, operations, paths } from '../src';

describe('@courtmastr/api-types', () => {
  it('exposes paths keyed by the contract routes', () => {
    expectTypeOf<keyof paths>().toExtend<string>();
    expectTypeOf<'/tournaments/{tournamentId}/matches/{matchId}/points'>().toExtend<keyof paths>();
  });

  it('types operations, request bodies and named schemas', () => {
    expectTypeOf<'scorePoint'>().toExtend<OperationName>();
    type ScorePointBody = operations['scorePoint']['requestBody']['content']['application/json'];
    expectTypeOf<ScorePointBody>().toEqualTypeOf<Schema<'PointRequest'>>();
    expectTypeOf<Schema<'Id'>>().toEqualTypeOf<string>();
  });

  it('carries the path parameters of each route', () => {
    type Params = paths['/tournaments/{tournamentId}']['get']['parameters']['path'];
    expectTypeOf<Params>().toEqualTypeOf<{ tournamentId: string }>();
  });
});
