// Account deletion on the web (store-required): typing DELETE enables the button; success signs out and goes home;
// a last owner sees which tournament to hand over, and nothing else happens.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { apiFail, apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

const deps = vi.hoisted(() => ({ signOut: vi.fn(), showToast: vi.fn(), replace: vi.fn() }));
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ signOut: deps.signOut }) }));
vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: deps.showToast }) }));
vi.mock('vue-router', () => ({ useRouter: () => ({ replace: deps.replace }) }));

import DeleteAccountCard from '@/features/auth/components/DeleteAccountCard.vue';
import { blockerText, blockersOf } from '@/services/account';
import { ApiError } from '@/services/api';

const Btn = defineComponent({ inheritAttrs: false, props: { disabled: Boolean, loading: Boolean }, emits: ['click'], template: '<button v-bind="$attrs" :disabled="disabled" @click="$emit(\'click\')"><slot /></button>' });
const Field = defineComponent({
  inheritAttrs: false,
  props: { modelValue: { type: String, default: '' } },
  emits: ['update:modelValue'],
  template: '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
});
const Pass = defineComponent({ inheritAttrs: false, template: '<div v-bind="$attrs"><slot /></div>' });
const Dialog = defineComponent({ props: { modelValue: Boolean }, template: '<div v-if="modelValue"><slot /></div>' });

const mountCard = () =>
  mount(DeleteAccountCard, {
    global: {
      stubs: { 'v-card': Pass, 'v-card-title': Pass, 'v-card-text': Pass, 'v-card-actions': Pass, 'v-spacer': Pass, 'v-alert': Pass, 'v-btn': Btn, 'v-text-field': Field, 'v-dialog': Dialog },
    },
  });

beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset());
  Object.values(deps).forEach((fn) => fn.mockReset());
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('DeleteAccountCard', () => {
  it('deletes only after DELETE is typed, then signs out and goes home', async () => {
    api.DELETE.mockResolvedValue(apiOk(undefined, 204));
    const wrapper = mountCard();
    await wrapper.get('[data-testid="delete-account-open"]').trigger('click');
    const submit = () => wrapper.get('[data-testid="delete-account-submit"]');
    expect(submit().attributes('disabled')).toBeDefined();
    await wrapper.get('[data-testid="delete-account-confirm"]').setValue('delete');
    expect(submit().attributes('disabled')).toBeDefined();
    await wrapper.get('[data-testid="delete-account-confirm"]').setValue('DELETE');
    await submit().trigger('click');
    await flushPromises();
    expect(api.DELETE).toHaveBeenCalledWith('/me', { body: { confirm: 'DELETE' } });
    expect(deps.signOut).toHaveBeenCalled();
    expect(deps.replace).toHaveBeenCalledWith('/');
  });

  it('names the tournament to hand over when the account holds a last role', async () => {
    api.DELETE.mockResolvedValue(apiFail(409, { code: 'ACCOUNT_HOLDS_LAST_ROLE', detail: 'x', blockers: [{ kind: 'tournament', id: 't1', name: 'Spring Open', reason: 'last_owner' }] }));
    const wrapper = mountCard();
    await wrapper.get('[data-testid="delete-account-open"]').trigger('click');
    await wrapper.get('[data-testid="delete-account-confirm"]').setValue('DELETE');
    await wrapper.get('[data-testid="delete-account-submit"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('You are the last owner of Spring Open. Add another owner first.');
    expect(deps.signOut).not.toHaveBeenCalled();
  });
});

describe('account service', () => {
  it('reads blockers only from ACCOUNT_HOLDS_LAST_ROLE', () => {
    const blockers = [{ kind: 'org', id: 'o1', name: 'Smash Club', reason: 'last_admin' }];
    expect(blockersOf(new ApiError(409, { type: 'about:blank', title: 'Conflict', status: 409, code: 'ACCOUNT_HOLDS_LAST_ROLE', blockers } as never))).toEqual(blockers);
    expect(blockersOf(new ApiError(409, { type: 'about:blank', title: 'Conflict', status: 409, code: 'OTHER' } as never))).toEqual([]);
    expect(blockerText(blockers[0] as never)).toBe('You are the last admin of Smash Club. Add another admin first.');
  });
});
