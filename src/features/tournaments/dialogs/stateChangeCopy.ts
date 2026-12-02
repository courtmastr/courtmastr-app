import type { TournamentLifecycleState } from '@/types';

/** Matches still to play when a tournament is completed. */
export interface OutstandingMatchCounts {
  /** Matches on court now (in progress). */
  onCourt: number;
  /** Matches not started yet. */
  notPlayed: number;
  /** All matches of the tournament. */
  total: number;
}

export interface StateChangeCopy {
  title: string;
  body: string;
  confirmLabel: string;
  confirmColor: 'primary' | 'error';
  /** The organizer must tick "I understand unfinished matches will have no result" first. */
  requiresAcknowledgement: boolean;
}

/** True for the move that reopens a completed tournament (PD-1). */
export const isReopenTransition = (
  from: TournamentLifecycleState,
  to: TournamentLifecycleState,
): boolean => from === 'COMPLETED' && to === 'LIVE';

export const hasOutstandingMatches = (counts: OutstandingMatchCounts | null | undefined): boolean =>
  !!counts && counts.onCourt + counts.notPlayed > 0;

interface MatchLike {
  status: string;
}

/** Counts unfinished matches the way Match Control does: in_progress is on court; completed, walkover and cancelled are done. */
export const countOutstandingMatches = (matches: readonly MatchLike[]): OutstandingMatchCounts => {
  let onCourt = 0;
  let notPlayed = 0;
  for (const match of matches) {
    if (match.status === 'in_progress') onCourt += 1;
    else if (match.status !== 'completed' && match.status !== 'walkover' && match.status !== 'cancelled') notPlayed += 1;
  }
  return { onCourt, notPlayed, total: matches.length };
};

/**
 * Progress over the matches still meant to be played (QA-10): a cancelled match (an unneeded reset final, a placeholder
 * behind a bye) leaves the total, so a finished event shows every match done, as the completion dialog says.
 */
export const matchProgress = (matches: readonly MatchLike[]): { done: number; total: number; percent: number } => {
  const live = matches.filter((m) => m.status !== 'cancelled');
  const done = live.filter((m) => m.status === 'completed' || m.status === 'walkover').length;
  return { done, total: live.length, percent: live.length > 0 ? Math.round((done / live.length) * 100) : 0 };
};

/**
 * Dialog copy for one lifecycle step (design review item 1). `counts` is only read for LIVE -> COMPLETED; when the
 * counts are unknown (still loading or failed) the completion asks for the acknowledgement anyway.
 */
export const getStateChangeCopy = (
  from: TournamentLifecycleState,
  to: TournamentLifecycleState,
  counts?: OutstandingMatchCounts | null,
): StateChangeCopy => {
  const plain = (title: string, body: string, confirmLabel: string): StateChangeCopy => ({
    title,
    body,
    confirmLabel,
    confirmColor: 'primary',
    requiresAcknowledgement: false,
  });

  if (isReopenTransition(from, to)) {
    return plain(
      'Reopen this tournament?',
      'The tournament goes back to Live. Scoring opens again and the public page shows it as live.',
      'Reopen tournament',
    );
  }

  switch (to) {
    case 'REG_OPEN':
      return plain('Open registration?', 'Players can register from the public page and the registration link.', 'Open registration');
    case 'REG_CLOSED':
      return plain('Close registration?', 'New entries stop. You can still add players yourself.', 'Close registration');
    case 'SEEDING':
      return plain('Start seeding?', 'Entries are fixed for the draw.', 'Start seeding');
    case 'BRACKET_GENERATED':
      // The review groups this step with the lock, but nothing is locked yet; say what actually happens.
      return plain(
        'Finish seeding?',
        'Seeds are set for the draw. You can still adjust the bracket before you lock it.',
        'Finish seeding',
      );
    case 'BRACKET_LOCKED':
      return plain(
        'Lock the draw?',
        'Brackets can no longer be regenerated without an emergency unlock.',
        'Lock the draw',
      );
    case 'LIVE':
      return plain('Start the tournament?', 'Scoring opens and the public page shows the event as live.', 'Start tournament');
    case 'COMPLETED':
      if (counts && !hasOutstandingMatches(counts)) {
        return plain(
          'Complete the tournament?',
          `All ${counts.total} matches are finished. Results become final and scoring closes.`,
          'Complete tournament',
        );
      }
      return {
        title: 'Complete with matches unfinished?',
        body: 'Results become final and scoring closes.',
        confirmLabel: 'Complete anyway',
        confirmColor: 'error',
        requiresAcknowledgement: true,
      };
    default:
      return plain('Change the tournament state?', 'The tournament moves to the next step.', 'Confirm');
  }
};
