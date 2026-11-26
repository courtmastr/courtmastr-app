// Court-assignment gate. Moved from src/stores/matches.ts (ADR-001 E4).

export interface AssignmentGateInput {
  plannedStartAt?: Date;
  scheduleStatus?: string;
  publishedAt?: Date;
  participant1Id?: string;
  participant2Id?: string;
  participantsCheckedIn?: boolean;
}

export interface AssignmentGateOptions {
  ignoreCheckInGate?: boolean;
}

export function evaluateAssignmentBlockers(
  input: AssignmentGateInput,
  options: AssignmentGateOptions = {}
): string[] {
  const blockers: string[] = [];

  if (!input.plannedStartAt) {
    blockers.push('Blocked: Not scheduled');
  }

  const isPublished = input.scheduleStatus === 'published' || Boolean(input.publishedAt);
  if (!isPublished) {
    blockers.push('Blocked: Not published');
  }

  if (!input.participant1Id || !input.participant2Id) {
    blockers.push('Blocked: Players not checked-in');
    return blockers;
  }

  if (options.ignoreCheckInGate !== true && input.participantsCheckedIn === false) {
    blockers.push('Blocked: Players not checked-in');
  }

  return blockers;
}
