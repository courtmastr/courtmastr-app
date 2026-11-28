// Opens the public tournament store for a view and tracks the read models it shows, for as long as it is mounted.
// The route parameter may be a slug (/t/:slug) or a legacy tournamentId (/tournaments/:id/..., /overlay/:id/...).
import { onMounted, onUnmounted, ref, watch, type Ref } from 'vue';
import { usePublicTournamentStore, type PublicResource } from '@/stores/publicTournament';

export interface PublicTournamentView {
  readonly store: ReturnType<typeof usePublicTournamentStore>;
  /** True until the tournament and the first answers of the tracked models arrived. */
  readonly initializing: Ref<boolean>;
  /** Tracks more models (e.g. the bracket of the selected category); they are untracked on unmount. */
  readonly trackMore: (resources: readonly PublicResource[]) => Promise<void>;
  readonly untrackMore: (resources: readonly PublicResource[]) => void;
}

export const usePublicTournament = (
  slugOrId: () => string,
  resources: readonly PublicResource[],
): PublicTournamentView => {
  const store = usePublicTournamentStore();
  const initializing = ref(true);
  const extra: PublicResource[] = [];

  const start = async (): Promise<void> => {
    initializing.value = true;
    const value = slugOrId();
    const tracking = store.track(resources);
    const opened = value ? await store.open(value) : false;
    if (opened) await tracking;
    initializing.value = false;
  };

  const trackMore = async (more: readonly PublicResource[]): Promise<void> => {
    extra.push(...more);
    await store.track(more);
  };

  const untrackMore = (less: readonly PublicResource[]): void => {
    for (const r of less) {
      const index = extra.indexOf(r);
      if (index >= 0) extra.splice(index, 1);
    }
    store.untrack(less);
  };

  onMounted(() => {
    void start();
  });

  watch(slugOrId, (next, previous) => {
    if (next && next !== previous) void start();
  });

  onUnmounted(() => {
    store.untrack([...resources, ...extra]);
    store.close();
  });

  return { store, initializing, trackMore, untrackMore };
};
