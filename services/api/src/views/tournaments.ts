// Tournament defaults and helpers shared by the tournament handlers.
import { DEFAULT_RANKING_PRESET, DEFAULT_RANKING_PROGRESSION } from '@courtmastr/domain';
import { randomBytes } from 'node:crypto';

/** Defaults of the current create wizard (src/features/tournaments/views/TournamentCreateView.vue). */
export const DEFAULT_TOURNAMENT_SETTINGS: Readonly<Record<string, unknown>> = {
  minRestTimeMinutes: 15,
  matchDurationMinutes: 30,
  allowSelfRegistration: true,
  requireApproval: true,
  gamesPerMatch: 3,
  pointsToWin: 21,
  mustWinBy: 2,
  maxPoints: 30,
  rankingPresetDefault: DEFAULT_RANKING_PRESET,
  progressionModeDefault: DEFAULT_RANKING_PROGRESSION,
};

/** A slug matching the Slug pattern, derived from a name. */
export const slugify = (name: string, maxLength = 58): string => {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return slug.length > 0 ? slug : 'tournament';
};

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
export const slugSuffix = (): string => [...randomBytes(4)].map((b) => ALPHABET[b % ALPHABET.length]).join('');

export const datesInOrder = (startDate: string, endDate: string): boolean => Date.parse(endDate) >= Date.parse(startDate);
