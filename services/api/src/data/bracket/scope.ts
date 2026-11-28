// Bracket scope tokens and sort keys (DDB 4.1). A scope is one brackets-manager "database": a category bracket
// (`S#<c>#_`) or a level bracket (`S#<c>#<l>`). Every bracket item of a scope shares the `<scope>#` SK prefix, so
// one strongly consistent Query loads the whole scope (AP9).
import { id, keys, scopeToken, type TableKey } from '../keys';

export const BRACKET_TABLES = ['participant', 'stage', 'group', 'round', 'match', 'match_game'] as const;
export type BracketTable = (typeof BRACKET_TABLES)[number];

export const isBracketTable = (value: string): value is BracketTable => (BRACKET_TABLES as readonly string[]).includes(value);

export const scopeOf = (categoryId: string, levelId: string | null = null): string => `S#${id(categoryId)}#${levelId === null ? '_' : id(levelId)}`;

export const parseScope = (scope: string): { categoryId: string; levelId: string | null } => {
  const [, categoryId, level] = scopeToken(scope).split('#');
  return { categoryId, levelId: level === '_' ? null : level };
};

/** brackets-manager `tournament_id` of a scope: the categoryId, or `<categoryId>:<levelId>` (bracket.ts:338). */
export const bracketTournamentId = (categoryId: string, levelId: string | null): string => (levelId === null ? categoryId : `${categoryId}:${levelId}`);

const recordIdPart = (recordId: number | string): string => {
  const text = String(recordId);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(text)) throw new Error(`Invalid bracket record id ${JSON.stringify(recordId)}`);
  return text;
};

export const bracketKeys = {
  scopePrefix: (scope: string): string => `${scopeToken(scope)}#`,
  meta: (t: string, scope: string): TableKey => ({ PK: keys.bracketPartition(t), SK: `${scopeToken(scope)}#META` }),
  record: (t: string, scope: string, table: BracketTable, recordId: number | string): TableKey => ({
    PK: keys.bracketPartition(t),
    SK: `${scopeToken(scope)}#${table}#${recordIdPart(recordId)}`,
  }),
  matchState: (t: string, scope: string, bracketMatchId: number | string): TableKey => ({
    PK: keys.bracketPartition(t),
    SK: `${scopeToken(scope)}#MS#${recordIdPart(bracketMatchId)}`,
  }),
  /**
   * Undo-journal chunks of one bulk flush (B-03). Outside the `<scope>#` prefix on purpose: the scope load (AP9) and
   * every `S#` reader never see them.
   */
  journalPrefix: (scope: string, opId: string): string => `JRNL#${scopeToken(scope)}#${id(opId)}#`,
  journal: (t: string, scope: string, opId: string, seq: number): TableKey => ({
    PK: keys.bracketPartition(t),
    SK: `JRNL#${scopeToken(scope)}#${id(opId)}#${String(seq).padStart(4, '0')}`,
  }),
};
