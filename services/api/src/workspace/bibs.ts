// Bibs per person (competition core, slice 2a): one bib per person per tournament, the same in every division.
// `TOURN#t / BIB#n` names the person holding bib n and `TOURN#t / PERSONBIB#p` is the reverse; both are created only
// if absent, in one transaction, so two desks issuing a bib at once get exactly one winner. "Next free" is decided on
// the server (domain claimBib); a lost race re-reads and decides again.
import { claimBib, type BibBook } from '@courtmastr/domain';
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { RegistrationRecord } from '../data/repositories';
import type { TournamentRecord } from '../data/repositories/tournaments';
import { TransactionConflictError, transaction, type Transaction } from '../data/transaction';
import { ApiError, errors } from '../http/problem';
import { withScopeRetry } from '../matches/bracket-session';
import { personsOfPlayers, type Person } from './persons';

type Issue = Schema<'ConsistencyReport'>['issues'][number];

/** The tournament's bibs (both directions), read consistently. */
export const bibBook = async (ctx: RequestContext, tournamentId: string): Promise<BibBook> => {
  const [numbers, persons] = await Promise.all(
    [keys.bibPrefix, keys.personBibPrefix].map((prefix) =>
      ctx.deps.table.queryAll({
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': prefix },
        ConsistentRead: true,
      }),
    ),
  );
  return {
    byNumber: Object.fromEntries(numbers.map((i) => [Number(i.bib), String(i.personId)])),
    byPerson: Object.fromEntries(persons.map((i) => [String(i.personId), Number(i.bib)])),
  };
};

const taken = (bib: number, nextFree: number): ApiError =>
  new ApiError(409, 'BIB_TAKEN', { detail: `Bib ${bib} belongs to someone else; ${nextFree} is free.`, extensions: { nextFree } });

const addClaim = (tx: Transaction, tournamentId: string, person: Person, bib: number, now: string): void => {
  tx.put({ ...keys.bib(tournamentId, bib), type: 'Bib', tournamentId, bib, personId: person.personId, playerId: person.playerId, updatedAt: now }, { condition: 'attribute_not_exists(PK)' });
};

/** The highest bib a key can hold (keys.bib). */
const MAX_BIB = 99999;

const noBibFree = (): ApiError => new ApiError(409, 'NO_BIB_FREE', { detail: `No bib is free up to ${MAX_BIB}; release one or start lower.` });

/** Extra writes of the bib transaction (the audit entry, the legacy registration field), given the bib written. */
type BibDecorate = (tx: Transaction, bib: number | null) => void;

const retry = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await withScopeRetry(work, 6);
  } catch (err) {
    if (err instanceof TransactionConflictError) throw errors.conflict('BIB_CHANGED', 'Bibs changed concurrently; retry.');
    throw err;
  }
};

/**
 * Gives the person a bib: the one they hold, else `bib`, else the smallest free number at or above `from`. A requested
 * number someone else holds is 409 BIB_TAKEN (with the next free number); a person who holds another number is 409
 * PERSON_HAS_BIB (change it instead).
 */
export const claimPersonBib = async (ctx: RequestContext, tournament: TournamentRecord, person: Person, request: { bib?: number; from?: number }, decorate?: BibDecorate): Promise<{ bib: number; created: boolean }> =>
  retry(async () => {
    const book = await bibBook(ctx, tournament.id);
    const decision = claimBib(book, person.personId, request.bib, request.from ?? 1);
    if (!decision.ok) {
      if (decision.code === 'BIB_TAKEN') throw taken(request.bib as number, decision.nextFree);
      throw new ApiError(409, 'PERSON_HAS_BIB', { detail: `${person.name} already has bib ${decision.bib}; change it instead.`, extensions: { bib: decision.bib } });
    }
    if (!decision.created) return { bib: decision.bib, created: false };
    if (decision.bib > MAX_BIB) throw noBibFree();
    const now = ctx.now.toISOString();
    const tx = transaction(ctx.deps.table);
    addClaim(tx, tournament.id, person, decision.bib, now);
    tx.put({ ...keys.personBib(tournament.id, person.personId), type: 'PersonBib', tournamentId: tournament.id, personId: person.personId, bib: decision.bib, updatedAt: now }, { condition: 'attribute_not_exists(PK)' });
    decorate?.(tx, decision.bib);
    await tx.commit();
    return { bib: decision.bib, created: true };
  });

/** Moves the person to another free number (release and claim in one transaction); claims when they hold none. */
export const changePersonBib = async (ctx: RequestContext, tournament: TournamentRecord, person: Person, bib: number, decorate?: BibDecorate): Promise<{ bib: number; created: boolean }> =>
  retry(async () => {
    const book = await bibBook(ctx, tournament.id);
    const held = book.byPerson[person.personId];
    if (held === undefined) return claimPersonBib(ctx, tournament, person, { bib }, decorate);
    if (held === bib) return { bib, created: false };
    const holder = book.byNumber[bib];
    if (holder !== undefined) {
      const next = claimBib({ ...book, byPerson: {} }, '__probe__', undefined, bib);
      if (next.ok && next.bib > MAX_BIB) throw noBibFree();
      throw taken(bib, next.ok ? next.bib : bib);
    }
    const now = ctx.now.toISOString();
    const tx = transaction(ctx.deps.table);
    tx.delete(keys.bib(tournament.id, held), { condition: 'personId = :p', values: { ':p': person.personId } });
    addClaim(tx, tournament.id, person, bib, now);
    tx.update(keys.personBib(tournament.id, person.personId), 'SET bib = :new, updatedAt = :now', { condition: 'bib = :old', values: { ':new': bib, ':old': held, ':now': now } });
    decorate?.(tx, bib);
    await tx.commit();
    return { bib, created: true };
  });

/** Frees the person's bib (both items in one transaction). No bib: nothing to do. */
export const releasePersonBib = async (ctx: RequestContext, tournament: TournamentRecord, person: Person, decorate?: BibDecorate): Promise<{ bib: number | null }> =>
  retry(async () => {
    const book = await bibBook(ctx, tournament.id);
    const held = book.byPerson[person.personId];
    if (held === undefined) return { bib: null };
    const tx = transaction(ctx.deps.table);
    tx.delete(keys.bib(tournament.id, held), { condition: 'personId = :p', values: { ':p': person.personId } });
    tx.delete(keys.personBib(tournament.id, person.personId), { condition: 'bib = :old', values: { ':old': held } });
    decorate?.(tx, null);
    await tx.commit();
    return { bib: null };
  });

/** playerId -> bib for the players of `regs` (the registration views). */
export const bibsOfRegistrations = async (ctx: RequestContext, tournamentId: string, regs: readonly Pick<RegistrationRecord, 'playerId' | 'partnerPlayerId'>[]): Promise<Map<string, number>> => {
  const players = regs.flatMap((r) => [r.playerId, r.partnerPlayerId].filter((p): p is string => Boolean(p)));
  if (players.length === 0) return new Map();
  const [book, persons] = await Promise.all([bibBook(ctx, tournamentId), personsOfPlayers(ctx, tournamentId, players)]);
  const out = new Map<string, number>();
  for (const [playerId, person] of persons) {
    const bib = book.byPerson[person.personId];
    if (bib !== undefined) out.set(playerId, bib);
  }
  return out;
};

/** Removes the legacy registration bib (R4: the person's bib is the only authority). */
const dropRegistrationBib = (tx: Transaction, reg: RegistrationRecord): void => {
  tx.update(keys.registration(reg.tournamentId, reg.id), 'REMOVE bibNumber', { condition: 'attribute_exists(PK)' });
};

/**
 * Transition (slice 2a, R4): a bib stored on a registration (its first player's) becomes that person's bib when the
 * person has none and the number is free, and the registration field is removed in the same transaction. Conflicts
 * (the number is someone else's, or the person holds another) are reported and keep the field for the organizer.
 */
export const repairBibs = async (ctx: RequestContext, tournament: TournamentRecord, repair: boolean): Promise<Issue[]> => {
  const regs = (await ctx.deps.repos.registrations.list(tournament.id)).filter((r) => typeof r.bibNumber === 'number' && r.bibNumber > 0);
  if (regs.length === 0) return [];
  const [book, persons] = await Promise.all([bibBook(ctx, tournament.id), personsOfPlayers(ctx, tournament.id, regs.map((r) => r.playerId))]);
  const issues: Issue[] = [];
  for (const reg of regs) {
    const person = persons.get(reg.playerId);
    const bib = reg.bibNumber as number;
    if (!person) continue;
    const issue: Issue = { matchId: reg.id, code: 'LEGACY_BIB', detail: `Bib ${bib} of ${person.name} is on the registration, not the person.`, fixed: false };
    if (book.byPerson[person.personId] === bib) {
      // Already the person's: only the legacy field is left.
      if (repair) {
        const tx = transaction(ctx.deps.table);
        dropRegistrationBib(tx, reg);
        await tx.commit();
      }
      issues.push({ ...issue, fixed: repair });
      continue;
    }
    if (book.byPerson[person.personId] !== undefined || (book.byNumber[bib] !== undefined && book.byNumber[bib] !== person.personId)) {
      issues.push({ matchId: reg.id, code: 'BIB_CONFLICT', detail: `Registration bib ${bib} of ${person.name} conflicts with the person bibs; set it by hand.`, fixed: false });
      continue;
    }
    if (!repair) {
      issues.push(issue);
      continue;
    }
    try {
      const result = await claimPersonBib(ctx, tournament, person, { bib }, (tx) => dropRegistrationBib(tx, reg));
      book.byPerson[person.personId] = result.bib;
      book.byNumber[result.bib] = person.personId;
      issues.push({ ...issue, fixed: true });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      issues.push({ ...issue, detail: `${issue.detail} ${err.detail ?? err.code}` });
    }
  }
  return issues;
};
