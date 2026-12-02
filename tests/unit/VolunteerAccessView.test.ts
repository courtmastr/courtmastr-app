import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import VolunteerAccessView from '@/features/volunteer/views/VolunteerAccessView.vue';

const mockDeps = vi.hoisted(() => ({
  routerPush: vi.fn(),
  requestSession: vi.fn(),
  width: { value: 1024 },
}));

vi.mock('vuetify', () => ({
  useDisplay: () => ({ width: mockDeps.width }),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({
    params: { tournamentId: 't1' },
    meta: { volunteerRole: 'checkin' },
  }),
  useRouter: () => ({
    push: mockDeps.routerPush,
  }),
}));

vi.mock('@/stores/volunteerAccess', () => ({
  useVolunteerAccessStore: () => ({
    requestSession: mockDeps.requestSession,
  }),
}));

vi.mock('@/stores/tournaments', () => ({
  useTournamentStore: () => ({
    currentTournament: { id: 't1', name: 'Spring Open' },
  }),
}));

interface VolunteerAccessVm {
  pin: string;
  submitPin: () => Promise<void>;
  pressKey: (key: string) => void;
  backspace: () => void;
  clearPin: () => void;
  showKeypad: boolean;
}

const mountView = () => shallowMount(VolunteerAccessView, {
  global: {
    stubs: [
      'v-container',
      'v-row',
      'v-col',
      'v-card',
      'v-card-title',
      'v-card-subtitle',
      'v-card-text',
      'v-alert',
      'v-text-field',
      'v-btn',
      'v-chip',
      'v-icon',
    ],
  },
});

describe('VolunteerAccessView', () => {
  beforeEach(() => {
    mockDeps.routerPush.mockReset();
    mockDeps.requestSession.mockReset().mockResolvedValue(undefined);
    mockDeps.width.value = 1024;
  });

  it('submits the PIN and routes into check-in kiosk mode', async () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as VolunteerAccessVm;

    vm.pin = '482913';
    await vm.submitPin();

    expect(mockDeps.requestSession).toHaveBeenCalledWith({
      tournamentId: 't1',
      role: 'checkin',
      pin: '482913',
    });
    expect(mockDeps.routerPush).toHaveBeenCalledWith({
      name: 'volunteer-checkin-kiosk',
      params: { tournamentId: 't1' },
    });
  });

  it('rejects a PIN that is not 6 to 8 digits without calling the API', async () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as VolunteerAccessVm & { error: string | null };

    vm.pin = '0000';
    await vm.submitPin();

    expect(mockDeps.requestSession).not.toHaveBeenCalled();
    expect(vm.error).toBe('PIN must be 6 to 8 digits');
  });

  it('builds the PIN from keypad presses and stops at 8 digits', () => {
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as VolunteerAccessVm;

    for (const key of '48291') vm.pressKey(key);
    expect(vm.pin).toBe('48291');

    vm.pressKey('3');

    for (const key of '7777') vm.pressKey(key);
    expect(vm.pin).toBe('48291377');

    vm.backspace();
    expect(vm.pin).toBe('4829137');

    vm.clearPin();
    expect(vm.pin).toBe('');
  });

  it('offers the on-screen keypad on a tablet and leaves a phone to its own keyboard', () => {
    const tablet = mountView();
    expect((tablet.vm as unknown as VolunteerAccessVm).showKeypad).toBe(true);

    mockDeps.width.value = 390;
    const phone = mountView();
    expect((phone.vm as unknown as VolunteerAccessVm).showKeypad).toBe(false);
  });
});
