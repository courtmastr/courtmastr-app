import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import VenueDisplaysCard from '@/features/overlay/components/VenueDisplaysCard.vue';
import * as displays from '@/services/venueDisplays';
import { ApiError } from '@/services/api';

vi.mock('@/services/venueDisplays', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/venueDisplays')>()),
  listVenueDisplays: vi.fn(),
  createVenueDisplay: vi.fn(),
  revokeVenueDisplay: vi.fn(),
}));

const display = (id: string, label: string) => ({ id, label, active: true, createdBy: 'u1', createdAt: '2026-11-30T10:00:00.000Z' });
const screens = [{ label: 'TV board', url: 'https://app.test/tournaments/t1/schedule?view=display' }];

// No Vuetify in unit tests: minimal stand-ins for the inputs, buttons and dialogs the card drives.
const stubs = {
  VTextField: { props: ['modelValue'], emits: ['update:modelValue'], template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />' },
  VBtn: { props: ['disabled', 'loading'], emits: ['click'], template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>' },
  VDialog: { props: ['modelValue'], template: '<div v-if="modelValue"><slot /></div>' },
};
const mountCard = () => mount(VenueDisplaysCard, { props: { tournamentId: 't1', screens }, global: { stubs } });

describe('VenueDisplaysCard', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(displays.listVenueDisplays).mockResolvedValue({ items: [display('d1', 'Lobby TV')], activeCount: 1, freeLimit: 2 });
    vi.mocked(displays.revokeVenueDisplay).mockResolvedValue();
  });

  it('shows the free display usage and the active displays', async () => {
    const wrapper = mountCard();
    await flushPromises();
    expect(wrapper.find('[data-testid="display-usage"]').text()).toBe('1 of 2 free displays used');
    expect(wrapper.text()).toContain('Lobby TV');
    wrapper.unmount();
  });

  it('copies each screen link with the key in the fragment, never the query', async () => {
    vi.mocked(displays.createVenueDisplay).mockResolvedValue({ display: display('d2', 'Stream PC'), key: 'cmdk1_d2.secret' });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const wrapper = mountCard();
    await flushPromises();
    await wrapper.find('input').setValue('Stream PC');
    await wrapper.findAll('button').find((b) => b.text() === 'Create display')!.trigger('click');
    await flushPromises();
    expect(displays.createVenueDisplay).toHaveBeenCalledWith('t1', 'Stream PC');
    await wrapper.findAll('button').find((b) => b.text().includes('Copy link'))!.trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('https://app.test/tournaments/t1/schedule?view=display#dk=cmdk1_d2.secret');
    wrapper.unmount();
  });

  it('blocks create at the free limit and says so when the server refuses', async () => {
    vi.mocked(displays.listVenueDisplays).mockResolvedValue({ items: [display('d1', 'A'), display('d2', 'B')], activeCount: 2, freeLimit: 2 });
    const wrapper = mountCard();
    await flushPromises();
    await wrapper.find('input').setValue('Third');
    expect(wrapper.findAll('button').find((b) => b.text() === 'Create display')!.attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('explains a DISPLAY_LIMIT refusal', async () => {
    vi.mocked(displays.createVenueDisplay).mockRejectedValue(new ApiError(409, { code: 'DISPLAY_LIMIT', title: 'Limit', status: 409 } as never));
    const wrapper = mountCard();
    await flushPromises();
    await wrapper.find('input').setValue('Third');
    await wrapper.findAll('button').find((b) => b.text() === 'Create display')!.trigger('click');
    await flushPromises();
    const { useNotificationStore } = await import('@/stores/notifications');
    expect(JSON.stringify(useNotificationStore().$state)).toContain('All free displays are in use');
    wrapper.unmount();
  });
});
