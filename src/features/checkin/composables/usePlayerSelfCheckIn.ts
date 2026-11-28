import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { api, call, isApiError, type Schema } from '@/services/api';
import { logger } from '@/utils/logger';

export type MyCheckIn = Schema<'MyCheckIn'>;
export type MyCheckInEntry = Schema<'MyCheckInEntry'>;

/**
 * What the signed-in player sees on /tournaments/:id/self-checkin (item 15):
 * - `loading` / `unavailable` (any failure other than "no entry"; never a raw permission message)
 * - `noEntry`: signed in, no entry in this tournament
 * - `disabled`: the organizer turned self check-in off
 * - `notOpen`: entries exist, check-in is not open for any of them
 * - `ready`: at least one entry can be checked in now
 * - `done`: every entry whose check-in is open is checked in
 */
export type PlayerCheckInState = 'loading' | 'unavailable' | 'noEntry' | 'disabled' | 'notOpen' | 'ready' | 'done';

export const playerCheckInState = (data: MyCheckIn | null, failed: boolean): PlayerCheckInState => {
  if (failed) return 'unavailable';
  if (!data) return 'loading';
  const entries = data.entries.filter((e) => e.status !== 'withdrawn' && e.status !== 'rejected');
  if (entries.length === 0) return 'noEntry';
  if (entries.every((e) => e.checkedIn)) return 'done';
  if (!data.selfCheckInEnabled) return 'disabled';
  const open = entries.filter((e) => e.checkInOpen);
  if (open.length === 0) return 'notOpen';
  return open.every((e) => e.checkedIn) ? 'done' : 'ready';
};

/** Entries the "Check in" button checks in: open, approved, not yet checked in. */
export const checkInableEntries = (data: MyCheckIn | null): MyCheckInEntry[] =>
  (data?.entries ?? []).filter((e) => e.checkInOpen && !e.checkedIn && e.status === 'approved');

export interface FirstMatch {
  readonly categoryName: string | null;
  readonly at: string | null;
}

export interface UsePlayerSelfCheckIn {
  data: Ref<MyCheckIn | null>;
  firstMatch: Ref<FirstMatch | null>;
  state: ComputedRef<PlayerCheckInState>;
  submitting: Ref<boolean>;
  submitError: Ref<string | null>;
  load: () => Promise<void>;
  checkIn: () => Promise<boolean>;
}

const SUBMIT_MESSAGES: Record<string, string> = {
  CHECK_IN_CLOSED: 'Check-in is not open for this event right now.',
  VENUE_CODE_REQUIRED: 'Self check-in is off for this tournament. See the front desk.',
  REGISTRATION_NOT_APPROVED: 'Your entry is not confirmed yet. See the front desk.',
};

export const usePlayerSelfCheckIn = (tournamentId: string): UsePlayerSelfCheckIn => {
  const data = ref<MyCheckIn | null>(null);
  const failed = ref(false);
  const firstMatch = ref<FirstMatch | null>(null);
  const submitting = ref(false);
  const submitError = ref<string | null>(null);
  const state = computed(() => playerCheckInState(data.value, failed.value));

  const loadFirstMatch = async (): Promise<void> => {
    try {
      const page = await call(api.GET('/me/matches', { params: { query: { tournamentId, status: 'upcoming', limit: 1 } } }), { toast: false });
      const next = page.items[0];
      firstMatch.value = next
        ? { categoryName: next.match.categoryName ?? null, at: next.estimatedStartAt ?? next.match.plannedStartAt ?? null }
        : null;
    } catch (err) {
      // Only the "first match" line depends on it.
      logger.warn('Could not load the first match for self check-in', err);
    }
  };

  const load = async (): Promise<void> => {
    failed.value = false;
    try {
      data.value = await call(api.GET('/me/check-in', { params: { query: { tournamentId } } }), { toast: false });
      void loadFirstMatch();
    } catch (err) {
      logger.error('Error loading self check-in entries:', err);
      if (isApiError(err) && err.status === 403) data.value = { ...(data.value ?? emptyCheckIn(tournamentId)), entries: [] };
      else failed.value = true;
    }
  };

  const checkIn = async (): Promise<boolean> => {
    const targets = checkInableEntries(data.value);
    if (targets.length === 0) return false;
    submitting.value = true;
    submitError.value = null;
    try {
      for (const entry of targets) {
        await call(
          api.POST('/tournaments/{tournamentId}/registrations/{registrationId}/self-check-in', {
            params: { path: { tournamentId, registrationId: entry.registrationId } },
            body: {},
          }),
          { toast: false },
        );
      }
      await load();
      return true;
    } catch (err) {
      logger.error('Error during player self check-in:', err);
      submitError.value = isApiError(err) && err.code && SUBMIT_MESSAGES[err.code]
        ? SUBMIT_MESSAGES[err.code]
        : 'Check-in is not available right now. See the front desk.';
      await load();
      return false;
    } finally {
      submitting.value = false;
    }
  };

  return { data, firstMatch, state, submitting, submitError, load, checkIn };
};

const emptyCheckIn = (tournamentId: string): MyCheckIn => ({
  tournament: { id: tournamentId, name: '', slug: '', status: 'draft', timezone: null, location: null },
  selfCheckInEnabled: true,
  dateKey: '1970-01-01',
  entries: [],
});
