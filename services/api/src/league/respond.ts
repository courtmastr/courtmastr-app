// Shared by the league session handlers (spec 05): the response a session write returns, built inside its transaction.
import type { RequestContext } from '../context';
import type { ApiResponse } from '../http/types';
import { json, withIdempotency } from '../handler-support';
import type { Transaction } from '../data/transaction';
import { sessionToApi, type LeagueSessionRecord } from './session';
import { etag } from '../middleware/conditional';

/** A `respond` for the session writes: the response is made from the session the write stores, and recorded with it. */
export const sessionResponder = (ctx: RequestContext, status: 200 | 201 = 200): { respond: (s: LeagueSessionRecord) => (tx: Transaction) => void; response: () => ApiResponse } => {
  let response: ApiResponse | undefined;
  return {
    respond: (s) => {
      response = json(status, sessionToApi(s), { etag: etag(s.ver), ...(status === 201 ? { location: `/v1/tournaments/${s.tournamentId}/league-sessions/${s.id}` } : {}) });
      return withIdempotency(ctx, response);
    },
    response: () => response as ApiResponse,
  };
};
