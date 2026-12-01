// GET /me/league-sessions: the caller's league sessions (spec 05 5c player view): in the lineup, standby or late.
import { defineHandler } from '../../context';
import { callerUserId, json } from '../../handler-support';
import { listMyLeagueSessions } from '../../league/my-sessions';

export default defineHandler('listMyLeagueSessions', async (ctx) =>
  json(200, { items: await listMyLeagueSessions(ctx, callerUserId(ctx)) }, { 'cache-control': 'private, no-store' }),
);
