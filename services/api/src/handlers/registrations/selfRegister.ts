// POST /tournaments/{tournamentId}/self-registrations (O19: sign-in required). The registrant is the caller's own
// global player (linked, or created from their verified email); status is server-set from requireApproval
// (SEC-12); a SELFREG claim per category and player makes a double registration impossible, even concurrently.
// The claim passes to a new registration once its registration is withdrawn, rejected or deleted.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { RegistrationRecord, TournamentPlayerRecord } from '../../data/repositories';
import { rosterItem } from '../../data/repositories/workspace';
import type { Transaction } from '../../data/transaction';
import { body, callerUserId, json, userPrincipal, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadCategory, loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { normalizeEmailAddress, tournamentAudit } from '../../workspace/common';
import { findOrCreateGlobalPlayer, profileItem, unclaimedGlobalPlayer } from '../../workspace/global-players';
import { registrationView } from '../../workspace/registrations';
import { assertNotLeagueCategory } from '../../workspace/registrations';

const OPEN_STATES = new Set(['REG_OPEN']);
/** Registration states that no longer hold the player's self-registration claim in the category (B-06). */
const RELEASED_STATES = new Set(['withdrawn', 'rejected']);

export default defineHandler('selfRegister', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'SelfRegistrationCreate'>>(ctx);
  const userId = callerUserId(ctx);
  const email = userPrincipal(ctx).email;
  if (!email) throw errors.forbidden('EMAIL_NOT_VERIFIED', 'Self-registration needs a verified email on your account.');
  const tournament = await loadTournament(ctx, tournamentId);
  if (tournament.archived || tournament.settings.allowSelfRegistration !== true || !OPEN_STATES.has(tournament.state)) {
    throw errors.conflict('REGISTRATION_CLOSED', 'The tournament is not accepting self-registrations.');
  }
  if (tournament.registrationDeadline && ctx.now.toISOString() > tournament.registrationDeadline) throw errors.conflict('REGISTRATION_CLOSED', 'The registration deadline has passed.');
  const category = await loadCategory(ctx, tournamentId, input.categoryId);
  assertNotLeagueCategory(category);
  const doubles = category.type !== 'singles';
  if (doubles && !input.partner) throw errors.unprocessable('PARTNER_REQUIRED', 'This category needs a partner.');
  if (!doubles && input.partner) throw errors.unprocessable('PARTNER_NOT_ALLOWED', 'Singles categories take no partner.');

  // The caller's identity: their linked global player, or one created from their verified email.
  const profile = await ctx.deps.repos.users.getProfile(userId);
  const [firstName, ...rest] = (profile?.user.displayName ?? email.split('@')[0]).trim().split(/\s+/);
  const { player: global } = await findOrCreateGlobalPlayer(ctx, { firstName: (firstName || 'Player').slice(0, 80), lastName: (rest.join(' ') || '-').slice(0, 80), email, userId }, userId);
  if (global.userId !== userId) {
    throw errors.conflict('PLAYER_CLAIM_REQUIRED', `A player with your email exists; claim it first (POST /players/${global.id}/claim).`);
  }

  const now = ctx.now.toISOString();
  const roster = await ctx.deps.repos.players.list(tournamentId);
  const existing = roster.find((p) => p.globalPlayerId === global.id || p.userId === userId);
  const writes: ((tx: Transaction) => void)[] = [];
  const me: TournamentPlayerRecord = existing ?? {
    id: ctx.deps.ids.next(),
    tournamentId,
    firstName: global.firstName,
    lastName: global.lastName,
    globalPlayerId: global.id,
    userId,
    createdAt: now,
    updatedAt: now,
  };
  if (!existing) {
    writes.push((tx) => tx.put(rosterItem(me), { condition: 'attribute_not_exists(PK)' }));
    writes.push((tx) => tx.put({ ...keys.playerContact(tournamentId, me.id), type: 'TournamentPlayerContact', email: normalizeEmailAddress(email) }));
    writes.push((tx) => tx.put({ ...keys.userTournamentPlayer(userId, tournamentId, me.id), type: 'UserTournamentPlayer', userId, tournamentId, playerId: me.id, linkedAt: now }));
  }
  let partnerId: string | undefined;
  if (input.partner) {
    const id = ctx.deps.ids.next();
    partnerId = id;
    const partner = input.partner;
    // Every roster entry is a person (slice 2a). The partner's email is the registrant's word, so it claims nothing.
    // The person is created in the registration's transaction, after its checks (M2), and is not the org's own sync.
    const partnerPerson = unclaimedGlobalPlayer(ctx, { firstName: partner.firstName, lastName: partner.lastName }, userId);
    writes.push((tx) => tx.put(profileItem(partnerPerson), { condition: 'attribute_not_exists(PK)' }));
    writes.push((tx) => tx.put({ ...keys.player(tournamentId, id), type: 'TournamentPlayer', id, tournamentId, firstName: partner.firstName, lastName: partner.lastName, globalPlayerId: partnerPerson.id, userId: null, createdAt: now, updatedAt: now }));
    const contact = { ...(partner.email ? { email: normalizeEmailAddress(partner.email) } : {}), ...(partner.phone ? { phone: partner.phone } : {}) };
    if (Object.keys(contact).length > 0) writes.push((tx) => tx.put({ ...keys.playerContact(tournamentId, id), type: 'TournamentPlayerContact', ...contact }));
  }
  const record: RegistrationRecord = {
    id: ctx.deps.ids.next(),
    tournamentId,
    categoryId: category.id,
    participantType: doubles ? 'team' : 'player',
    playerId: me.id,
    ...(partnerId ? { partnerPlayerId: partnerId } : {}),
    ...(input.teamName ? { teamName: input.teamName } : {}),
    status: tournament.settings.requireApproval === true ? 'pending' : 'approved',
    paymentStatus: 'unpaid',
    registeredBy: userId,
    selfRegistered: true,
    registeredAt: now,
    createdAt: now,
    ver: 1,
  };
  // B-06: a claim whose registration was withdrawn, rejected or deleted is taken over, atomically: the claim must
  // still point at that registration, and the registration must be unchanged (same version) or still gone.
  const alreadyRegistered = (): Error => errors.conflict('ALREADY_REGISTERED', 'You are already registered in this category.');
  const claimKey = { PK: keys.tournamentPartition(tournamentId), SK: `SELFREG#${category.id}#${global.id}` };
  const claim = await ctx.deps.table.get(claimKey, { consistent: true });
  const claimedId = typeof claim?.registrationId === 'string' ? claim.registrationId : null;
  if (claim && !claimedId) throw alreadyRegistered();
  const claimed = claimedId ? await ctx.deps.repos.registrations.get(tournamentId, claimedId) : null;
  if (claimed && !RELEASED_STATES.has(claimed.status)) throw alreadyRegistered();
  writes.push((tx) => tx.put(
    { ...claimKey, type: 'SelfRegistrationClaim', registrationId: record.id, userId, createdAt: now },
    claimedId ? { condition: '#reg = :prev', names: { '#reg': 'registrationId' }, values: { ':prev': claimedId } } : { condition: 'attribute_not_exists(PK)' },
    alreadyRegistered,
  ));
  if (claimedId) {
    writes.push((tx) => tx.conditionCheck(
      keys.registration(tournamentId, claimedId),
      claimed ? { condition: '#ver = :ver', names: { '#ver': 'ver' }, values: { ':ver': claimed.ver } } : { condition: 'attribute_not_exists(PK)' },
      alreadyRegistered,
    ));
  }
  writes.push((tx) => tx.put(tournamentAudit(ctx, tournamentId, { action: 'registration_create', entityType: 'registration', entityId: record.id, description: `Self-registration in ${category.name}` })));
  const response = json(201, registrationView(record, null), { etag: etag(record.ver), location: `/v1/tournaments/${tournamentId}/registrations/${record.id}` });
  writes.push(withIdempotency(ctx, response));
  await ctx.deps.repos.registrations.create(record, (tx) => writes.forEach((write) => write(tx)));
  return response;
});
