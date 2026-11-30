/**
 * @courtmastr/domain — pure CourtMastr business rules (ADR-001 E4).
 *
 * No Firebase, Vue, Pinia or AWS imports and no I/O. Runs in the browser,
 * in Vitest and (after E6) in Lambda.
 */
export * from './logger';

// Scoring: config, game/match completion, winner determination
export * from './scoring/types';
export * from './scoring/validation';
export * from './scoring/matchResult';
export * from './scoring/commands';
export * from './scoring/serving';

// Match operations
export * from './matches/assignmentGate';
export * from './matches/startEstimate';

// Brackets: seeding arrays, brackets-manager status and winner mapping
export * from './brackets/seeding';
export * from './brackets/registrationOrder';
export * from './brackets/downstream';

// Standings and leaderboard
export * from './standings/types';
export * from './standings/rankingPresets';
export * from './standings/effectiveRankingConfig';
export * from './standings/poolStandings';
export * from './standings/leaderboard';

// Pools: assignment, leveling, pool -> elimination cut
export * from './pools/types';
export * from './pools/poolAssignmentTypes';
export * from './pools/poolAssignment';
export * from './pools/leveling';
export * from './pools/elimination';
export * from './pools/knockoutDraw';

// Scheduling
export * from './scheduling/rules';
export * from './scheduling/timeScheduler';
export * from './scheduling/feeders';

// Check-in
export * from './checkin/dayKey';
export * from './checkin/presence';

// Competition core (slice 1): placement, planning, venue-day ledger
export * from './planning/placement';
export * from './planning/planner';
export * from './planning/recommendations';
export * from './planning/ledger';

// Floor: attendance, bibs, live court control
export * from './floor/attendance';
export * from './floor/courts';

// Results and league
export * from './results/revisions';
export * from './league/league';
