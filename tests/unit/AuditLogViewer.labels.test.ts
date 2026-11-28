import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import AuditLogViewer from '@/components/admin/AuditLogViewer.vue';

const logs = [
  { id: 'a1', action: 'match.completed', actorId: 'u1', actorName: 'Dana Cole', actorRole: 'org:admin', description: 'Done.', createdAt: new Date() },
  { id: 'a2', action: 'match.completed', actorId: 'u2', actorName: '01HZX5K9Q8W7E6R5T4Y3U2I1O0', actorRole: 'tournament:scorekeeper', description: 'Done.', createdAt: new Date() },
  {
    id: 'a3',
    action: 'match.corrected',
    actorId: 'u1',
    actorName: 'Dana Cole',
    actorRole: 'org:admin',
    description: 'Score corrected: typo',
    createdAt: new Date(),
    details: {
      before: { scores: [{ score1: 29, score2: 30 }, { score1: 21, score2: 0 }, { score1: 3, score2: 21 }] },
      after: { scores: [{ score1: 19, score2: 21 }, { score1: 21, score2: 0 }, { score1: 3, score2: 21 }] },
    },
  },
];

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/stores/audit', () => ({
  useAuditStore: () => ({ auditLogs: logs, loading: false, subscribeAuditLogs: vi.fn(), unsubscribe: vi.fn() }),
}));

// Renders only the actor cell of each row.
const VDataTableStub = defineComponent({
  props: { items: { type: Array, default: () => [] } },
  setup(props, { slots }) {
    return () => h('div', (props.items as unknown[]).map((item) => h('div', { class: 'row' }, [slots['item.actorName']?.({ item }), slots['item.details']?.({ item })])));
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

describe('AuditLogViewer correction row (R-07)', () => {
  it('shows the scores before and after a correction from the entry metadata', () => {
    const wrapper = mount(AuditLogViewer, {
      props: { tournamentId: 't1' },
      global: { stubs: { 'v-data-table': VDataTableStub, FilterBar: true, 'v-avatar': { template: '<span><slot /></span>' }, 'v-img': true } },
    });
    expect(wrapper.text()).toContain('Changed from 29-30, 21-0, 3-21 to 19-21, 21-0, 3-21');
  });
});
