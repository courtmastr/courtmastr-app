import { computed, onMounted, onUnmounted, ref, type ComputedRef, type Ref } from 'vue';
import type { Match, Registration } from '@/types';
import {
  isCheckInSearchableStatus,
  isFullyCheckedInOn,
  participantIdsOf,
  presentCountOn,
  type CheckInSearchRow,
  type CheckInStatus,
} from '@/features/checkin/composables/checkInTypes';
import { formatCheckInDateKey } from '@courtmastr/domain';
import { formatMatchTime } from '@/utils/dateTime';

export type ScanInput =
  | { kind: 'registration'; value: string }
  | { kind: 'bib'; value: number };

export const parseScanInput = (raw: string): ScanInput | null => {
  const value = raw.trim();
  if (!value) return null;

  if (value.startsWith('reg:')) {
    const registrationId = value.slice(4).trim();
    return registrationId ? { kind: 'registration', value: registrationId } : null;
  }

  if (/^\d+$/.test(value)) {
    return { kind: 'bib', value: Number(value) };
  }

  return { kind: 'registration', value };
};

export interface FrontDeskStatsInput {
  approved: number;
  checkedIn: number;
  noShow: number;
}

export interface FrontDeskStats {
  approvedTotal: number;
  checkedIn: number;
  noShow: number;
  ratePercent: number;
}

export interface FrontDeskThroughput {
  checkInsLastFiveMinutes: number;
  avgSecondsPerCheckIn: number;
}

export const computeFrontDeskStats = (input: FrontDeskStatsInput): FrontDeskStats => {
  const approvedTotal = input.approved + input.checkedIn + input.noShow;
  const ratePercent = approvedTotal > 0 ? Math.round((input.checkedIn / approvedTotal) * 100) : 0;

  return {
    approvedTotal,
    checkedIn: input.checkedIn,
    noShow: input.noShow,
    ratePercent,
  };
};

export interface BatchFailure {
  id: string;
  reason: string;
}

export interface BatchRunResult {
  successIds: string[];
  failed: BatchFailure[];
}

export const makeBatchRunner = (
  mutate: (registrationId: string) => Promise<void>
): ((registrationIds: string[]) => Promise<BatchRunResult>) => {
  return async (registrationIds: string[]): Promise<BatchRunResult> => {
    const successIds: string[] = [];
    const failed: BatchFailure[] = [];

    for (const registrationId of registrationIds) {
      try {
        await mutate(registrationId);
        successIds.push(registrationId);
      } catch (error) {
        failed.push({
          id: registrationId,
          reason: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    return { successIds, failed };
  };
};

export interface ItemUndoToken {
  id: string;
  registrationId: string;
  createdAtMs: number;
  expiresAtMs: number;
  expiresInMs: number;
}

export interface BulkUndoToken {
  id: string;
  registrationIds: string[];
  createdAtMs: number;
  expiresAtMs: number;
  expiresInMs: number;
}

export interface UndoState {
  itemTokens: ItemUndoToken[];
  bulkTokens: BulkUndoToken[];
  startItemUndo: (registrationId: string, expiresInMs: number) => ItemUndoToken;
  startBulkUndo: (registrationIds: string[], expiresInMs: number) => BulkUndoToken;
}

const buildUndoTokenId = (): string => `undo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

export const createUndoState = (): UndoState => {
  const itemTokens: ItemUndoToken[] = [];
  const bulkTokens: BulkUndoToken[] = [];

  const startItemUndo = (registrationId: string, expiresInMs: number): ItemUndoToken => {
    const createdAtMs = Date.now();
    const token: ItemUndoToken = {
      id: buildUndoTokenId(),
      registrationId,
      createdAtMs,
      expiresAtMs: createdAtMs + expiresInMs,
      expiresInMs,
    };
    itemTokens.push(token);
    return token;
  };

  const startBulkUndo = (registrationIds: string[], expiresInMs: number): BulkUndoToken => {
    const createdAtMs = Date.now();
    const token: BulkUndoToken = {
      id: buildUndoTokenId(),
      registrationIds: [...registrationIds],
      createdAtMs,
      expiresAtMs: createdAtMs + expiresInMs,
      expiresInMs,
    };
    bulkTokens.push(token);
    return token;
  };

  return {
    itemTokens,
    bulkTokens,
    startItemUndo,
    startBulkUndo,
  };
};

export interface FrontDeskUrgentItem {
  id: string;
  title: string;
  subtitle: string;
  startsInLabel?: string;
  canCheckIn: boolean;
  disabledReason?: string;
  /** "Checked in" (every player here) or "1 of 2 here" (a pair with one player here). */
  statusLabel?: string;
}

export interface FrontDeskRecentItem {
  id: string;
  name: string;
  detail: string;
  canUndo: boolean;
  undoRemainingMs: number;
}

export interface FrontDeskBulkRow extends CheckInSearchRow {
  bibNumber?: number | null;
}

interface FrontDeskRecentRecord {
  id: string;
  name: string;
  bibNumber?: number | null;
  checkedInAtMs: number;
  undoExpiresAtMs: number;
}

export interface ProcessScanOptions {
  bibStartFrom?: number;
}

export interface ProcessScanResult {
  registrationId: string;
  name: string;
  bibNumber?: number | null;
  /** Doubles: the partner who is not here yet, so the desk can offer "Check in partner too". */
  partnerNotHere?: { playerId: string; name: string } | null;
}

export interface BulkCheckInResult extends BatchRunResult {
  bulkUndoToken: BulkUndoToken | null;
}

export interface UseFrontDeskCheckInWorkflowOptions {
  registrations: Ref<Registration[]>;
  matches: Ref<Match[]>;
  getParticipantName: (registrationId: string) => string;
  /** Individual player name lookup — used to expand doubles into per-player rows */
  getPlayerName?: (playerId: string) => string;
  getCategoryName: (categoryId: string) => string;
  checkInRegistration: (registrationId: string, participantId?: string) => Promise<void>;
  undoCheckInRegistration: (registrationId: string) => Promise<void>;
  /** Gives the player a bib on the server (next free at or above `from`, or the one they hold); returns the number. */
  claimBib: (playerId: string, from: number) => Promise<number>;
  /** False on a volunteer desk, which may not edit registrations: check-in then keeps the existing bib. */
  canAssignBib?: () => boolean;
}

export interface TypedQueryCandidate {
  id: string;
}

export type TypedQueryMatchResult =
  | { type: 'match'; registrationId: string }
  | { type: 'ambiguous'; registrationIds: string[] }
  | { type: 'not_found' };

/** Rule R1: the viewer's local time from the stored instant, the same on every tab. */
const formatTime = (date: Date): string => formatMatchTime(date);

/** Recent Check-ins keeps this many rows, loaded from today's check-ins on page load (survives a reload). */
const RECENT_LIMIT = 10;

const formatMinutesLabel = (minutes: number): string => {
  if (minutes <= 1) return 'Plays now';
  return `Plays in ${minutes} min`;
};

const getCheckInBlockedReason = (registration: Registration | undefined, todayKey: string): string => {
  if (!registration) return 'Not eligible for check-in';
  if (registration.status === 'no_show') return 'Marked as no-show';
  if (registration.status === 'withdrawn') return 'Registration withdrawn';
  if (registration.status === 'rejected') return 'Registration not approved';
  if (registration.status === 'pending') return 'Pending approval';
  if (isFullyCheckedInOn(registration, todayKey)) return 'Already checked in today';
  return 'Not eligible for check-in';
};

const getMatchStartTime = (match: Match): Date | undefined => match.plannedStartAt ?? match.scheduledTime;

interface CheckInEligibleRegistration extends Registration {
  status: CheckInStatus;
}

const isCheckInEligibleRegistration = (
  registration: Registration
): registration is CheckInEligibleRegistration =>
  isCheckInSearchableStatus(registration.status);

const normalizeText = (value: string): string => value.trim().toLowerCase();
const THROUGHPUT_WINDOW_MS = 5 * 60_000;

export const findRegistrationByTypedQuery = (
  query: string,
  registrations: readonly TypedQueryCandidate[],
  getParticipantName: (registrationId: string) => string
): TypedQueryMatchResult => {
  const normalizedQuery = normalizeText(query);
  if (!normalizedQuery) return { type: 'not_found' };

  const idMatch = registrations.find((registration) => normalizeText(registration.id) === normalizedQuery);
  if (idMatch) {
    return { type: 'match', registrationId: idMatch.id };
  }

  const matched = registrations.filter((registration) => normalizeText(getParticipantName(registration.id)).includes(normalizedQuery));
  if (matched.length === 0) return { type: 'not_found' };

  const exactNameMatches = matched.filter((registration) => normalizeText(getParticipantName(registration.id)) === normalizedQuery);
  if (exactNameMatches.length === 1) {
    return { type: 'match', registrationId: exactNameMatches[0].id };
  }

  if (matched.length === 1) {
    return { type: 'match', registrationId: matched[0].id };
  }

  return { type: 'ambiguous', registrationIds: matched.map((registration) => registration.id) };
};

export const useFrontDeskCheckInWorkflow = (
  options: UseFrontDeskCheckInWorkflowOptions
): {
  urgentItems: ComputedRef<FrontDeskUrgentItem[]>;
  recentItems: ComputedRef<FrontDeskRecentItem[]>;
  bulkRows: ComputedRef<FrontDeskBulkRow[]>;
  stats: ComputedRef<FrontDeskStats>;
  throughput: ComputedRef<FrontDeskThroughput>;
  bulkUndoToken: Ref<BulkUndoToken | null>;
  processScan: (raw: string, scanOptions?: ProcessScanOptions) => Promise<ProcessScanResult>;
  checkInOne: (registrationId: string, bibStartFrom?: number) => Promise<ProcessScanResult>;
  bulkCheckIn: (registrationIds: string[], bibStartFrom?: number) => Promise<BulkCheckInResult>;
  undoItem: (registrationId: string) => Promise<void>;
  undoLatest: () => Promise<void>;
  undoBulk: () => Promise<BatchRunResult>;
} => {
  const undoState = createUndoState();
  const nowMs = ref(Date.now());
  const recentRecords = ref<FrontDeskRecentRecord[]>([]);
  const checkInTimestamps = ref<number[]>([]);
  const bulkUndoToken = ref<BulkUndoToken | null>(null);

  let tickTimer: ReturnType<typeof setInterval> | null = null;

  onMounted(() => {
    tickTimer = setInterval(() => {
      nowMs.value = Date.now();
    }, 500);
  });

  onUnmounted(() => {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  });

  const eligibleRegistrations = computed(() =>
    options.registrations.value.filter(isCheckInEligibleRegistration)
  );

  // ---------------------------------------------------------------------------
  // Per-player participant entries — doubles registrations expand to 2 rows
  // ---------------------------------------------------------------------------

  interface ParticipantEntry {
    /** Unique row key: playerId for both singles and doubles */
    id: string;
    registrationId: string;
    playerId: string;
    name: string;
    partnerName?: string; // set for doubles only
    categoryId: string;
    bibNumber?: number | null;
    /** Per-player status: 'checked_in' if this player is physically present */
    status: CheckInStatus;
    isDoubles: boolean;
    /** "1 of 2 here" while only one player of a pair is here. */
    pairLabel: string | null;
  }

  const pairLabelOf = (reg: Registration, todayKey: string): string | null => {
    const total = participantIdsOf(reg).length;
    if (total < 2 || isFullyCheckedInOn(reg, todayKey)) return null;
    const present = presentCountOn(reg, todayKey);
    return present > 0 ? `${present} of ${total} here` : null;
  };

  const resolvePlayerName = (playerId: string, registrationId: string): string => {
    if (options.getPlayerName) return options.getPlayerName(playerId);
    // Fallback for backwards-compat (singles: registrationId→name works fine)
    return options.getParticipantName(registrationId);
  };

  /**
   * Derives whether a player has checked in TODAY from the dailyCheckIns audit log.
   * The registration.status field is no longer reset nightly — daily check-in is
   * determined entirely from dailyCheckIns[today].
   */
  const getPlayerDailyStatus = (
    reg: CheckInEligibleRegistration,
    playerId: string,
    todayKey: string,
  ): CheckInStatus => {
    // Manual no-show is a permanent override (staff action, not a daily thing)
    if (reg.status === 'no_show') return 'no_show';

    const todayEntry = reg.dailyCheckIns?.[todayKey];
    // Every player of the registration is here. checkedInAt alone is the first arrival, not the pair (T-42).
    if (isFullyCheckedInOn(reg, todayKey)) return 'checked_in';
    // Doubles: this player arrived today but partner hasn't yet
    if (reg.partnerPlayerId && todayEntry?.presence?.[playerId]) return 'checked_in';
    // No entry for today → needs check-in, regardless of yesterday's status
    return 'approved';
  };

  const eligibleParticipants = computed<ParticipantEntry[]>(() => {
    const todayKey = formatCheckInDateKey(new Date());
    const result: ParticipantEntry[] = [];
    for (const reg of eligibleRegistrations.value) {
      const isDoubles = !!reg.partnerPlayerId;
      if (!isDoubles) {
        const pid = reg.playerId ?? reg.id;
        result.push({
          id: pid,
          registrationId: reg.id,
          playerId: pid,
          name: resolvePlayerName(pid, reg.id),
          categoryId: reg.categoryId,
          bibNumber: reg.participantBibs?.[pid] ?? reg.bibNumber,
          status: getPlayerDailyStatus(reg, pid, todayKey),
          isDoubles: false,
          pairLabel: null,
        });
      } else {
        const participantIds = [reg.playerId, reg.partnerPlayerId].filter(
          (id): id is string => Boolean(id),
        );
        for (const pid of participantIds) {
          const partnerId = participantIds.find((id) => id !== pid);
          const partnerName = partnerId && options.getPlayerName
            ? options.getPlayerName(partnerId)
            : undefined;
          result.push({
            id: pid,
            registrationId: reg.id,
            playerId: pid,
            name: options.getPlayerName ? options.getPlayerName(pid) : pid,
            partnerName,
            categoryId: reg.categoryId,
            bibNumber: reg.participantBibs?.[pid] ?? null,
            status: getPlayerDailyStatus(reg, pid, todayKey),
            isDoubles: true,
            pairLabel: pairLabelOf(reg, todayKey),
          });
        }
      }
    }
    return result;
  });

  // One person per player across their division entries (QA-06): a player in singles and doubles is one arrival.
  // Here as soon as any entry is checked in (a check-in covers all of them), a no-show only when every entry is.
  const people = computed(() => {
    const byPlayer = new Map<string, ParticipantEntry[]>();
    for (const entry of eligibleParticipants.value) byPlayer.set(entry.playerId, [...(byPlayer.get(entry.playerId) ?? []), entry]);
    return [...byPlayer.values()].map((entries) => {
      const status: CheckInStatus = entries.some((e) => e.status === 'checked_in')
        ? 'checked_in'
        : entries.every((e) => e.status === 'no_show') ? 'no_show' : 'approved';
      return { entries, status };
    });
  });

  // Counted in people, not entries (item 26, QA-06): the header, Bulk and History show the same number.
  const stats = computed(() => {
    const noShow = people.value.filter((p) => p.status === 'no_show').length;
    const checkedIn = people.value.filter((p) => p.status === 'checked_in').length;
    const approved = people.value.filter((p) => p.status === 'approved').length;
    return computeFrontDeskStats({ approved, checkedIn, noShow });
  });

  const throughput = computed<FrontDeskThroughput>(() => {
    const windowStartMs = nowMs.value - THROUGHPUT_WINDOW_MS;
    const recentWindow = checkInTimestamps.value
      .filter((timestamp) => timestamp >= windowStartMs)
      .sort((a, b) => a - b);

    if (recentWindow.length < 2) {
      return {
        checkInsLastFiveMinutes: recentWindow.length,
        avgSecondsPerCheckIn: 0,
      };
    }

    const totalDurationMs = recentWindow[recentWindow.length - 1] - recentWindow[0];
    const avgSecondsPerCheckIn = Math.round(totalDurationMs / (recentWindow.length - 1) / 1000);

    return {
      checkInsLastFiveMinutes: recentWindow.length,
      avgSecondsPerCheckIn,
    };
  });

  const urgentItems = computed<FrontDeskUrgentItem[]>(() => {
    const now = nowMs.value;
    const windowEnd = now + 30 * 60_000;
    const byRegistration = new Map<string, { startAtMs: number; categoryId: string }>();

    for (const match of options.matches.value) {
      const start = getMatchStartTime(match);
      if (!start) continue;
      const startAtMs = start.getTime();
      if (startAtMs < now || startAtMs > windowEnd) continue;
      if (match.status === 'completed' || match.status === 'walkover' || match.status === 'cancelled') continue;

      const participantIds = [match.participant1Id, match.participant2Id].filter(Boolean) as string[];
      for (const registrationId of participantIds) {
        const existing = byRegistration.get(registrationId);
        if (!existing || startAtMs < existing.startAtMs) {
          byRegistration.set(registrationId, {
            startAtMs,
            categoryId: match.categoryId,
          });
        }
      }
    }

    const todayKey = formatCheckInDateKey(new Date());

    return [...byRegistration.entries()]
      .map(([registrationId, data]) => {
        const registration = options.registrations.value.find((item) => item.id === registrationId);
        const checkedInToday = !!registration && isFullyCheckedInOn(registration, todayKey);
        const canCheckIn =
          !!registration &&
          registration.status !== 'no_show' &&
          registration.status !== 'withdrawn' &&
          registration.status !== 'rejected' &&
          registration.status !== 'pending' &&
          !checkedInToday;
        const disabledReason = canCheckIn ? undefined : getCheckInBlockedReason(registration, todayKey);
        const minutesAway = Math.max(0, Math.ceil((data.startAtMs - now) / 60_000));
        return {
          id: registrationId,
          title: options.getParticipantName(registrationId),
          subtitle: `${formatTime(new Date(data.startAtMs))} • ${options.getCategoryName(data.categoryId)}`,
          startsInLabel: formatMinutesLabel(minutesAway),
          canCheckIn,
          disabledReason: checkedInToday ? undefined : disabledReason,
          statusLabel: checkedInToday ? 'Checked in' : (registration ? pairLabelOf(registration, todayKey) ?? undefined : undefined),
          startAtMs: data.startAtMs,
        };
      })
      .sort((a, b) => {
        if (a.startAtMs !== b.startAtMs) return a.startAtMs - b.startAtMs;
        if (a.canCheckIn !== b.canCheckIn) return a.canCheckIn ? -1 : 1;
        return a.title.localeCompare(b.title);
      })
      .map(({ startAtMs, ...item }) => item);
  });

  /** Today's earlier check-ins, so Recent Check-ins survives a reload (item 26). They cannot be undone from here. */
  const recordsFromToday = computed<FrontDeskRecentRecord[]>(() => {
    const todayKey = formatCheckInDateKey(new Date());
    const records: FrontDeskRecentRecord[] = [];
    for (const reg of eligibleRegistrations.value) {
      const at = reg.dailyCheckIns?.[todayKey]?.checkedInAt;
      if (!at || presentCountOn(reg, todayKey) === 0) continue;
      const names = eligibleParticipants.value
        .filter((e) => e.registrationId === reg.id && e.status === 'checked_in')
        .map((e) => e.name);
      records.push({
        id: reg.id,
        name: names.join(' / ') || options.getParticipantName(reg.id),
        bibNumber: reg.bibNumber,
        checkedInAtMs: at.getTime(),
        undoExpiresAtMs: 0,
      });
    }
    return records.sort((a, b) => b.checkedInAtMs - a.checkedInAtMs);
  });

  // Undo stays available for the latest check-in of this session until the next one (no time limit).
  const recentItems = computed<FrontDeskRecentItem[]>(() => {
    const sessionIds = new Set(recentRecords.value.map((record) => record.id));
    const all = [...recentRecords.value, ...recordsFromToday.value.filter((record) => !sessionIds.has(record.id))];
    return all.slice(0, RECENT_LIMIT).map((record, index) => {
      const timeLabel = formatTime(new Date(record.checkedInAtMs));
      const bibLabel = record.bibNumber ? `Bib ${record.bibNumber}` : 'No bib';
      return {
        id: record.id,
        name: record.name,
        detail: `${bibLabel} • ${timeLabel}`,
        canUndo: index === 0 && sessionIds.has(record.id) && record.undoExpiresAtMs > 0,
        undoRemainingMs: 0,
      };
    });
  });

  // One row per person, their divisions listed together (QA-06): selecting them selects one arrival.
  const bulkRows = computed<FrontDeskBulkRow[]>(() =>
    people.value
      .map(({ entries, status }) => {
        const [first] = entries;
        const distinct = (values: (string | null | undefined)[]): string[] => [...new Set(values.filter((v): v is string => Boolean(v)))];
        const partners = distinct(entries.map((e) => e.partnerName));
        return {
          id: first.id,
          name: first.name,
          partnerName: partners.length > 0 ? partners.join(', ') : null,
          category: distinct(entries.map((e) => options.getCategoryName(e.categoryId))).join(', '),
          bibNumber: entries.find((e) => e.bibNumber)?.bibNumber ?? first.bibNumber,
          status,
          playerId: first.playerId,
          pairLabel: entries.find((e) => e.status === 'approved' && e.pairLabel)?.pairLabel ?? null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  );

const assignBibIfNeeded = async (
    playerId: string,
    existingBibNumber: number | null | undefined,
    bibStartFrom: number,
  ): Promise<number | null> => {
    if (existingBibNumber && existingBibNumber > 0) return existingBibNumber;
    if (options.canAssignBib && !options.canAssignBib()) return existingBibNumber ?? null;
    // The server picks the number (one winner when two desks race), never the client.
    return options.claimBib(playerId, bibStartFrom);
  };

  const pushRecentCheckIn = (entry: ParticipantEntry, bibNumber: number | null): void => {
    // Undo still operates at registration level (reverts the whole registration). It has no time limit: the next
    // check-in replaces it.
    const token = undoState.startItemUndo(entry.registrationId, Number.POSITIVE_INFINITY);
    const nextRecord: FrontDeskRecentRecord = {
      id: entry.registrationId,
      name: entry.name,
      bibNumber,
      checkedInAtMs: token.createdAtMs,
      undoExpiresAtMs: token.expiresAtMs,
    };

    recentRecords.value = [nextRecord, ...recentRecords.value.filter((record) => record.id !== entry.registrationId)].slice(0, RECENT_LIMIT);
    const minTimestamp = token.createdAtMs - THROUGHPUT_WINDOW_MS;
    checkInTimestamps.value = [
      ...checkInTimestamps.value.filter((timestamp) => timestamp >= minTimestamp),
      token.createdAtMs,
    ];
  };

  /**
   * Check in a participant by their unique row ID and automatically check them
   * in across ALL their other registrations for today.
   *
   * A player who competes in 3 categories only needs to physically arrive once —
   * one check-in covers all their events for the day.
   *
   * - For search-result rows (id = playerId): cascades to all registrations for
   *   that player. Doubles registrations stamp only this player's presence.
   * - For urgent-item rows (id = registrationId): checks in the whole registration
   *   as before (no cascade, since we may not have a specific playerId).
   */
  const checkInOne = async (id: string, bibStartFrom = 101): Promise<ProcessScanResult> => {
    // Resolve by playerId first (per-player search rows), then by registrationId (urgent items)
    let entry = eligibleParticipants.value.find((e) => e.playerId === id);
    const isPlayerLevel = !!entry;
    if (!entry) {
      entry = eligibleParticipants.value.find((e) => e.registrationId === id);
    }
    if (!entry) throw new Error('No matching participant for scanned code');
    if (entry.status === 'checked_in') throw new Error('Already checked in today');
    if (entry.status !== 'approved') throw new Error('Only approved participants can be checked in');

    const bibNumber = await assignBibIfNeeded(entry.playerId, entry.bibNumber, bibStartFrom);

    if (isPlayerLevel) {
      // Cascade: check in this player across ALL their registrations that still need check-in today
      const allEntriesForPlayer = eligibleParticipants.value.filter(
        (e) => e.playerId === entry!.playerId && e.status === 'approved',
      );
      for (const e of allEntriesForPlayer) {
        // Doubles: stamp this player's presence only; singles: no participantId needed
        const participantId = e.isDoubles ? e.playerId : undefined;
        await options.checkInRegistration(e.registrationId, participantId);
      }
    } else {
      // Registration-level (urgent items): check in the whole registration at once
      await options.checkInRegistration(entry.registrationId, undefined);
    }

    pushRecentCheckIn(entry, bibNumber);

    // Doubles checked in per player: name the partner who is not here yet.
    const checkedIn = entry;
    const partner = isPlayerLevel && checkedIn.isDoubles
      ? eligibleParticipants.value.find((e) => e.registrationId === checkedIn.registrationId && e.playerId !== checkedIn.playerId)
      : undefined;
    const partnerNotHere = partner && partner.status === 'approved' ? { playerId: partner.playerId, name: partner.name } : null;

    return {
      registrationId: entry.registrationId,
      name: entry.name,
      bibNumber,
      partnerNotHere,
    };
  };

  const processScan = async (raw: string, scanOptions: ProcessScanOptions = {}): Promise<ProcessScanResult> => {
    const parsed = parseScanInput(raw);
    if (!parsed) throw new Error('No matching participant for scanned code');

    let entry: ParticipantEntry | undefined;

    if (parsed.kind === 'bib') {
      // A bib belongs to one person (slice 2a): check in that person in a registration still waiting.
      const holders = eligibleParticipants.value.filter((e) => e.bibNumber === parsed.value);
      if (holders.length === 0) throw new Error('No matching participant for scanned code');
      entry = holders.find((e) => e.status === 'approved');
      if (!entry) throw new Error('Ambiguous bib number. Multiple participants found');
    } else {
      // Text / registration-ID input
      const query = normalizeText(parsed.value);

      // Exact registration-ID match → check in first available player
      const regIdMatch = eligibleParticipants.value.find((e) => normalizeText(e.registrationId) === query);
      if (regIdMatch) {
        const available = eligibleParticipants.value.find(
          (e) => e.registrationId === regIdMatch.registrationId && e.status === 'approved',
        );
        entry = available ?? regIdMatch;
      }

      if (!entry) {
        // Name match (per-player)
        const byName = eligibleParticipants.value.filter((e) =>
          normalizeText(e.name).includes(query),
        );
        if (byName.length === 0) throw new Error('No matching participant for scanned code');
        const exactMatches = byName.filter((e) => normalizeText(e.name) === query);
        if (exactMatches.length === 1) {
          entry = exactMatches[0];
        } else if (byName.length === 1) {
          entry = byName[0];
        } else {
          throw new Error(
            'Multiple participants match this name. Type more of the name or use bib number.',
          );
        }
      }
    }

    if (!entry) throw new Error('No matching participant for scanned code');
    return checkInOne(entry.id, scanOptions.bibStartFrom ?? 101);
  };

  const bulkCheckIn = async (registrationIds: string[], bibStartFrom = 101): Promise<BulkCheckInResult> => {
    const runBatch = makeBatchRunner(async (registrationId: string) => {
      await checkInOne(registrationId, bibStartFrom);
    });

    // A person listed twice is one arrival: the first check-in covers all their entries (QA-06).
    const result = await runBatch([...new Set(registrationIds)]);
    bulkUndoToken.value = result.successIds.length > 0 ? undoState.startBulkUndo(result.successIds, 10000) : null;

    return {
      ...result,
      bulkUndoToken: bulkUndoToken.value,
    };
  };

  const undoItem = async (registrationId: string): Promise<void> => {
    const recent = recentItems.value.find((item) => item.id === registrationId);
    if (!recent) throw new Error('Undo target not found');
    if (!recent.canUndo) throw new Error('Only the latest check-in can be undone');

    await options.undoCheckInRegistration(registrationId);
    recentRecords.value = recentRecords.value.filter((record) => record.id !== registrationId);
  };

  const undoLatest = async (): Promise<void> => {
    const latestUndoable = recentItems.value.find((item) => item.canUndo);
    if (!latestUndoable) throw new Error('No recent check-in available to undo');
    await undoItem(latestUndoable.id);
  };

  const undoBulk = async (): Promise<BatchRunResult> => {
    if (!bulkUndoToken.value) throw new Error('No bulk undo available');
    if (bulkUndoToken.value.expiresAtMs <= nowMs.value) {
      bulkUndoToken.value = null;
      throw new Error('Bulk undo window expired');
    }

    const runBatch = makeBatchRunner(async (registrationId: string) => {
      await options.undoCheckInRegistration(registrationId);
    });

    const result = await runBatch(bulkUndoToken.value.registrationIds);
    bulkUndoToken.value = null;
    return result;
  };

  return {
    urgentItems,
    recentItems,
    bulkRows,
    stats,
    throughput,
    bulkUndoToken,
    processScan,
    checkInOne,
    bulkCheckIn,
    undoItem,
    undoLatest,
    undoBulk,
  };
};
