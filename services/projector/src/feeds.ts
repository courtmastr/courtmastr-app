// Schedule feeds (#230): the published schedule as an iCalendar feed (RFC 5545) and as CSV (RFC 4180), for the
// tournament and for each court. Both are built only from the PublicSchedule items (schedule.json), so a feed can never
// show more than the public schedule page: published matches with a planned start, display names, court names.
import type { Schema } from '@courtmastr/api-types';

type PublicMatch = Schema<'PublicMatch'>;

export interface ScheduleFeedInput {
  /** The calendar's name (the tournament name, plus the court name for a court feed). */
  readonly name: string;
  /** Published matches with a planned start, in start order (PublicSchedule items). */
  readonly matches: readonly PublicMatch[];
}

const CRLF = '\r\n';

const isTime = (value: string | null | undefined): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** "Ana Lee vs Bo Kim (Open Singles, Round 1, Pool A)": what the match is, as the public schedule names it. */
export const matchLabel = (m: PublicMatch): string => {
  const context = [m.categoryName, m.round, m.poolLabel].filter((part): part is string => typeof part === 'string' && part.length > 0);
  return `${m.player1} vs ${m.player2}${context.length > 0 ? ` (${context.join(', ')})` : ''}`;
};

// ------------------------------------------------------------------ iCalendar (RFC 5545)

/** RFC 5545 3.3.5 UTC date-time: 20270301T090000Z. */
export const icsDateTime = (iso: string): string => new Date(iso).toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');

/** RFC 5545 3.3.11 TEXT: backslash, semicolon, comma and line breaks escaped; other control characters dropped. */
export const icsText = (value: string): string =>
  value
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');

/**
 * RFC 5545 3.1 folding: content lines longer than 75 octets are split, each continuation starting with one space. The
 * split never falls inside a UTF-8 character.
 */
export const foldLine = (line: string): string => {
  const parts: string[] = [];
  let current = '';
  let octets = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char, 'utf8');
    // The first line holds 75 octets; a continuation holds 74 after its leading space.
    if (octets + size > (parts.length === 0 ? 75 : 74)) {
      parts.push(current);
      current = '';
      octets = 0;
    }
    current += char;
    octets += size;
  }
  parts.push(current);
  return parts.join(`${CRLF} `);
};

const icsEvent = (m: PublicMatch): string[] => [
  'BEGIN:VEVENT',
  // The API match id is unique across the platform and never changes, so a moved match updates in place.
  `UID:${m.id}@courtmastr.app`,
  `DTSTAMP:${icsDateTime(isTime(m.updatedAt) ? m.updatedAt : (m.time as string))}`,
  `DTSTART:${icsDateTime(m.time as string)}`,
  ...(isTime(m.endTime) ? [`DTEND:${icsDateTime(m.endTime)}`] : []),
  `SUMMARY:${icsText(matchLabel(m))}`,
  ...(m.court ? [`LOCATION:${icsText(m.court)}`] : []),
  'END:VEVENT',
];

/** The VCALENDAR of the matches: UTC times, CRLF line endings, folded lines. */
export const toScheduleCalendar = (input: ScheduleFeedInput): string => {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//CourtMastr//Schedule//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `NAME:${icsText(input.name)}`,
    `X-WR-CALNAME:${icsText(input.name)}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
    ...input.matches.filter((m) => isTime(m.time)).flatMap(icsEvent),
    'END:VCALENDAR',
  ];
  return lines.map(foldLine).join(CRLF) + CRLF;
};

// ------------------------------------------------------------------ CSV (RFC 4180)

/**
 * One CSV cell: a cell a spreadsheet would read as a formula (=, +, -, @, tab or carriage return first) gets a
 * leading apostrophe (OWASP CSV injection), then RFC 4180 quoting when it holds a quote, comma or line break.
 */
export const csvCell = (value: string): string => {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** `court,start,end,match` rows of the matches, times in UTC (RFC 3339), CRLF line endings. */
export const toScheduleCsv = (input: ScheduleFeedInput): string => {
  const rows = [['court', 'start', 'end', 'match']];
  for (const m of input.matches) {
    if (!isTime(m.time)) continue;
    rows.push([m.court ?? '', new Date(m.time).toISOString(), isTime(m.endTime) ? new Date(m.endTime).toISOString() : '', matchLabel(m)]);
  }
  return rows.map((row) => row.map(csvCell).join(',')).join(CRLF) + CRLF;
};
