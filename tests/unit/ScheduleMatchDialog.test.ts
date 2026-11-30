// The Edit Schedule dialog: the time it shows and the time it saves are the same instant in the viewer's zone, and an
// organizer whose move is refused only for rest or court capacity can move it anyway (never over a player overlap).
process.env.TZ = 'America/Chicago';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import ScheduleMatchDialog from '@/features/tournaments/dialogs/ScheduleMatchDialog.vue';
import { ApiError } from '@/services/api';
import type { Match } from '@/types';

const deps = vi.hoisted(() => ({
  saveManualPlannedTime: vi.fn(),
  assignCourt: vi.fn(),
  showToast: vi.fn(),
  canManage: true,
}));

vi.mock('@/stores/schedule', () => ({ useMatchScheduleStore: () => ({ saveManualPlannedTime: deps.saveManualPlannedTime }) }));
vi.mock('@/stores/courtQueue', () => ({ useCourtQueueStore: () => ({ assignCourt: deps.assignCourt }) }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: deps.showToast }) }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ canManageTournament: () => deps.canManage }) }));
vi.mock('@/stores/tournaments', () => ({ useTournamentStore: () => ({ currentTournament: { id: 't1', orgId: 'o1' } }) }));
vi.mock('@/stores/matches', () => ({ useMatchStore: () => ({ matches: [{ id: 'm2' }] }) }));
vi.mock('@/composables/useMatchDisplay', () => ({ useMatchDisplay: () => ({ getMatchDisplayName: () => 'R1 M1', getMatchWithContext: () => 'Round 1 - Match #2' }) }));
vi.mock('@/composables/useParticipantResolver', () => ({ useParticipantResolver: () => ({ getPlayerName: () => 'Asha Rao' }) }));

const Slots = defineComponent({ props: { modelValue: Boolean }, template: '<div v-if="modelValue"><slot /><slot name="actions" /></div>' });
const Btn = defineComponent({ emits: ['click'], template: '<button @click="$emit(\'click\')"><slot /></button>' });
const Field = defineComponent({ props: { modelValue: { type: String, default: '' } }, emits: ['update:modelValue'], template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />' });

const match = { id: 'm1', tournamentId: 't1', categoryId: 'c1', plannedStartAt: new Date('2026-03-01T15:00:00.000Z'), lockedTime: false } as unknown as Match;

const conflict = (reasons: string[]): ApiError =>
  new ApiError(409, { type: 'about:blank', status: 409, title: 'Conflict', code: 'SCHEDULE_CONFLICT', ...{ conflicts: reasons.map((reason) => ({ matchId: 'm2', reason, playerId: 'p1' })) } });

const mountDialog = async () => {
  const wrapper = mount(ScheduleMatchDialog, {
    props: { modelValue: false, match, tournamentId: 't1', courts: [] },
    global: { stubs: { BaseDialog: Slots, 'v-btn': Btn, 'v-text-field': Field, 'v-checkbox': true, 'v-select': true, 'v-spacer': true } },
  });
  await wrapper.setProps({ modelValue: true });
  await nextTick();
  return wrapper;
};
const button = (wrapper: Awaited<ReturnType<typeof mountDialog>>, label: string) => wrapper.findAll('button').find((b) => b.text() === label);

describe('ScheduleMatchDialog', () => {
  beforeEach(() => {
    deps.saveManualPlannedTime.mockReset().mockResolvedValue(undefined);
    deps.showToast.mockReset();
    deps.canManage = true;
  });

  it('shows the planned time in the viewer zone and saves that same instant', async () => {
    const wrapper = await mountDialog();
    expect((wrapper.find('input').element as HTMLInputElement).value).toBe('2026-03-01T09:00');
    await button(wrapper, 'Save')?.trigger('click');
    await flushPromises();
    const saved = deps.saveManualPlannedTime.mock.calls[0][2] as Date;
    expect(saved.toISOString()).toBe('2026-03-01T15:00:00.000Z');
  });

  it('offers "Move anyway" for a rest-time or court-capacity refusal and resends with force', async () => {
    deps.saveManualPlannedTime.mockRejectedValueOnce(conflict(['REST_TIME', 'COURT_CAPACITY']));
    const wrapper = await mountDialog();
    await button(wrapper, 'Save')?.trigger('click');
    await flushPromises();
    expect(deps.showToast).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('Asha Rao would not get the minimum rest around Round 1 - Match #2.');
    expect(deps.saveManualPlannedTime.mock.calls[0][7]).toBe(false);
    await button(wrapper, 'Move anyway')?.trigger('click');
    await flushPromises();
    expect(deps.saveManualPlannedTime).toHaveBeenCalledTimes(2);
    expect(deps.saveManualPlannedTime.mock.calls[1][7]).toBe(true);
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Schedule updated');
  });

  it('never offers it for a player overlap, or to someone who cannot manage the tournament', async () => {
    deps.saveManualPlannedTime.mockRejectedValueOnce(conflict(['REST_TIME', 'PLAYER_OVERLAP']));
    const wrapper = await mountDialog();
    await button(wrapper, 'Save')?.trigger('click');
    await flushPromises();
    expect(button(wrapper, 'Move anyway')).toBeUndefined();
    expect(deps.showToast).toHaveBeenCalledWith('error', expect.stringContaining('is already playing'));

    deps.canManage = false;
    deps.saveManualPlannedTime.mockRejectedValueOnce(conflict(['REST_TIME']));
    await button(wrapper, 'Save')?.trigger('click');
    await flushPromises();
    expect(button(wrapper, 'Move anyway')).toBeUndefined();
    expect(deps.saveManualPlannedTime).toHaveBeenCalledTimes(2);
  });
});
