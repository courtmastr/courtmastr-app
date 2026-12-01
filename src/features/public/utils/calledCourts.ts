// Next-up board (spec 02 section 4.5): courts with a match called to them, as "Report to Court N" cards.
import type { PublicCourt } from '@/stores/publicTournament';
import { sideName } from '@/features/public/utils/publicMatch';

export interface CalledCourtCard {
  courtId: string;
  courtName: string;
  side1: string;
  side2: string;
  categoryName: string | null;
  calledAt: Date | null;
}

const dateOf = (value: string | null | undefined): Date | null => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** One card per court with an on-deck match, in court order. */
export const calledCourtCards = (courts: readonly PublicCourt[]): CalledCourtCard[] =>
  [...courts]
    .filter((c) => Boolean(c.onDeckMatch))
    .sort((a, b) => (a.number ?? 0) - (b.number ?? 0) || a.name.localeCompare(b.name))
    .map((c) => ({
      courtId: c.id,
      courtName: c.name,
      side1: sideName(c.onDeckMatch?.player1),
      side2: sideName(c.onDeckMatch?.player2),
      categoryName: c.onDeckMatch?.categoryName ?? null,
      calledAt: dateOf(c.calledAt ?? null),
    }));

/** "Called just now", "Called 1 min ago", "Called 12 min ago". */
export const calledAgoLabel = (calledAt: Date | null, now: number): string => {
  if (!calledAt) return 'Called';
  const minutes = Math.max(0, Math.floor((now - calledAt.getTime()) / 60_000));
  if (minutes === 0) return 'Called just now';
  return `Called ${minutes} min ago`;
};

/** Wall clock, HH:mm (24-hour), in the device zone: the screen sits at the venue. */
export const wallClock = (now: number): string =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(now));
