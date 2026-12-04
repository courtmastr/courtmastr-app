import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import OrgSuspendedBanner from '@/components/layout/OrgSuspendedBanner.vue';

const auth = vi.hoisted(() => ({
  state: {
    isSuperAdmin: false,
    currentUser: { activeOrgId: 'org-1' } as { activeOrgId: string | null } | null,
    orgMemberships: [] as { orgId: string; role: string; orgName?: string; suspended?: boolean }[],
  },
}));

vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth.state }));

const render = () =>
  mount(OrgSuspendedBanner, { global: { stubs: { 'v-alert': { template: '<div data-testid="org-suspended-banner"><slot /></div>' } } } });

describe('OrgSuspendedBanner', () => {
  it('tells staff of a suspended club that it is read-only and how to restore access', () => {
    auth.state.orgMemberships = [{ orgId: 'org-1', role: 'admin', orgName: 'Lakeside Club', suspended: true }];
    const text = render().text();
    expect(text).toContain('Lakeside Club is suspended.');
    expect(text).toContain('Pay the outstanding balance');
  });

  it('stays hidden for an active club, another club and platform admins', () => {
    auth.state.orgMemberships = [{ orgId: 'org-1', role: 'admin', orgName: 'Lakeside Club' }];
    expect(render().find('[data-testid="org-suspended-banner"]').exists()).toBe(false);
    auth.state.orgMemberships = [{ orgId: 'org-2', role: 'admin', suspended: true }, { orgId: 'org-1', role: 'admin' }];
    expect(render().find('[data-testid="org-suspended-banner"]').exists()).toBe(false);
    auth.state.orgMemberships = [{ orgId: 'org-1', role: 'admin', suspended: true }];
    auth.state.isSuperAdmin = true;
    expect(render().find('[data-testid="org-suspended-banner"]').exists()).toBe(false);
    auth.state.isSuperAdmin = false;
  });
});
