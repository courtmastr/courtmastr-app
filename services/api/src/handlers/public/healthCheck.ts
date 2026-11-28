// GET /public/health: liveness only (no table reads).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';

export default defineHandler('healthCheck', async (ctx) => json(200, { status: 'ok', time: ctx.now.toISOString() }, { 'cache-control': 'public, max-age=10' }));
