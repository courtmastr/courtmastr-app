/**
 * Time-first scheduling algorithm (pure).
 * Moved from src/composables/useTimeScheduler.ts (ADR-001 E4); the Firestore
 * save/publish helpers stay in the composable.
 *
 * concurrency  = number of simultaneous matches (defaults to active court count).
 *                Modelled as N "virtual slots", each with its own next-available time.
 * bufferMinutes = gap added after a match ends before the same virtual slot is reused.
 * lockedTime   = if true on a match_scores doc, the scheduler skips that match.
 */

export interface UnscheduledMatch {
  matchId: string;
  reason?: string;
  details?: Record<string, unknown>;
}

export interface TimeScheduleConfig {
  startTime: Date;
  endTime?: Date;
  matchDurationMinutes: number;
  bufferMinutes: number;
  concurrency: number;
  minRestTimeMinutes: number;
}

export interface PlannedMatch {
  matchId: string;
  plannedStartAt: Date;
  plannedEndAt: Date;
}

export interface TimeScheduleResult {
  planned: PlannedMatch[];
  unscheduled: UnscheduledMatch[];
  scheduleVersion: number;
  stats: {
    totalMatches: number;
    plannedCount: number;
    unscheduledCount: number;
    estimatedEndTime: Date | null;
  };
}

// ============================================================
// Pure scheduling function (no Firebase, easily unit-tested)
// ============================================================

/**
 * A minimal match shape required by the scheduler.
 * Full Match objects also satisfy this.
 */
export interface SchedulableMatch {
  id: string;
  round: number;
  matchNumber: number;
  groupId?: string;       // pool / round-robin group identifier
  participant1Id?: string;
  participant2Id?: string;
  lockedTime?: boolean;
  plannedStartAt?: Date;  // existing planned time (skipped if lockedTime)
  schedulingEpoch?: number;
}

/**
 * Annotate each match with a `schedulingEpoch` using greedy player-conflict
 * graph coloring.  Epoch 0 = all matches where no participant has yet been
 * assigned a time slot.  Epoch N = matches whose participants last played at
 * epoch N-1.  Matches within the same epoch share no participants and can
 * therefore run concurrently without violating player rest.
 *
 * TBD matches (no participants) always receive epoch 0.
 * Input order does not affect output — the function sorts by round/matchNumber internally.
 */
export function computeEpochs(matches: SchedulableMatch[]): SchedulableMatch[] {
  // participantId → set of epochs already used by that participant
  const participantEpochs = new Map<string, Set<number>>();
  // Sort by round then matchNumber so epoch assignment reflects scheduling order
  // regardless of the order matches are provided by the caller.
  const ordered = [...matches].sort((a, b) =>
    a.round !== b.round ? a.round - b.round : a.matchNumber - b.matchNumber
  );

  return ordered.map(match => {
    const pids = [match.participant1Id, match.participant2Id].filter(Boolean) as string[];

    // Union of all epochs already used by either participant
    const usedEpochs = new Set<number>();
    for (const pid of pids) {
      const epochs = participantEpochs.get(pid);
      if (epochs) {
        for (const e of epochs) usedEpochs.add(e);
      }
    }

    // Smallest non-negative integer not in usedEpochs
    let epoch = 0;
    while (usedEpochs.has(epoch)) epoch++;

    // Record this epoch for each participant
    for (const pid of pids) {
      if (!participantEpochs.has(pid)) participantEpochs.set(pid, new Set());
      participantEpochs.get(pid)!.add(epoch);
    }

    return { ...match, schedulingEpoch: epoch };
  });
}

export function scheduleTimes(
  matches: SchedulableMatch[],
  config: TimeScheduleConfig
): TimeScheduleResult {
  const { startTime, matchDurationMinutes, bufferMinutes, concurrency, minRestTimeMinutes } = config;
  const endTime = config.endTime;
  const matchDurationMs = matchDurationMinutes * 60_000;
  const restMs = minRestTimeMinutes * 60_000;

  // N virtual slots, each tracks its next available start time
  const virtualSlots: number[] = Array(Math.max(1, concurrency)).fill(startTime.getTime());
  // participantId → their earliest next available (after rest)
  const teamRestMap = new Map<string, number>();

  const planned: PlannedMatch[] = [];
  const unscheduled: UnscheduledMatch[] = [];

  // Sort: epoch-first so all pool round-1 matches across all groups compete for courts
  // simultaneously before any round-2 match is considered.  When schedulingEpoch is absent
  // (undefined), the match sorts last within the epoch dimension and falls through to the
  // group-first stable tie-break — preserving existing behaviour for un-annotated callers.
  const sorted = [...matches].sort((a, b) => {
    const aEpoch = a.schedulingEpoch ?? Infinity;
    const bEpoch = b.schedulingEpoch ?? Infinity;
    if (aEpoch !== bEpoch) return aEpoch - bEpoch;
    // Within same epoch: pool matches (have groupId) before bracket matches (no groupId)
    const aIsPool = a.groupId !== undefined;
    const bIsPool = b.groupId !== undefined;
    if (aIsPool !== bIsPool) return aIsPool ? -1 : 1;
    // Stable tie-break: group order, then match number
    const aGroup = a.groupId ?? '\uffff';
    const bGroup = b.groupId ?? '\uffff';
    if (aGroup !== bGroup) return aGroup < bGroup ? -1 : 1;
    return a.matchNumber - b.matchNumber;
  });

  for (const match of sorted) {
    // Skip matches with lockedTime — preserve their existing planned times
    if (match.lockedTime) continue;

    const pids = [match.participant1Id, match.participant2Id].filter(Boolean) as string[];

    // 1. Earliest start from participant rest constraints
    let earliestStart = startTime.getTime();
    for (const pid of pids) {
      const lastEnd = teamRestMap.get(pid);
      if (lastEnd !== undefined) {
        const restEnd = lastEnd + restMs;
        if (restEnd > earliestStart) earliestStart = restEnd;
      }
    }

    // 2. Find virtual slot with earliest potential start >= earliestStart
    let bestSlotIdx = 0;
    let bestPotential = Math.max(virtualSlots[0], earliestStart);
    for (let i = 1; i < virtualSlots.length; i++) {
      const potential = Math.max(virtualSlots[i], earliestStart);
      if (potential < bestPotential) {
        bestPotential = potential;
        bestSlotIdx = i;
      }
    }

    const plannedStart = bestPotential;
    const plannedEnd = plannedStart + matchDurationMs;

    // 3. End-time boundary check
    if (endTime && plannedEnd > endTime.getTime()) {
      unscheduled.push({
        matchId: match.id,
        reason: `No available time slot before end of day (match would end at ${new Date(plannedEnd).toLocaleTimeString()})`,
        details: { estimatedEnd: new Date(plannedEnd), tournamentEnd: endTime },
      });
      continue;
    }

    // 4. Commit
    virtualSlots[bestSlotIdx] = plannedEnd + bufferMinutes * 60_000;
    for (const pid of pids) teamRestMap.set(pid, plannedEnd);
    planned.push({
      matchId: match.id,
      plannedStartAt: new Date(plannedStart),
      plannedEndAt: new Date(plannedEnd),
    });
  }

  const scheduleVersion = Math.floor(Date.now() / 1000);
  const estimatedEndTime = planned.length > 0
    ? planned.reduce<Date | null>((latest, m) =>
        latest === null || m.plannedEndAt > latest ? m.plannedEndAt : latest, null)
    : null;

  return {
    planned,
    unscheduled,
    scheduleVersion,
    stats: {
      totalMatches: matches.length,
      plannedCount: planned.length,
      unscheduledCount: unscheduled.length,
      estimatedEndTime,
    },
  };
}
