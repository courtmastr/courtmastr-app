// Rough wait for a player's next match. Always an estimate ("about 20 min"), never an exact time.
const MINUTE = 60_000;

export const formatWait = (estimatedStartAt: string | null | undefined, now: number, queuePosition?: number | null): string | null => {
  if (estimatedStartAt) {
    const at = Date.parse(estimatedStartAt);
    if (!Number.isNaN(at)) {
      const minutes = Math.round((at - now) / MINUTE);
      if (minutes <= 2) return 'any minute now';
      if (minutes < 60) return `about ${Math.max(5, Math.round(minutes / 5) * 5)} min`;
      const hours = Math.round(minutes / 30) / 2;
      return `about ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
    }
  }
  if (typeof queuePosition === 'number') {
    if (queuePosition <= 0) return 'any minute now';
    return queuePosition === 1 ? 'next in line' : `${queuePosition} matches ahead`;
  }
  return null;
};
