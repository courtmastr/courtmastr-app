// POST /matches/{m}/points (DDB 5.3): one conditional UpdateItem. The Idempotency-Key is the event id and is checked
// against the match's recent events inside that write, so no middleware idempotency record is written (hot path).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler, type Handler } from '../../context';
import { body } from '../../handler-support';
import { errors } from '../../http/problem';
import { scorePoint } from '../../matches/commands';
import { matchTarget } from '../../matches/http';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const handle: Handler = async (ctx) => {
  const eventId = ctx.request.headers['idempotency-key'] ?? '';
  if (!UUID.test(eventId)) throw errors.badRequest('VALIDATION_FAILED', 'Idempotency-Key must be a UUID.', [{ pointer: 'idempotency-key', code: 'format' }]);
  return scorePoint(ctx, matchTarget(ctx), eventId.toLowerCase(), body<Schema<'PointRequest'>>(ctx));
};

export default defineHandler('scorePoint', handle, { selfIdempotent: true });
