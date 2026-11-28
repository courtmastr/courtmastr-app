// TBD schedule placeholders ("QF 10:00 AM - 12:00 PM") for rounds whose participants are not known yet
// (/tournaments/{id}/tbd-schedule). They are published with the public snapshot and the public schedule.
import { ref, type Ref } from 'vue';
import { api, call, collectPages, newIdempotencyKey, toDate, type Schema } from '@/services/api';
import type { TbdScheduleEntry } from '@/types';
import { logger } from '@/utils/logger';

const mapTbdEntry = (e: Schema<'TbdScheduleEntry'>): TbdScheduleEntry => ({
  id: e.id,
  categoryId: e.categoryId,
  roundLabel: e.roundLabel,
  startTime: e.startTime,
  endTime: e.endTime,
  ...(e.court ? { court: e.court } : {}),
  createdAt: toDate(e.createdAt) ?? new Date(),
  createdBy: e.createdBy ?? '',
});

export function useTbdSchedule(): {
  entries: Ref<TbdScheduleEntry[]>;
  loading: Ref<boolean>;
  loadTbdEntries: (tournamentId: string) => Promise<void>;
  addTbdEntry: (tournamentId: string, entry: Omit<TbdScheduleEntry, 'id' | 'createdAt' | 'createdBy'>) => Promise<void>;
  removeTbdEntry: (tournamentId: string, entryId: string) => Promise<void>;
} {
  const entries = ref<TbdScheduleEntry[]>([]);
  const loading = ref(false);

  async function loadTbdEntries(tournamentId: string): Promise<void> {
    loading.value = true;
    try {
      const items = await collectPages((cursor) =>
        call(api.GET('/tournaments/{tournamentId}/tbd-schedule', { params: { path: { tournamentId }, query: { cursor, limit: 100 } } }), { toast: false }),
      );
      entries.value = items.map(mapTbdEntry);
    } catch (err) {
      // Callers see empty entries; the panel still works without placeholders.
      logger.error('Error loading TBD schedule entries:', err);
    } finally {
      loading.value = false;
    }
  }

  async function addTbdEntry(
    tournamentId: string,
    entry: Omit<TbdScheduleEntry, 'id' | 'createdAt' | 'createdBy'>
  ): Promise<void> {
    const created = await call(
      api.POST('/tournaments/{tournamentId}/tbd-schedule', {
        params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          categoryId: entry.categoryId,
          roundLabel: entry.roundLabel,
          startTime: entry.startTime,
          endTime: entry.endTime,
          ...(entry.court ? { court: entry.court } : {}),
        },
      }),
      { toast: 'Failed to add the TBD slot' },
    );
    entries.value.push(mapTbdEntry(created));
  }

  async function removeTbdEntry(tournamentId: string, entryId: string): Promise<void> {
    await call(
      api.DELETE('/tournaments/{tournamentId}/tbd-schedule/{entryId}', { params: { path: { tournamentId, entryId } } }),
      { toast: 'Failed to remove the TBD slot' },
    );
    entries.value = entries.value.filter((e) => e.id !== entryId);
  }

  return { entries, loading, loadTbdEntries, addTbdEntry, removeTbdEntry };
}
