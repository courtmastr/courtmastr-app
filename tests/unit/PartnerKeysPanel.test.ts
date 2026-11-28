import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';

const deps = vi.hoisted(() => ({
  fetchKeys: vi.fn(),
  createKey: vi.fn(),
  rotateKey: vi.fn(),
  revokeKey: vi.fn(),
  reset: vi.fn(),
  showToast: vi.fn(),
  keys: [] as unknown[],
}));

vi.mock('vuetify', () => ({ useDisplay: () => ({ xs: ref(false) }) }));

vi.mock('@/stores/partnerCredentials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/partnerCredentials')>()),
  usePartnerCredentialsStore: () => ({
    keys: deps.keys,
    loading: false,
    error: null,
    fetchKeys: deps.fetchKeys,
    createKey: deps.createKey,
    rotateKey: deps.rotateKey,
    revokeKey: deps.revokeKey,
    reset: deps.reset,
  }),
}));

vi.mock('@/stores/notifications', () => ({ useNotificationStore: () => ({ showToast: deps.showToast }) }));

import PartnerKeysPanel from '@/features/org/components/PartnerKeysPanel.vue';

interface PanelVm {
  createName: string;
  createScope: string;
  nameError: string[];
  showCreate: boolean;
  showSecret: boolean;
  savedConfirmed: boolean;
  issued: { token: string } | null;
  rotateTarget: unknown;
  openCreate: () => void;
  submitCreate: () => Promise<void>;
  copySecret: () => Promise<void>;
  closeSecret: () => void;
  confirmRotate: () => Promise<void>;
  lastUsedLabel: (key: { lastUsedOn: Date | null | undefined }) => string;
}

const key = { id: 'K1', name: 'CourtReserve', scope: 'sync', status: 'active', createdAt: new Date(), lastUsedOn: null };

const mountPanel = () => shallowMount(PartnerKeysPanel, { props: { orgId: 'org-1' } });

describe('PartnerKeysPanel', () => {
  beforeEach(() => {
    Object.values(deps).forEach((v) => (typeof v === 'function' ? (v as ReturnType<typeof vi.fn>).mockReset() : undefined));
    deps.keys.splice(0);
    deps.fetchKeys.mockResolvedValue(undefined);
  });

  it('loads the keys of the org on mount', () => {
    mountPanel();
    expect(deps.fetchKeys).toHaveBeenCalledWith('org-1');
  });

  it('asks for a name, then shows the key once until the admin ticks that it is saved', async () => {
    deps.createKey.mockResolvedValue({ key, token: 'cmk_K1.secret' });
    const vm = mountPanel().vm as unknown as PanelVm;

    vm.openCreate();
    expect(vm.createScope).toBe('sync');
    await vm.submitCreate();
    expect(vm.nameError).toEqual(['Enter a name for this key.']);
    expect(deps.createKey).not.toHaveBeenCalled();

    vm.createName = 'CourtReserve';
    vm.createScope = 'read';
    await vm.submitCreate();
    expect(deps.createKey).toHaveBeenCalledWith('org-1', 'CourtReserve', 'read');
    expect(vm.showCreate).toBe(false);
    expect(vm.showSecret).toBe(true);
    expect(vm.issued?.token).toBe('cmk_K1.secret');
    expect(vm.savedConfirmed).toBe(false);

    vm.closeSecret();
    await flushPromises();
    expect(vm.showSecret).toBe(false);
    expect(vm.issued).toBeNull();
  });

  it('copies the key with a toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    deps.createKey.mockResolvedValue({ key, token: 'cmk_K1.secret' });
    const vm = mountPanel().vm as unknown as PanelVm;
    vm.createName = 'CourtReserve';
    await vm.submitCreate();

    await vm.copySecret();

    expect(writeText).toHaveBeenCalledWith('cmk_K1.secret');
    expect(deps.showToast).toHaveBeenCalledWith('success', 'Key copied');
  });

  it('rotates after the confirm and shows the new key', async () => {
    deps.rotateKey.mockResolvedValue({ key, token: 'cmk_K1.new' });
    const vm = mountPanel().vm as unknown as PanelVm;
    vm.rotateTarget = key;

    await vm.confirmRotate();

    expect(deps.rotateKey).toHaveBeenCalledWith('org-1', 'K1');
    expect(vm.rotateTarget).toBeNull();
    expect(vm.issued?.token).toBe('cmk_K1.new');
  });

  it('describes when a key was last used', () => {
    const vm = mountPanel().vm as unknown as PanelVm;
    const today = new Date();
    const utcToday = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    expect(vm.lastUsedLabel({ lastUsedOn: undefined })).toBe('—');
    expect(vm.lastUsedLabel({ lastUsedOn: null })).toBe('Not in the last 30 days');
    expect(vm.lastUsedLabel({ lastUsedOn: utcToday })).toBe('Today');
    expect(vm.lastUsedLabel({ lastUsedOn: new Date(utcToday.getTime() - 3 * 86_400_000) })).toBe('3 days ago');
  });
});
