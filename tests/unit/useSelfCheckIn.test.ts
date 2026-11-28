import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api,
}));

import { useSelfCheckIn } from '@/features/checkin/composables/useSelfCheckIn';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';

describe('useSelfCheckIn', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    sessionStorage.clear();
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('maps kiosk candidates to participant keys (no player ids reach the kiosk)', async () => {
    api.GET.mockResolvedValueOnce(apiOk({
      items: [
        {
          registrationId: 'reg-1',
          categoryName: 'Mixed Doubles',
          displayName: 'Aanya S. / Tejas K.',
          participants: [
            { participantKey: 'player', displayName: 'Aanya S.', present: false },
            { participantKey: 'partner', displayName: 'Tejas K.', present: false },
          ],
          checkedIn: false,
        },
      ],
      nextCursor: null,
    }));

    const vm = useSelfCheckIn('t-1');
    await vm.search('aa');

    expect(api.GET).toHaveBeenCalledWith('/tournaments/{tournamentId}/kiosk/check-in-candidates', expect.objectContaining({
      params: { path: { tournamentId: 't-1' }, query: { q: 'aa' } },
    }));
    expect(vm.candidates.value).toEqual([
      expect.objectContaining({
        registrationId: 'reg-1',
        partnerName: 'Tejas K.',
        playerId: 'player',
        partnerPlayerId: 'partner',
        status: 'approved',
      }),
    ]);
  });

  it('clears candidates when query has fewer than 2 chars', async () => {
    const vm = useSelfCheckIn('t-1');
    vm.candidates.value = [{
      registrationId: 'reg-1',
      categoryId: '',
      categoryName: 'Mixed Doubles',
      displayName: 'Aanya / Tejas',
      partnerName: 'Tejas',
      playerId: 'player',
      partnerPlayerId: 'partner',
      status: 'approved',
    }];

    await vm.search('a');

    expect(vm.candidates.value).toEqual([]);
    expect(api.GET).not.toHaveBeenCalled();
  });

  it('submits participant keys with the kiosk session token and maps the result', async () => {
    useVolunteerAccessStore().setSession({
      tournamentId: 't-1',
      role: 'checkin',
      sessionToken: 'kiosk-token',
      pinRevision: 1,
      expiresAtMs: Date.now() + 60_000,
      mode: 'kiosk',
    });
    api.POST.mockResolvedValueOnce(apiOk({
      registrationId: 'reg-1',
      checkedIn: false,
      dateKey: '2026-11-26',
      participants: [
        { participantKey: 'player', present: true },
        { participantKey: 'partner', present: false },
      ],
    }));

    const vm = useSelfCheckIn('t-1');
    const result = await vm.submit({ registrationId: 'reg-1', participantIds: ['player'] });

    const [path, options] = api.POST.mock.calls[0] as [string, { body: unknown; headers: Record<string, string> }];
    expect(path).toBe('/tournaments/{tournamentId}/kiosk/self-check-ins');
    expect(options.body).toEqual({ registrationId: 'reg-1', participants: ['player'] });
    expect(options.headers).toEqual({ Authorization: 'Bearer kiosk-token' });
    expect(result).toEqual({
      registrationId: 'reg-1',
      status: 'approved',
      waitingForPartner: true,
      requiredParticipantIds: ['player', 'partner'],
      presentParticipantIds: ['player'],
    });
    expect(vm.lastResult.value?.registrationId).toBe('reg-1');
  });
});
