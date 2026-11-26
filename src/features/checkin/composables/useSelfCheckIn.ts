// Self check-in kiosk (ADR-001 E5): candidate search and submission through the /kiosk routes. The kiosk projection
// carries no player IDs (SEC-08), so participants are addressed by key: 'player' and 'partner'.
import { ref } from 'vue';
import { api, call, newIdempotencyKey, volunteerAuth, type Schema } from '@/services/api';
import { useAuthStore } from '@/stores/auth';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { logger } from '@/utils/logger';

type ParticipantKey = 'player' | 'partner';

export interface SelfCheckInCandidate {
  registrationId: string;
  categoryId: string;
  categoryName: string;
  displayName: string;
  partnerName: string;
  /** The participant key ('player'), standing in for the player id the kiosk never sees. */
  playerId: string | null;
  /** 'partner' for a doubles team, otherwise null. */
  partnerPlayerId: string | null;
  status: string;
}

export interface SubmitSelfCheckInResult {
  registrationId: string;
  status: string;
  waitingForPartner: boolean;
  requiredParticipantIds: string[];
  presentParticipantIds: string[];
}

export interface SubmitSelfCheckInInput {
  registrationId: string;
  /** Participant keys from the candidate ('player', 'partner'). */
  participantIds: string[];
}

const isParticipantKey = (value: string): value is ParticipantKey => value === 'player' || value === 'partner';

export const toSelfCheckInCandidate = (candidate: Schema<'SelfCheckInCandidate'>): SelfCheckInCandidate => {
  const player = candidate.participants.find((p) => p.participantKey === 'player');
  const partner = candidate.participants.find((p) => p.participantKey === 'partner');
  return {
    registrationId: candidate.registrationId,
    categoryId: '',
    categoryName: candidate.categoryName ?? '',
    displayName: partner ? candidate.displayName : player?.displayName ?? candidate.displayName,
    partnerName: partner?.displayName ?? '',
    playerId: 'player',
    partnerPlayerId: partner ? 'partner' : null,
    status: candidate.checkedIn ? 'checked_in' : 'approved',
  };
};

export const useSelfCheckIn = (tournamentId: string) => {
  const candidates = ref<SelfCheckInCandidate[]>([]);
  const loading = ref(false);
  const submitting = ref(false);
  const error = ref<string | null>(null);
  const lastResult = ref<SubmitSelfCheckInResult | null>(null);

  /** Staff use their own token; an unattended kiosk uses its check-in volunteer session. */
  const authHeaders = (): { Authorization: string } | undefined => {
    if (useAuthStore().isAuthenticated) return undefined;
    const token = useVolunteerAccessStore().tokenFor(tournamentId, 'checkin');
    return token ? volunteerAuth(token) : undefined;
  };

  const search = async (query: string): Promise<void> => {
    const normalized = query.trim();
    if (normalized.length < 2) {
      candidates.value = [];
      return;
    }

    loading.value = true;
    error.value = null;

    try {
      const page = await call(
        api.GET('/tournaments/{tournamentId}/kiosk/check-in-candidates', {
          params: { path: { tournamentId }, query: { q: normalized } },
          headers: authHeaders(),
        }),
        { toast: false },
      );
      candidates.value = page.items.map(toSelfCheckInCandidate);
    } catch (err) {
      logger.error('Self check-in search failed:', err);
      error.value = 'Unable to search participants right now.';
      throw err;
    } finally {
      loading.value = false;
    }
  };

  const submit = async (input: SubmitSelfCheckInInput): Promise<SubmitSelfCheckInResult> => {
    submitting.value = true;
    error.value = null;

    try {
      const participants = input.participantIds.filter(isParticipantKey);
      const result = await call(
        api.POST('/tournaments/{tournamentId}/kiosk/self-check-ins', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: { registrationId: input.registrationId, participants },
          headers: authHeaders(),
        }),
        { toast: false },
      );
      const presence = result.participants ?? participants.map((key) => ({ participantKey: key, present: true }));
      const mapped: SubmitSelfCheckInResult = {
        registrationId: result.registrationId,
        status: result.checkedIn ? 'checked_in' : 'approved',
        waitingForPartner: !result.checkedIn && presence.some((p) => !p.present),
        requiredParticipantIds: presence.map((p) => p.participantKey),
        presentParticipantIds: presence.filter((p) => p.present).map((p) => p.participantKey),
      };
      lastResult.value = mapped;
      return mapped;
    } catch (err) {
      logger.error('Self check-in submit failed:', err);
      error.value = 'Unable to complete check-in right now.';
      throw err;
    } finally {
      submitting.value = false;
    }
  };

  return {
    candidates,
    loading,
    submitting,
    error,
    lastResult,
    search,
    submit,
  };
};
