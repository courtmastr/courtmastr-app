// Per-device rally log for the web score pad (#280). The server keeps the score, not the order of rallies, so the
// pad remembers which side won each rally of the game, where serving started, and whether the sides are swapped.
// Kept in localStorage as a per-device convenience: when it is missing (another device, cleared storage) the pad
// asks who is serving and carries on from there.
import { ref, watch, type Ref } from 'vue';
import type { RallySide, ServeAnchor } from '@courtmastr/domain';

export interface GameRallyLog {
  anchor: ServeAnchor | null;
  rallies: RallySide[];
}

export interface MatchRallyLog {
  games: Record<number, GameRallyLog>;
  swapped: boolean;
}

const STORAGE_PREFIX = 'courtmastr:rally-log:';

const emptyLog = (): MatchRallyLog => ({ games: {}, swapped: false });

const isSide = (value: unknown): value is RallySide => value === 'participant1' || value === 'participant2';

const readLog = (matchId: string): MatchRallyLog => {
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${matchId}`);
    if (!raw) return emptyLog();
    const parsed = JSON.parse(raw) as Partial<MatchRallyLog>;
    const games: Record<number, GameRallyLog> = {};
    for (const [key, value] of Object.entries(parsed.games ?? {})) {
      const rallies = Array.isArray(value?.rallies) ? value.rallies.filter(isSide) : [];
      games[Number(key)] = { anchor: value?.anchor ?? null, rallies };
    }
    return { games, swapped: parsed.swapped === true };
  } catch (err) {
    console.warn('Rally log unavailable on this device:', err);
    return emptyLog();
  }
};

const writeLog = (matchId: string, log: MatchRallyLog): void => {
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${matchId}`, JSON.stringify(log));
  } catch (err) {
    console.warn('Could not save the rally log on this device:', err);
  }
};

export interface RallyLogApi {
  log: Ref<MatchRallyLog>;
  gameLog: (gameNumber: number) => GameRallyLog;
  setAnchor: (gameNumber: number, anchor: ServeAnchor | null) => void;
  setRallies: (gameNumber: number, rallies: RallySide[]) => void;
  recordRally: (gameNumber: number, side: RallySide) => void;
  setSwapped: (swapped: boolean) => void;
}

export const useRallyLog = (matchId: Ref<string>): RallyLogApi => {
  const log = ref<MatchRallyLog>(readLog(matchId.value));

  watch(matchId, (id) => {
    log.value = readLog(id);
  });

  const save = (): void => writeLog(matchId.value, log.value);

  const gameLog = (gameNumber: number): GameRallyLog => log.value.games[gameNumber] ?? { anchor: null, rallies: [] };

  const update = (gameNumber: number, change: Partial<GameRallyLog>): void => {
    log.value = { ...log.value, games: { ...log.value.games, [gameNumber]: { ...gameLog(gameNumber), ...change } } };
    save();
  };

  return {
    log,
    gameLog,
    setAnchor: (gameNumber, anchor) => update(gameNumber, { anchor, rallies: [] }),
    setRallies: (gameNumber, rallies) => update(gameNumber, { rallies }),
    recordRally: (gameNumber, side) => update(gameNumber, { rallies: [...gameLog(gameNumber).rallies, side] }),
    setSwapped: (swapped) => {
      log.value = { ...log.value, swapped };
      save();
    },
  };
};
