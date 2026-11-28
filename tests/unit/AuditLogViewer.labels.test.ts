import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import AuditLogViewer from '@/components/admin/AuditLogViewer.vue';

const logs = [
  { id: 'a1', action: 'match.completed', actorId: 'u1', actorName: 'Dana Cole', actorRole: 'org:admin', description: 'Done.', createdAt: new Date() },
  { id: 'a2', action: 'match.completed', actorId: 'u2', actorName: '01HZX5K9Q8W7E6R5T4Y3U2I1O0', actorRole: 'tournament:scorekeeper', description: 'Done.', createdAt: new Date() },
];

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/stores/audit', () => ({
  useAuditStore: () => ({ auditLogs: logs, loading: false, subscribeAuditLogs: vi.fn(), unsubscribe: vi.fn() }),
}));

// Renders only the actor cell of each row.
const VDataTableStub = defineComponent({
  props: { items: { type: Array, default: () => [] } },
  setup(props, { slots }) {
    return () => h('div', (props.items as unknown[]).map((item) => h('div', { class: 'row' }, slots['item.actorName']?.({ item }))));
  },
});

describe('AuditLogViewer operator labels (#296)', () => {
  it('shows role names in words and never a raw id as the operator', () => {
    const wrapper = mount(AuditLogViewer, {
      props: { tournamentId: 't1' },
      global: { stubs: { 'v-data-table': VDataTableStub, FilterBar: true, 'v-avatar': { template: '<span><slot /></span>' }, 'v-img': true } },
    });
    const text = wrapper.text();

    expect(text).toContain('Club admin');
    expect(text).toContain('Scorekeeper');
    expect(text).toContain('Staff member');
    expect(text).not.toContain('org:admin');
    expect(text).not.toContain('tournament:scorekeeper');
    expect(text).not.toContain('01HZX5K9Q8W7E6R5T4Y3U2I1O0');
  });
});
