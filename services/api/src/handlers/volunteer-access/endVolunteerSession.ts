// DELETE /volunteer-sessions/current: signs the device out. The VSESS item is deleted, so the token stops verifying.
import { defineHandler } from '../../context';
import { volunteerPrincipal } from '../../handler-support';
import { errors } from '../../http/problem';

export default defineHandler('endVolunteerSession', async (ctx) => {
  const ended = await ctx.deps.volunteerSessions.end(volunteerPrincipal(ctx));
  if (!ended) throw errors.conflict('SESSION_ALREADY_ENDED', 'This volunteer session has already ended.');
  return { status: 204 };
});
