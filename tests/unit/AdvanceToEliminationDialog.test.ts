// QA-13: the global qualifier count cannot drop below two, and a one-qualifier cut explains why the draw is disabled.
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { ref } from 'vue';
import AdvanceToEliminationDialog from '@/features/tournaments/components/AdvanceToEliminationDialog.vue';

const participant = (n: number, poolId: string) => ({
  registrationId: `r${n}`,
  participantName: `Player ${n}`,
  played: 3, matchesWon: 4 - n, matchesLost: n - 1, matchPoints: 4 - n,
  gamesWon: 0, gamesLost: 0, gameDifference: 0, pointsFor: 0, pointsAgainst: 0, pointDifference: 0,
  poolId, poolLabel: poolId, poolRank: n, globalRank: n, seed: null, winRate: 0,
});

const participants = [1, 2, 3, 4].map((n) => participant(n, 'A'));

vi.mock('@/composables/usePoolLeveling', () => ({
  usePoolLeveling: () => ({
    preview: ref({ participants, pendingMatches: 0 }),
    generatePreview: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@/stores/brackets', () => ({
  useBracketStore: () => ({
    previewPoolCut: vi.fn().mockResolvedValue({
      pools: [{ poolId: 'A', standings: participants.map((p) => ({ registrationId: p.registrationId, poolId: 'A', poolRank: p.poolRank, globalRank: p.globalRank })) }],
      ties: [],
    }),
  }),
}));

vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: vi.fn() }) }));

const mountDialog = () =>
  shallowMount(AdvanceToEliminationDialog, {
    props: { modelValue: true, tournamentId: 't1', categoryId: 'c1' },
    global: {
      stubs: {
        BaseDialog: { template: '<div><slot /><slot name="actions" /></div>' },
        'v-btn': {
          props: ['disabled', 'ariaLabel'],
          template: '<button :disabled="disabled" :aria-label="ariaLabel" @click="$emit(\'click\')"><slot /></button>',
        },
        'v-radio-group': {
          name: 'VRadioGroup',
          props: ['modelValue'],
          emits: ['update:modelValue'],
          template: '<div><slot /></div>',
        },
      },
    },
  });

const pressDecrease = async (wrapper: ReturnType<typeof mountDialog>): Promise<void> => {
  for (let i = 0; i < 5; i += 1) {
    await wrapper.find('button[aria-label="Decrease count"]').trigger('click');
  }
  await flushPromises();
};

describe('AdvanceToEliminationDialog qualifier minimum (QA-13)', () => {
  it('stops the global count at two and disables decrease there', async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await pressDecrease(wrapper);
    expect(wrapper.find('button[aria-label="Decrease count"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-testid="create-knockout-draw"]').attributes('disabled')).toBeUndefined();
    expect(wrapper.find('[data-testid="qualifier-minimum-hint"]').exists()).toBe(false);
  });

  it('explains the disabled draw when a per-pool cut leaves one qualifier', async () => {
    const wrapper = mountDialog();
    await flushPromises();
    wrapper.findComponent({ name: 'VRadioGroup' }).vm.$emit('update:modelValue', 'top_n_per_pool');
    await flushPromises();
    await pressDecrease(wrapper);
    expect(wrapper.find('[data-testid="create-knockout-draw"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-testid="qualifier-minimum-hint"]').text()).toContain('at least two qualifiers');
  });
});
