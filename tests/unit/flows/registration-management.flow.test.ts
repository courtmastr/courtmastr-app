import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Registration } from '@/types';
import { apiOk } from '@tests/setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: { id: 'admin-1', role: 'admin' },
    isAuthenticated: true,
  }),
}));

const getRegistration = (id: string, status: Registration['status']): Registration => ({
  id,
  tournamentId: 't1',
  categoryId: 'cat-1',
  participantType: 'player',
  playerId: 'player-1',
  status,
  registeredBy: 'admin-1',
  registeredAt: new Date('2026-01-01T00:00:00.000Z'),
});

const apiRegistration = (id: string, status: Registration['status']): Record<string, unknown> => ({
  id,
  tournamentId: 't1',
  categoryId: 'cat-1',
  participantType: 'player',
  playerId: 'player-1',
  status,
  registeredBy: 'admin-1',
  registeredAt: '2026-01-01T00:00:00.000Z',
});

const path = (registrationId: string) => ({ path: { tournamentId: 't1', registrationId } });

describe('registration management integration (store transitions)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('applies registration status transitions through the registration commands', async () => {
    const { useRegistrationStore } = await import('@/stores/registrations');
    const store = useRegistrationStore();

    store.registrations = [
      getRegistration('reg-1', 'pending'),
      getRegistration('reg-2', 'pending'),
      getRegistration('reg-3', 'approved'),
    ];

    api.POST
      .mockResolvedValueOnce(apiOk(apiRegistration('reg-1', 'approved')))
      .mockResolvedValueOnce(apiOk(apiRegistration('reg-2', 'rejected')));
    api.PUT
      .mockResolvedValueOnce(apiOk(apiRegistration('reg-3', 'checked_in')))
      .mockResolvedValueOnce(apiOk(apiRegistration('reg-3', 'no_show')));
    api.DELETE.mockResolvedValueOnce(apiOk(apiRegistration('reg-3', 'approved')));

    await store.approveRegistration('t1', 'reg-1');
    await store.rejectRegistration('t1', 'reg-2');
    await store.checkInRegistration('t1', 'reg-3');
    expect(store.registrations.find((r) => r.id === 'reg-3')?.status).toBe('checked_in');
    await store.undoCheckInRegistration('t1', 'reg-3');
    await store.markNoShowRegistration('t1', 'reg-3');

    expect(api.POST).toHaveBeenCalledWith(
      '/tournaments/{tournamentId}/registrations/{registrationId}/approve',
      { params: expect.objectContaining(path('reg-1')) },
    );
    expect(api.POST).toHaveBeenCalledWith(
      '/tournaments/{tournamentId}/registrations/{registrationId}/reject',
      expect.objectContaining({ params: expect.objectContaining(path('reg-2')) }),
    );
    expect(api.PUT).toHaveBeenCalledWith(
      '/tournaments/{tournamentId}/registrations/{registrationId}/check-in',
      expect.objectContaining({ params: expect.objectContaining(path('reg-3')), body: {} }),
    );
    expect(api.DELETE).toHaveBeenCalledWith(
      '/tournaments/{tournamentId}/registrations/{registrationId}/check-in',
      expect.objectContaining({ params: expect.objectContaining(path('reg-3')) }),
    );
    expect(api.PUT).toHaveBeenCalledWith(
      '/tournaments/{tournamentId}/registrations/{registrationId}/no-show',
      expect.objectContaining({ params: expect.objectContaining(path('reg-3')) }),
    );

    expect(store.registrations.map((r) => [r.id, r.status])).toEqual([
      ['reg-1', 'approved'],
      ['reg-2', 'rejected'],
      ['reg-3', 'no_show'],
    ]);
  });
});
