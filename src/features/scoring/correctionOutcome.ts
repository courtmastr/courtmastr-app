// What a result correction (or reset) answered, as the dialog's next state (spec 04, section 4b). Pure: it maps an
// API answer or problem to a state; the store sends the request and the dialog renders the state.
import { isApiError, type Schema } from '@/services/api';

export type AffectedMatch = Schema<'AffectedMatch'>;
export type AffectedDraw = Schema<'AffectedDraw'>;
export type CorrectionChoice = Schema<'CorrectionChoice'>;
export type ResultRevision = Schema<'ResultRevision'>;

export type CorrectionOutcome =
  | { readonly kind: 'saved'; readonly redrawIds: readonly string[] }
  /** 412: someone else changed the result. Never resubmitted by itself. */
  | { readonly kind: 'stale'; readonly currentRevision: number | null; readonly current: ResultRevision | null }
  /** DOWNSTREAM_STARTED: list the started matches; the organizer confirms exactly this list. */
  | { readonly kind: 'confirm'; readonly affected: readonly AffectedMatch[] }
  /** RESULTS_USED: reopen and redraw, or record and keep the draw. LATER_STAGE_STARTED disables the redraw. */
  | { readonly kind: 'choose'; readonly draws: readonly AffectedDraw[]; readonly redrawBlocked: string | null }
  /** Anything else: shown as an error message, the input is kept. */
  | { readonly kind: 'failed'; readonly message: string };

const asList = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/**
 * The state after a refused correction. `previous` is the state shown when it was sent: a LATER_STAGE_STARTED
 * answer to "reopen and redraw" keeps the draws it listed.
 */
export const outcomeOfError = (err: unknown, previous?: CorrectionOutcome): CorrectionOutcome => {
  if (!isApiError(err)) return { kind: 'failed', message: err instanceof Error && err.message ? err.message : 'Not saved. Please try again.' };
  const problem = err.problem;
  if (err.status === 412) {
    return {
      kind: 'stale',
      currentRevision: typeof problem?.currentRevision === 'number' ? problem.currentRevision : null,
      current: (problem?.current as ResultRevision | undefined) ?? null,
    };
  }
  if (err.code === 'DOWNSTREAM_STARTED') return { kind: 'confirm', affected: asList<AffectedMatch>(problem?.affected) };
  if (err.code === 'RESULTS_USED') return { kind: 'choose', draws: asList<AffectedDraw>(problem?.affectedDraws), redrawBlocked: null };
  if (err.code === 'LATER_STAGE_STARTED') {
    const draws = previous?.kind === 'choose' ? previous.draws : [];
    return { kind: 'choose', draws, redrawBlocked: 'A match of the later draw has been called or played, so it can no longer be redrawn.' };
  }
  return { kind: 'failed', message: err.message || 'Not saved. Please try again.' };
};

/** True when the confirmed list was refused because it changed: the dialog says "The list changed". */
export const listChanged = (previous: CorrectionOutcome | undefined, next: CorrectionOutcome): boolean =>
  previous?.kind === 'confirm' && next.kind === 'confirm';

/** "Revision 2 · 21-19, 21-17 · Score flip" for the stale banner and history rows. */
export const revisionSummary = (revision: Pick<ResultRevision, 'number' | 'kind' | 'games' | 'reason'>): string => {
  const parts = [`Revision ${revision.number}`];
  if (revision.kind === 'void') parts.push('Result withdrawn');
  else if (revision.games?.length) parts.push(revision.games.map((g) => `${g.score1}-${g.score2}`).join(', '));
  if (revision.reason) parts.push(revision.reason);
  return parts.join(' · ');
};

export const STATUS_LABELS: Readonly<Record<AffectedMatch['status'], string>> = {
  ready: 'Ready',
  called: 'Called',
  on_court: 'On court',
  in_progress: 'In progress',
  completed: 'Completed',
};
