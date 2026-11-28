// Result shapes of a schedule run, as the scheduling dialogs show them. Scheduling itself runs on the server (ARCH-05).
import type { UnscheduledMatch } from '@courtmastr/domain';

export type { UnscheduledMatch };

export interface ScheduledMatch {
  matchId: string;
  courtId: string;
  courtNumber: number;
  scheduledTime: Date;
  estimatedEndTime: Date;
  sequence: number;
}

export interface ScheduleResult {
  scheduled: ScheduledMatch[];
  unscheduled: UnscheduledMatch[];
  stats: {
    totalMatches: number;
    scheduledCount: number;
    unscheduledCount: number;
    courtUtilization: number;
    estimatedDuration: number;
  };
}
