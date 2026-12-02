import { ref, type Ref } from 'vue';
import { fetchPublicOpenTournaments, type PublicOpenTournament } from '@/services/publicReadModels';
import { logger } from '@/utils/logger';

export interface UseOpenTournaments {
  items: Ref<PublicOpenTournament[]>;
  load: () => Promise<void>;
}

/** Tournaments open for registration across orgs (issue 261), from the public read model. */
export const useOpenTournaments = (): UseOpenTournaments => {
  const items = ref<PublicOpenTournament[]>([]);

  const load = async (): Promise<void> => {
    try {
      const result = await fetchPublicOpenTournaments();
      items.value = result.kind === 'fresh' ? result.data.items : [];
    } catch (err) {
      // The section is optional on the dashboard: a failed read leaves it out instead of blocking the page.
      logger.error('Error loading tournaments open for registration:', err);
      items.value = [];
    }
  };

  return { items, load };
};
