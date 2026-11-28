// Classifies snapshot documents by Firestore path into the shapes of the audit's data-model inventory
// (01-audit-report.md "Firestore collections"). The three bracket roots are walked alike (DDB 10.1):
// tournaments/{t}, tournaments/{t}/categories/{c} and tournaments/{t}/categories/{c}/levels/{l}.
import { BRACKET_TABLES, type BracketTable } from '@courtmastr/services-api';
import type { SourceDoc } from '../snapshot';

export interface BracketSource {
  readonly path: string;
  readonly categoryId: string | null;
  readonly levelId: string | null;
  readonly tables: Record<BracketTable, SourceDoc[]>;
  readonly matchScores: SourceDoc[];
  /** Keyed by the match_scores doc id. */
  readonly corrections: Map<string, SourceDoc[]>;
}

export interface CategorySource {
  doc: SourceDoc | null;
  readonly levels: Map<string, SourceDoc>;
  readonly levelAssignments: SourceDoc[];
  levelConfig: SourceDoc | null;
}

export interface TournamentSource {
  readonly id: string;
  doc: SourceDoc | null;
  readonly categories: Map<string, CategorySource>;
  readonly courts: SourceDoc[];
  readonly players: SourceDoc[];
  readonly registrations: SourceDoc[];
  readonly activities: SourceDoc[];
  readonly auditLogs: SourceDoc[];
  readonly alerts: SourceDoc[];
  readonly announcements: SourceDoc[];
  readonly tbd: SourceDoc[];
  readonly pendingScoreEvents: SourceDoc[];
  /** Bracket roots keyed `<categoryId|_>/<levelId|_>`. */
  readonly brackets: Map<string, BracketSource>;
}

export interface OrgSource {
  readonly id: string;
  doc: SourceDoc | null;
  readonly members: SourceDoc[];
}

export interface SourceIndex {
  readonly users: SourceDoc[];
  readonly orgs: Map<string, OrgSource>;
  readonly orgSlugIndex: SourceDoc[];
  readonly playerEmailIndex: SourceDoc[];
  readonly globalPlayers: SourceDoc[];
  readonly mergeRequests: SourceDoc[];
  readonly notifications: SourceDoc[];
  readonly bugReports: SourceDoc[];
  readonly reviews: SourceDoc[];
  readonly tournaments: Map<string, TournamentSource>;
  /** Documents no rule maps (reported per collection pattern, never dropped silently). */
  readonly unmapped: SourceDoc[];
}

const TOURNAMENT_CHILDREN = {
  courts: 'courts',
  players: 'players',
  registrations: 'registrations',
  activities: 'activities',
  audit_logs: 'auditLogs',
  alerts: 'alerts',
  announcements: 'announcements',
  tbdSchedule: 'tbd',
  pending_score_events: 'pendingScoreEvents',
} as const satisfies Record<string, keyof TournamentSource>;

const ROOT_COLLECTIONS = {
  users: 'users',
  orgSlugIndex: 'orgSlugIndex',
  playerEmailIndex: 'playerEmailIndex',
  players: 'globalPlayers',
  mergeRequests: 'mergeRequests',
  notifications: 'notifications',
  bugReports: 'bugReports',
  reviews: 'reviews',
} as const satisfies Record<string, keyof SourceIndex>;

const emptyTables = (): Record<BracketTable, SourceDoc[]> => ({ participant: [], stage: [], group: [], round: [], match: [], match_game: [] });

const isBracketTable = (value: string): value is BracketTable => (BRACKET_TABLES as readonly string[]).includes(value);

export const bracketRootKey = (categoryId: string | null, levelId: string | null): string => `${categoryId ?? '_'}/${levelId ?? '_'}`;

export const indexSnapshot = (docs: readonly SourceDoc[]): SourceIndex => {
  const index: SourceIndex = {
    users: [],
    orgs: new Map(),
    orgSlugIndex: [],
    playerEmailIndex: [],
    globalPlayers: [],
    mergeRequests: [],
    notifications: [],
    bugReports: [],
    reviews: [],
    tournaments: new Map(),
    unmapped: [],
  };
  const tournament = (id: string): TournamentSource => {
    let t = index.tournaments.get(id);
    if (!t) {
      t = {
        id,
        doc: null,
        categories: new Map(),
        courts: [],
        players: [],
        registrations: [],
        activities: [],
        auditLogs: [],
        alerts: [],
        announcements: [],
        tbd: [],
        pendingScoreEvents: [],
        brackets: new Map(),
      };
      index.tournaments.set(id, t);
    }
    return t;
  };
  const category = (t: TournamentSource, id: string): CategorySource => {
    let c = t.categories.get(id);
    if (!c) {
      c = { doc: null, levels: new Map(), levelAssignments: [], levelConfig: null };
      t.categories.set(id, c);
    }
    return c;
  };
  const bracket = (t: TournamentSource, categoryId: string | null, levelId: string | null, rootPath: string): BracketSource => {
    const key = bracketRootKey(categoryId, levelId);
    let b = t.brackets.get(key);
    if (!b) {
      b = { path: rootPath, categoryId, levelId, tables: emptyTables(), matchScores: [], corrections: new Map() };
      t.brackets.set(key, b);
    }
    return b;
  };
  /** A doc under a bracket root: a bracket table row, a match_scores doc or a correction. True when consumed. */
  const bracketChild = (t: TournamentSource, categoryId: string | null, levelId: string | null, root: string, rest: string[], doc: SourceDoc): boolean => {
    if (rest.length === 2 && isBracketTable(rest[0])) {
      bracket(t, categoryId, levelId, root).tables[rest[0]].push(doc);
      return true;
    }
    if (rest.length === 2 && rest[0] === 'match_scores') {
      bracket(t, categoryId, levelId, root).matchScores.push(doc);
      return true;
    }
    if (rest.length === 4 && rest[0] === 'match_scores' && rest[2] === 'corrections') {
      const b = bracket(t, categoryId, levelId, root);
      const list = b.corrections.get(rest[1]) ?? [];
      list.push(doc);
      b.corrections.set(rest[1], list);
      return true;
    }
    return false;
  };

  for (const doc of docs) {
    const p = doc.path.split('/');
    const root = p[0];
    if (p.length === 2 && root in ROOT_COLLECTIONS) {
      (index[ROOT_COLLECTIONS[root as keyof typeof ROOT_COLLECTIONS]] as SourceDoc[]).push(doc);
      continue;
    }
    if (root === 'organizations') {
      let org = index.orgs.get(p[1]);
      if (!org) {
        org = { id: p[1], doc: null, members: [] };
        index.orgs.set(p[1], org);
      }
      if (p.length === 2) org.doc = doc;
      else if (p.length === 4 && p[2] === 'members') org.members.push(doc);
      else index.unmapped.push(doc);
      continue;
    }
    if (root === 'tournaments' && p.length >= 2) {
      const t = tournament(p[1]);
      const tRoot = `tournaments/${p[1]}`;
      if (p.length === 2) {
        t.doc = doc;
        continue;
      }
      const child = p[2];
      if (p.length === 4 && child in TOURNAMENT_CHILDREN) {
        (t[TOURNAMENT_CHILDREN[child as keyof typeof TOURNAMENT_CHILDREN]] as SourceDoc[]).push(doc);
        continue;
      }
      if (child === 'categories' && p.length >= 4) {
        const c = category(t, p[3]);
        const cRoot = `${tRoot}/categories/${p[3]}`;
        if (p.length === 4) {
          c.doc = doc;
          continue;
        }
        const sub = p[4];
        if (sub === 'levels' && p.length === 6) {
          c.levels.set(p[5], doc);
          continue;
        }
        if (sub === 'levels' && p.length > 6) {
          if (bracketChild(t, p[3], p[5], `${cRoot}/levels/${p[5]}`, p.slice(6), doc)) continue;
        }
        if (sub === 'level_assignments' && p.length === 6) {
          c.levelAssignments.push(doc);
          continue;
        }
        if (sub === 'level_generation' && p.length === 6) {
          if (p[5] === 'config') {
            c.levelConfig = doc;
            continue;
          }
          index.unmapped.push(doc);
          continue;
        }
        if (bracketChild(t, p[3], null, cRoot, p.slice(4), doc)) continue;
        index.unmapped.push(doc);
        continue;
      }
      // Legacy tournament-root bracket tables and match_scores (generateSchedule, advanceWinner; O14, Q6).
      if (bracketChild(t, null, null, tRoot, p.slice(2), doc)) continue;
    }
    index.unmapped.push(doc);
  }
  return index;
};
