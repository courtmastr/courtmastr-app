/**
 * When does a waiting match start? (mobile "About 20 min", MyMatch.estimatedStartAt). Pure: the caller gathers the
 * queue rank, the court counts and the average match length.
 *
 * - A match on its court (`ready`) starts now.
 * - A match at queue rank r (1 = next) starts now when r <= free courts. Otherwise it waits
 *   ceil((r - free) / courts) rounds of matches, the first one half an average match away (the courts are busy
 *   with matches that are, on average, half done).
 * - A published planned start later than that estimate wins.
 * - Live and final matches have no estimate.
 */
export interface StartEstimateInput {
  readonly status: 'scheduled' | 'ready' | 'in_progress' | 'completed' | 'walkover' | 'cancelled';
  /** 1-based rank in the waiting queue, or null when the match is not waiting for a court. */
  readonly queueRank: number | null;
  /** Courts that can take a match (not in maintenance). At least 1 is assumed. */
  readonly usableCourts: number;
  /** Usable courts with no match on them right now. */
  readonly freeCourts: number;
  readonly averageMatchMinutes: number;
  /** A published planned start (ISO), if any. */
  readonly plannedStartAt?: string | null;
  readonly nowMs: number;
}

/** Average length of the most recent completed matches, or the fallback when there are none. */
export const averageMatchMinutes = (
  completed: readonly { readonly startedAt?: string | null; readonly completedAt?: string | null }[],
  fallbackMinutes: number,
  sample = 20,
): number => {
  const durations = completed
    .filter((m) => m.startedAt && m.completedAt)
    .sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)))
    .slice(0, sample)
    .map((m) => (Date.parse(String(m.completedAt)) - Date.parse(String(m.startedAt))) / 60_000)
    .filter((minutes) => Number.isFinite(minutes) && minutes > 0 && minutes < 240);
  if (durations.length === 0) return fallbackMinutes;
  return durations.reduce((a, b) => a + b, 0) / durations.length;
};

export const estimateMatchStart = (input: StartEstimateInput): string | null => {
  const planned = input.plannedStartAt ? Date.parse(input.plannedStartAt) : Number.NaN;
  const withPlan = (estimateMs: number): string => new Date(Number.isFinite(planned) && planned > estimateMs ? planned : estimateMs).toISOString();
  if (input.status === 'ready') return new Date(input.nowMs).toISOString();
  if (input.status !== 'scheduled') return null;
  if (input.queueRank === null) return Number.isFinite(planned) ? new Date(planned).toISOString() : null;
  const courts = Math.max(1, Math.floor(input.usableCourts));
  const free = Math.max(0, Math.min(courts, Math.floor(input.freeCourts)));
  const rank = Math.max(1, Math.floor(input.queueRank));
  if (rank <= free) return withPlan(input.nowMs);
  const rounds = Math.ceil((rank - free) / courts);
  const waitMs = (rounds - 0.5) * Math.max(1, input.averageMatchMinutes) * 60_000;
  // Whole minutes: the estimate is a hint, and stable values keep list renders calm.
  const estimateMs = Math.ceil((input.nowMs + waitMs) / 60_000) * 60_000;
  return withPlan(estimateMs);
};
