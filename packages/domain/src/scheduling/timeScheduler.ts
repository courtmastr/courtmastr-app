/**
 * Time-first scheduling algorithm (pure).
 * Moved from src/composables/useTimeScheduler.ts (ADR-001 E4); the Firestore
 * save/publish helpers stay in the composable.
 *
 * concurrency  = number of simultaneous matches (defaults to active court count).
 *                Modelled as N "virtual slots", each with its own next-available time.
 * bufferMinutes = gap added after a match ends before the same virtual slot is reused.
 * lockedTime   = if true, the scheduler keeps that match where it is. With a plannedStartAt it is a fixed obstacle:
 *                it holds a court for its planned time and its players rest around it.
 * feederIds    = matches whose result decides this match's players (earlier knockout rounds). The match is never
 *                planned before the planned end of every feeder plus the rest time (T-09).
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
  /**
   * End times of feeder matches that are not being planned in this run (on court now: now plus the remaining
   * estimate; finished: when they finished; locked: their planned end).
   */
  knownEndTimes?: ReadonlyMap<string, Date>;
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
    /** Planned matches that start later than they could have because they wait for their feeder matches. */
    waitedForFeeders: number;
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
  /** The people in the match (a doubles registration has two); rest and overlap use these. Defaults to the participant ids. */
  playerIds?: string[];
  lockedTime?: boolean;
  plannedStartAt?: Date;  // existing planned time (kept if lockedTime)
  plannedEndAt?: Date;    // existing planned end (kept if lockedTime; defaults to start + match duration)
  schedulingEpoch?: number;
  /** Matches whose results feed this one (see the file header). Unknown ids are ignored. */
  feederIds?: string[];
}

/**
 * Orders matches so every feeder comes before the matches it feeds, keeping `ordered` (the scheduler's priority
 * order) everywhere else: a stable topological sort. Feeder cycles cannot occur in a bracket; if one did, the rest
 * is appended in priority order rather than dropped.
 */
const feedersFirst = (ordered: SchedulableMatch[]): SchedulableMatch[] => {
  const present = new Set(ordered.map((m) => m.id));
  const pending = new Map(ordered.map((m) => [m.id, new Set((m.feederIds ?? []).filter((f) => present.has(f) && f !== m.id))]));
  const out: SchedulableMatch[] = [];
  const placed = new Set<string>();
  let progress = true;
  while (out.length < ordered.length && progress) {
    progress = false;
    for (const match of ordered) {
      if (placed.has(match.id)) continue;
      const waiting = pending.get(match.id) as Set<string>;
      if ([...waiting].some((f) => !placed.has(f))) continue;
      out.push(match);
      placed.add(match.id);
      progress = true;
      // Restart from the top so a freed high-priority match is not overtaken by lower-priority ones.
      break;
    }
  }
  for (const match of ordered) if (!placed.has(match.id)) out.push(match);
  return out;
};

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
const peopleOf = (match: SchedulableMatch): string[] =>
  match.playerIds ?? ([match.participant1Id, match.participant2Id].filter(Boolean) as string[]);

export function computeEpochs(matches: SchedulableMatch[]): SchedulableMatch[] {
  // participantId → set of epochs already used by that participant
  const participantEpochs = new Map<string, Set<number>>();
  // Sort by round then matchNumber so epoch assignment reflects scheduling order
  // regardless of the order matches are provided by the caller.
  const ordered = [...matches].sort((a, b) =>
    a.round !== b.round ? a.round - b.round : a.matchNumber - b.matchNumber
  );

  return ordered.map(match => {
    const pids = peopleOf(match);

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
  const knownEndTimes = config.knownEndTimes ?? new Map<string, Date>();
  const endTime = config.endTime;
  const matchDurationMs = matchDurationMinutes * 60_000;
  const restMs = minRestTimeMinutes * 60_000;

  // N virtual slots, each tracks its next available start time
  const virtualSlots: number[] = Array(Math.max(1, concurrency)).fill(startTime.getTime());
  // participantId → their earliest next available (after rest)
  const teamRestMap = new Map<string, number>();

  const planned: PlannedMatch[] = [];
  const unscheduled: UnscheduledMatch[] = [];
  // matchId -> planned (or known) end, for the feeder rule; ids that could not be placed.
  const endById = new Map<string, number>();
  for (const [matchId, end] of knownEndTimes) endById.set(matchId, end.getTime());
  const unplaced = new Set<string>();
  let waitedForFeeders = 0;

  // Sort: epoch-first so all pool round-1 matches across all groups compete for courts
  // simultaneously before any round-2 match is considered.  When schedulingEpoch is absent
  // (undefined), the match sorts last within the epoch dimension and falls through to the
  // group-first stable tie-break — preserving existing behaviour for un-annotated callers.
  const prioritized = [...matches].sort((a, b) => {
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
  // Later knockout rounds come after the matches that feed them (a TBD final has no players yet, so the rest rule
  // alone would plan it at the start time).
  const sorted = feedersFirst(prioritized);

  // Locked matches keep their times; their end still counts for the matches they feed, and they hold a court and
  // their players for that time.
  const bufferMs = bufferMinutes * 60_000;
  const fixed: { start: number; end: number; pids: string[] }[] = [];
  for (const match of sorted) {
    if (!match.lockedTime || !match.plannedStartAt) continue;
    const start = match.plannedStartAt.getTime();
    // A match in progress may run past its plan: keep the later of the planned end and the real-time estimate.
    const end = Math.max(match.plannedEndAt?.getTime() ?? start + matchDurationMs, endById.get(match.id) ?? -Infinity);
    endById.set(match.id, end);
    fixed.push({ start, end, pids: peopleOf(match) });
  }
  /** The earliest start at or after `from` that keeps the fixed matches' players rested and their courts free. */
  const clearOfFixed = (from: number, pids: readonly string[]): number => {
    let at = from;
    for (let moved = fixed.length > 0; moved; ) {
      moved = false;
      for (const f of fixed) {
        if (f.pids.some((p) => pids.includes(p)) && at < f.end + restMs && f.start < at + matchDurationMs + restMs) {
          at = f.end + restMs;
          moved = true;
        }
      }
      const busy = [...fixed, ...planned.map((p) => ({ start: p.plannedStartAt.getTime(), end: p.plannedEndAt.getTime() }))].filter(
        (o) => at < o.end + bufferMs && o.start < at + matchDurationMs + bufferMs,
      );
      if (busy.length >= Math.max(1, concurrency)) {
        at = Math.min(...busy.map((o) => o.end + bufferMs));
        moved = true;
      }
    }
    return at;
  };

  for (const match of sorted) {
    // Skip matches with lockedTime — preserve their existing planned times
    if (match.lockedTime) continue;

    // 0. Feeder matches: never before their planned end plus the rest time.
    const blockedBy = (match.feederIds ?? []).find((f) => unplaced.has(f));
    if (blockedBy) {
      unplaced.add(match.id);
      unscheduled.push({
        matchId: match.id,
        reason: 'A match that feeds this one could not be placed',
        details: { feederId: blockedBy },
      });
      continue;
    }
    let feederReady = startTime.getTime();
    for (const feederId of match.feederIds ?? []) {
      const end = endById.get(feederId);
      if (end !== undefined && end + restMs > feederReady) feederReady = end + restMs;
    }

    const pids = peopleOf(match);

    // 1. Earliest start from participant rest constraints (and the feeders above)
    let earliestStart = feederReady;
    for (const pid of pids) {
      const lastEnd = teamRestMap.get(pid);
      if (lastEnd !== undefined) {
        const restEnd = lastEnd + restMs;
        if (restEnd > earliestStart) earliestStart = restEnd;
      }
    }

    // 2. Find virtual slot with earliest potential start >= earliestStart, then step past the fixed matches
    let bestSlotIdx = 0;
    let bestPotential = Math.max(virtualSlots[0], earliestStart);
    for (let i = 1; i < virtualSlots.length; i++) {
      const potential = Math.max(virtualSlots[i], earliestStart);
      if (potential < bestPotential) {
        bestPotential = potential;
        bestSlotIdx = i;
      }
    }

    const plannedStart = clearOfFixed(bestPotential, pids);
    const plannedEnd = plannedStart + matchDurationMs;

    // 3. End-time boundary check
    if (endTime && plannedEnd > endTime.getTime()) {
      unplaced.add(match.id);
      unscheduled.push({
        matchId: match.id,
        reason: `No available time slot before end of day (match would end at ${new Date(plannedEnd).toLocaleTimeString()})`,
        details: { estimatedEnd: new Date(plannedEnd), tournamentEnd: endTime },
      });
      continue;
    }

    // 4. Commit
    if (feederReady > startTime.getTime()) {
      // Would a free slot have taken it earlier without the feeder rule?
      let withoutFeeders = startTime.getTime();
      for (const pid of pids) {
        const lastEnd = teamRestMap.get(pid);
        if (lastEnd !== undefined && lastEnd + restMs > withoutFeeders) withoutFeeders = lastEnd + restMs;
      }
      const freeSlot = Math.min(...virtualSlots);
      if (Math.max(freeSlot, withoutFeeders) < plannedStart) waitedForFeeders += 1;
    }
    // A match pushed past a fixed one leaves its slot free until then; clearOfFixed still counts it as busy.
    if (plannedStart === bestPotential) virtualSlots[bestSlotIdx] = plannedEnd + bufferMinutes * 60_000;
    for (const pid of pids) teamRestMap.set(pid, plannedEnd);
    endById.set(match.id, plannedEnd);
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
      waitedForFeeders,
    },
  };
}
