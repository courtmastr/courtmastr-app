import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { markAppUpdateReady, registerReloadBlocker, useAppUpdate } from '@/composables/useAppUpdate';

describe('useAppUpdate (spec 06 6d)', () => {
  it('flags a new version and reloads only when nothing is unsent', () => {
    const update = useAppUpdate();
    expect(update.updateReady.value).toBe(false);
    markAppUpdateReady();
    expect(update.updateReady.value).toBe(true);

    const queued = ref(3);
    const unregister = registerReloadBlocker(() => queued.value);
    const reload = vi.fn();
    expect(update.unsentCount.value).toBe(3);
    expect(update.reloadNow(reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();

    queued.value = 0;
    expect(update.reloadNow(reload)).toBe(true);
    expect(reload).toHaveBeenCalledOnce();

    unregister();
    update.dismiss();
    expect(update.updateReady.value).toBe(false);
  });

  it('turns the next navigation into a full page load once a new version is ready', () => {
    const update = useAppUpdate();
    const assign = vi.fn();
    expect(update.fullLoadOnNavigation('/players', assign)).toBe(false);

    markAppUpdateReady();
    const queued = ref(2);
    const unregister = registerReloadBlocker(() => queued.value);
    expect(update.fullLoadOnNavigation('/players', assign)).toBe(false);

    queued.value = 0;
    expect(update.fullLoadOnNavigation('/players', assign)).toBe(true);
    expect(assign).toHaveBeenCalledWith('/players');

    unregister();
    update.dismiss();
  });
});
