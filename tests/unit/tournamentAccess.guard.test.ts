import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFail, apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
const auth = vi.hoisted(() => ({
  orgMemberships: [] as { orgId: string; role: string }[],
  tournamentMemberships: [] as { tournamentId: string; orgId?: string; role: string }[],
  canManageTournament: vi.fn(),
  canScoreTournament: vi.fn(),
  canCheckInTournament: vi.fn(),
}));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }));

import { clearTournamentOrgCache, hasTournamentAccess } from '@/guards/tournamentAccess';

describe('tournament access guard', () => {
  beforeEach(() => {
    clearTournamentOrgCache();
    Object.values(api).forEach((fn) => fn.mockReset());
    auth.orgMemberships = [];
    auth.tournamentMemberships = [];
    // Rights only through the org: grant when the org is org-1.
    auth.canManageTournament.mockReset().mockImplementation((_t: string, orgId: string | null) => orgId === 'org-1');
    auth.canScoreTournament.mockReset().mockReturnValue(false);
    auth.canCheckInTournament.mockReset().mockReturnValue(false);
  });

  it('grants a direct tournament membership without any lookup', async () => {
    auth.canCheckInTournament.mockReturnValue(true);
    await expect(hasTournamentAccess('t1', 'checkin')).resolves.toBe(true);
    expect(api.GET).not.toHaveBeenCalled();
  });

  it('does not look up the org for users who are not an org admin', async () => {
    auth.orgMemberships = [{ orgId: 'org-1', role: 'organizer' }];
    await expect(hasTournamentAccess('t1', 'manage')).resolves.toBe(false);
    expect(api.GET).not.toHaveBeenCalled();
  });

  it('resolves the tournament org for org admins once and caches it', async () => {
    auth.orgMemberships = [{ orgId: 'org-1', role: 'admin' }];
    api.GET.mockResolvedValue(apiOk({ id: 't1', orgId: 'org-1' }));
    await expect(hasTournamentAccess('t1', 'manage')).resolves.toBe(true);
    await expect(hasTournamentAccess('t1', 'manage')).resolves.toBe(true);
    expect(api.GET).toHaveBeenCalledTimes(1);
  });

  it('denies when the tournament cannot be read', async () => {
    auth.orgMemberships = [{ orgId: 'org-1', role: 'admin' }];
    api.GET.mockResolvedValue(apiFail(403));
    await expect(hasTournamentAccess('t2', 'manage')).resolves.toBe(false);
  });

  it('uses the org from the /me tournament summary when present', async () => {
    auth.orgMemberships = [{ orgId: 'org-1', role: 'admin' }];
    auth.tournamentMemberships = [{ tournamentId: 't3', orgId: 'org-1', role: 'scorekeeper' }];
    await expect(hasTournamentAccess('t3', 'manage')).resolves.toBe(true);
    expect(api.GET).not.toHaveBeenCalled();
  });
});
