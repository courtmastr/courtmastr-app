import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import RegisterView from '@/features/auth/views/RegisterView.vue';

const mockDeps = vi.hoisted(() => ({
  routerPush: vi.fn(),
  clearError: vi.fn(),
  register: vi.fn(),
  signInWithGoogle: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: mockDeps.routerPush,
  }),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    error: null,
    clearError: mockDeps.clearError,
    register: mockDeps.register,
    signIn: vi.fn(),
    confirmSignUp: vi.fn(),
    signInWithGoogle: mockDeps.signInWithGoogle,
    googleAvailable: false,
    landingPath: '/dashboard',
  }),
}));

const VAlertStub = {
  name: 'VAlert',
  template: '<div class="v-alert-stub"><slot /></div>',
};

const mountView = () => shallowMount(RegisterView, {
  global: {
    renderStubDefaultSlot: true,
    stubs: {
      'v-container': true,
      'v-row': true,
      'v-col': true,
      'v-card': true,
      'v-card-title': true,
      'v-card-text': true,
      'v-alert': VAlertStub,
      'v-form': true,
      'v-text-field': true,
      'v-progress-linear': true,
      'v-list-item': true,
      'v-checkbox': true,
      'v-btn': true,
      'v-divider': true,
      'v-card-actions': true,
      'v-icon': true,
      'v-spacer': true,
      'router-link': true,
    },
  },
});

interface RegisterViewVm {
  displayName: string;
  email: string;
  password: string;
  confirmPassword: string;
  acceptTerms: boolean;
  awaitingConfirmation: boolean;
  handleRegister: () => Promise<void>;
}

describe('RegisterView', () => {
  beforeEach(() => {
    mockDeps.routerPush.mockReset();
    mockDeps.clearError.mockReset();
    mockDeps.register.mockReset().mockResolvedValue(undefined);
    mockDeps.signInWithGoogle.mockReset().mockResolvedValue(undefined);
  });

  it('does not expose organizer or scorekeeper roles in public signup', () => {
    const wrapper = mountView();
    const content = wrapper.text();

    expect(content).toContain('Player accounts are created here.');
    expect(content).not.toContain('Tournament Organizer');
    expect(content).not.toContain('Scorekeeper');
  });

  it('registers without a role: the server grants player access only', async () => {
    mockDeps.register.mockResolvedValueOnce('signed_in');
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as RegisterViewVm;
    vm.displayName = 'Pat Player';
    vm.email = 'pat@example.com';
    vm.password = 'longenough1';
    vm.confirmPassword = 'longenough1';
    vm.acceptTerms = true;

    await vm.handleRegister();

    expect(mockDeps.register).toHaveBeenCalledWith('pat@example.com', 'longenough1', 'Pat Player');
    // A new account is a player: it lands on the player dashboard (#298).
    expect(mockDeps.routerPush).toHaveBeenCalledWith('/dashboard');
  });

  it('asks for the emailed code when the identity provider needs confirmation', async () => {
    mockDeps.register.mockResolvedValueOnce('confirmation_required');
    const wrapper = mountView();
    const vm = wrapper.vm as unknown as RegisterViewVm;
    vm.displayName = 'Pat Player';
    vm.email = 'pat@example.com';
    vm.password = 'longenough1';
    vm.confirmPassword = 'longenough1';
    vm.acceptTerms = true;

    await vm.handleRegister();

    expect(vm.awaitingConfirmation).toBe(true);
    expect(mockDeps.routerPush).not.toHaveBeenCalled();
  });
});
