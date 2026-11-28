// Small glue between the bracket/match services and the handlers.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import type { Transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import type { ApiResponse } from '../http/types';
import { etag } from '../middleware/conditional';
import type { MatchTarget } from './commands';

type Bracket = Schema<'Bracket'>;

/**
 * The response of a bracket command is only known inside the service's commit (the projected bracket), but the
 * idempotency record must hold exactly that response, so the service calls `respond` and the handler returns it.
 */
export const bracketResponder = (
  ctx: RequestContext,
  status: number,
): { respond: (bracket: Bracket) => (tx: Transaction) => void; response: () => ApiResponse } => {
  let built: ApiResponse | null = null;
  return {
    respond: (bracket) => {
      built = json(status, bracket, { etag: etag(bracket.version ?? 0) });
      return withIdempotency(ctx, built);
    },
    response: () => {
      if (!built) throw new Error('The bracket service committed without building a response');
      return built;
    },
  };
};

/** 204 No Content for deletes; the idempotency record stores the same empty response. */
export const noContent = (ctx: RequestContext): { respond: (tx: Transaction) => void; response: ApiResponse } => {
  const response: ApiResponse = { status: 204 };
  return { respond: withIdempotency(ctx, response), response };
};

export const matchTarget = (ctx: RequestContext): MatchTarget => ({
  tournamentId: ctx.request.pathParams.tournamentId,
  matchId: ctx.request.pathParams.matchId,
});
