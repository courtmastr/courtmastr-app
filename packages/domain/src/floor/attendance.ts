// Attendance per person per occurrence and bibs per person per tournament (competition core, slice 1).
// An occurrence is a tournament day or a league session. Attendance is keyed on the person, so a doubles entry is
// ready only when both of its people are present, and a late partner stays absent until marked present.
// A bib identifies a person: one per tournament, the same in every division.

export type AttendanceDisposition = 'present' | 'late' | 'absent' | 'standby' | 'withdrawn';

export interface AttendanceRecord {
  disposition: AttendanceDisposition;
  version: number;
}

export type AttendanceBook = Record<string, AttendanceRecord>;

/** The write condition: create when the person has no record (version null), else the version that was read. */
export interface AttendanceCondition {
  personId: string;
  version: number | null;
}

/**
 * Only `present` counts for assign, call, readiness and lineup lock. `late` (not here yet), `standby`, `absent` and
 * `withdrawn` do not; an organizer may override attendance with a reason, as for an absent person.
 */
export const isPresent = (record: AttendanceRecord | undefined): boolean => record?.disposition === 'present';

/**
 * Record a disposition. The same disposition again writes nothing (a second desk checking in the same person); a
 * change bumps the version.
 */
export function recordAttendance(
  book: AttendanceBook,
  personId: string,
  disposition: AttendanceDisposition,
): { book: AttendanceBook; changed: boolean; condition: AttendanceCondition | null } {
  const current = book[personId];
  if (current?.disposition === disposition) return { book, changed: false, condition: null };
  return {
    book: { ...book, [personId]: { disposition, version: (current?.version ?? 0) + 1 } },
    changed: true,
    condition: { personId, version: current?.version ?? null },
  };
}

export const attendanceConditionHolds = (book: AttendanceBook, condition: AttendanceCondition): boolean =>
  (book[condition.personId]?.version ?? null) === condition.version;

/** An entry (or fixture side) is ready when every person on it is present; `missing` names the others. */
export function entryReadiness(personIds: readonly string[], book: AttendanceBook): { ready: boolean; missing: string[] } {
  const missing = personIds.filter((id) => !isPresent(book[id]));
  return { ready: missing.length === 0, missing };
}

export interface BibBook {
  byNumber: Record<number, string>;
  byPerson: Record<string, number>;
}

/** Create the bib item only if the number is free, and only if the person holds no bib yet. */
export interface BibCondition {
  bib: number;
  personId: string;
}

export type BibClaim =
  | { ok: true; book: BibBook; bib: number; created: boolean; condition: BibCondition | null }
  | { ok: false; code: 'BIB_TAKEN'; holder: string; nextFree: number }
  | { ok: false; code: 'PERSON_HAS_BIB'; bib: number };

const smallestFree = (book: BibBook, from = 1): number => {
  let n = from;
  while (book.byNumber[n] !== undefined) n += 1;
  return n;
};

/**
 * One bib per person per tournament. A person who already holds a bib keeps it (no write); otherwise the requested
 * number, or the smallest free one at or above `from` (a desk's own range). A taken number is refused with the next free
 * number to offer.
 */
export function claimBib(book: BibBook, personId: string, requested?: number, from = 1): BibClaim {
  const held = book.byPerson[personId];
  if (held !== undefined) {
    if (requested !== undefined && requested !== held) return { ok: false, code: 'PERSON_HAS_BIB', bib: held };
    return { ok: true, book, bib: held, created: false, condition: null };
  }
  const bib = requested ?? smallestFree(book, from);
  const holder = book.byNumber[bib];
  if (holder !== undefined) return { ok: false, code: 'BIB_TAKEN', holder, nextFree: smallestFree(book, bib) };
  return {
    ok: true,
    book: { byNumber: { ...book.byNumber, [bib]: personId }, byPerson: { ...book.byPerson, [personId]: bib } },
    bib,
    created: true,
    condition: { bib, personId },
  };
}

export const bibConditionHolds = (book: BibBook, condition: BibCondition): boolean =>
  book.byNumber[condition.bib] === undefined && book.byPerson[condition.personId] === undefined;
