// "New version, reload" (spec 06 6d). The new service worker takes over at once (skipWaiting + clientsClaim); an open
// page is told through a snackbar and never reloads mid-screen. The next in-app navigation becomes a full page load
// instead, so a stale bundle never outlives one click. A page with unsent work (the scorer's outbox) registers a
// blocker, and both the reload and the full-load navigation wait until that work reaches zero.
import { computed, ref, type ComputedRef, type Ref } from 'vue';

type PendingCount = () => number;

const updateReady = ref(false);
const blockers = ref<PendingCount[]>([]);

/** Called on a service worker controller change while a page was already controlled. */
export const markAppUpdateReady = (): void => {
  updateReady.value = true;
};

/** Register a source of unsent work (returns the number of unsent items). Returns the unregister function. */
export const registerReloadBlocker = (pending: PendingCount): (() => void) => {
  blockers.value = [...blockers.value, pending];
  return () => {
    blockers.value = blockers.value.filter((b) => b !== pending);
  };
};

export interface AppUpdate {
  readonly updateReady: Ref<boolean>;
  readonly unsentCount: ComputedRef<number>;
  /** Reloads unless unsent work remains; returns whether it reloaded. */
  reloadNow: (reload?: () => void) => boolean;
  dismiss: () => void;
  /** On a pending update with nothing unsent, loads `target` as a full page; returns whether it did. */
  fullLoadOnNavigation: (target: string, assign?: (url: string) => void) => boolean;
}

export const useAppUpdate = (): AppUpdate => {
  const unsentCount = computed(() => blockers.value.reduce((sum, pending) => sum + pending(), 0));
  const reloadNow = (reload: () => void = () => window.location.reload()): boolean => {
    if (unsentCount.value > 0) return false;
    reload();
    return true;
  };
  const dismiss = (): void => {
    updateReady.value = false;
  };
  const fullLoadOnNavigation = (
    target: string,
    assign: (url: string) => void = (url) => window.location.assign(url),
  ): boolean => {
    if (!updateReady.value || unsentCount.value > 0) return false;
    assign(target);
    return true;
  };
  return { updateReady, unsentCount, reloadNow, dismiss, fullLoadOnNavigation };
};
