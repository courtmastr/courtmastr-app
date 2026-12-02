// Account page password section (Item 22 point 5, issue #298): an in-app change through the auth provider.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { AuthProviderError } from '@/services/auth/AuthProvider';
import AccountView from '@/features/auth/views/AccountView.vue';

const deps = vi.hoisted(() => ({
  changePassword: vi.fn<(current: string, next: string) => Promise<void>>(),
  showToast: vi.fn(),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: { email: 'player@example.test', displayName: 'Pat Player' },
    updateMyProfile: vi.fn(),
    changePassword: deps.changePassword,
  }),
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({ showToast: deps.showToast }),
}));

const VBtnStub = {
  name: 'VBtn',
  props: ['disabled', 'loading'],
  emits: ['click'],
  template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
};

const mountView = () => shallowMount(AccountView, {
  global: {
    renderStubDefaultSlot: true,
    stubs: {
      'v-container': true,
      'v-row': true,
      'v-col': true,
      'v-card': true,
      'v-card-title': true,
      'v-card-text': true,
      'v-card-actions': true,
      'v-form': true,
      'v-text-field': true,
      'v-switch': true,
      'v-spacer': true,
      'v-btn-toggle': true,
      PageHeader: true,
      'v-alert': { template: '<div class="v-alert-stub"><slot /></div>' },
      'v-dialog': { props: ['modelValue'], template: '<div v-if="modelValue" class="v-dialog-stub"><slot /></div>' },
      'v-btn': VBtnStub,
    },
  },
});

interface AccountViewVm {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
  passwordDialog: boolean;
  changingPassword: boolean;
  currentPasswordError: string;
  newPasswordError: string;
  confirmPasswordError: string;
  passwordFormError: string;
  savePassword: () => Promise<void>;
}

const openDialog = async (wrapper: ReturnType<typeof mountView>): Promise<AccountViewVm> => {
  await wrapper.get('[data-testid="account-change-password"]').trigger('click');
  return wrapper.vm as unknown as AccountViewVm;
};

const fill = (vm: AccountViewVm, current: string, next: string, confirm = next): void => {
  vm.currentPassword = current;
  vm.newPassword = next;
  vm.confirmPassword = confirm;
};

describe('AccountView password section', () => {
  beforeEach(() => {
    deps.changePassword.mockReset().mockResolvedValue(undefined);
    deps.showToast.mockReset();
  });

  it('renders the Password card between Your details and Alerts', () => {
    const text = mountView().text();
    expect(text).toContain('Change the password you sign in with.');
    expect(text).toContain('Change password');
    expect(text.indexOf('Your details')).toBeLessThan(text.indexOf('Password'));
    expect(text.indexOf('Password')).toBeLessThan(text.indexOf('Alerts'));
  });

  it('opens a dialog and validates before calling the provider', async () => {
    const wrapper = mountView();
    const vm = await openDialog(wrapper);
    expect(vm.passwordDialog).toBe(true);
    expect(wrapper.find('[data-testid="account-password-save"]').exists()).toBe(true);

    fill(vm, '', 'short', 'other');
    await vm.savePassword();

    expect(vm.currentPasswordError).toBe('Enter your current password.');
    expect(vm.newPasswordError).toBe('Use at least 8 characters.');
    expect(vm.confirmPasswordError).toBe('The two new passwords do not match.');
    expect(deps.changePassword).not.toHaveBeenCalled();
  });

  it('changes the password, closes the dialog and shows a toast', async () => {
    const vm = await openDialog(mountView());
    fill(vm, 'old-password', 'new-password-1');
    await vm.savePassword();

    expect(deps.changePassword).toHaveBeenCalledWith('old-password', 'new-password-1');
    expect(vm.passwordDialog).toBe(false);
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Password changed.');
  });

  it('disables Save while the change is pending', async () => {
    let finish: () => void = () => undefined;
    deps.changePassword.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const wrapper = mountView();
    const vm = await openDialog(wrapper);
    fill(vm, 'old-password', 'new-password-1');

    const pending = vm.savePassword();
    await wrapper.vm.$nextTick();
    expect(vm.changingPassword).toBe(true);
    expect(wrapper.get('[data-testid="account-password-save"]').attributes('disabled')).toBeDefined();

    finish();
    await pending;
    expect(vm.changingPassword).toBe(false);
  });

  it('puts a wrong current password under that field', async () => {
    deps.changePassword.mockRejectedValue(new AuthProviderError('invalid_credentials', 'Incorrect username or password.'));
    const vm = await openDialog(mountView());
    fill(vm, 'wrong-password', 'new-password-1');
    await vm.savePassword();

    expect(vm.currentPasswordError).toBe('That is not your current password.');
    expect(vm.passwordDialog).toBe(true);
    expect(deps.showToast).not.toHaveBeenCalled();
  });

  it('words too many attempts and any other failure', async () => {
    deps.changePassword.mockRejectedValueOnce(new AuthProviderError('too_many_attempts', 'Attempt limit exceeded'));
    const vm = await openDialog(mountView());
    fill(vm, 'old-password', 'new-password-1');
    await vm.savePassword();
    expect(vm.passwordFormError).toBe('Too many attempts. Try again later.');

    deps.changePassword.mockRejectedValueOnce(new Error('boom'));
    await vm.savePassword();
    expect(vm.passwordFormError).toBe('Could not change your password. Try again.');
    expect(vm.currentPasswordError).toBe('');
  });
});
