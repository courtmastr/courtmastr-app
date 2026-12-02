import { describe, expect, it, vi, beforeEach } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import OrgProfileView from '@/features/org/views/OrgProfileView.vue';

// Super admin > All Organizations > Profile opens /org/profile?orgId=<clicked>; it must not fall back to the
// viewer's own active org (staging showed Lakeside for every row).
const state = vi.hoisted(() => ({ query: {} as Record<string, string>, fetchOrgById: vi.fn() }));

vi.mock('vue-router', () => ({ useRoute: () => ({ query: state.query }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/stores/organizations', () => ({
  useOrganizationsStore: () => ({ currentOrg: { id: 'lakeside' }, fetchOrgById: state.fetchOrgById, fetchOrgTournaments: vi.fn() }),
}));
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ isSuperAdmin: true, currentUser: { activeOrgId: 'lakeside' }, orgMemberships: [], orgRole: () => null }),
}));
vi.mock('@/stores/users', () => ({ useUserStore: () => ({ users: [], fetchUsers: vi.fn() }) }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: vi.fn() }) }));
vi.mock('@/stores/superAdmin', () => ({ useSuperAdminStore: () => ({ allOrgs: [{ id: 'lakeside', name: 'Lakeside' }], fetchAllOrgs: vi.fn() }) }));
vi.mock('@/services/api', () => ({ api: {}, call: vi.fn() }));

describe('OrgProfileView: the org named in the link', () => {
  beforeEach(() => {
    state.fetchOrgById.mockReset().mockResolvedValue(null);
  });

  it('loads ?orgId= instead of the active org', async () => {
    state.query = { orgId: 'riverside' };
    shallowMount(OrgProfileView);
    await flushPromises();
    expect(state.fetchOrgById).toHaveBeenCalledWith('riverside');
  });

  it('without ?orgId= loads the active org', async () => {
    state.query = {};
    shallowMount(OrgProfileView);
    await flushPromises();
    expect(state.fetchOrgById).toHaveBeenCalledWith('lakeside');
  });
});
