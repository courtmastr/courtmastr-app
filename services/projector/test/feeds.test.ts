// @vitest-environment node
// Schedule feeds (#230): the iCalendar (RFC 5545) and CSV (RFC 4180) files the projector writes next to
// schedule.json, for the tournament and per court. Formatting rules (UTC, escaping, folding, CRLF, quoting, the CSV
// formula guard), and that only published, public schedule data reaches a feed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Schema } from '@courtmastr/api-types';
import { cmd, expectStatus, generate, workspace } from '../../api/test/support/workspace';
import { startHarness, type Harness, type TestUser } from '../../api/test/support/harness';
import {
  buildReadModels,
  csvCell,
  foldLine,
  icsDateTime,
  icsText,
  loadTournamentSource,
  MemoryPublicStore,
  objectKeyFor,
  Projector,
  toScheduleCalendar,
  toScheduleCsv,
  validateReadModels,
  type ReadModelFile,
} from '../src';

type PublicMatch = Schema<'PublicMatch'>;

const match = (overrides: Partial<PublicMatch> = {}): PublicMatch => ({
  id: 'm1',
  time: '2027-03-01T09:00:00.000Z',
  endTime: '2027-03-01T09:30:00.000Z',
  court: 'Court 1',
  courtId: 'c1',
  player1: 'Ana Lee',
  player2: 'Bo Kim',
  status: 'upcoming',
  round: 'Round 1',
  categoryId: 'cat',
  categoryName: 'Open Singles',
  games: [],
  updatedAt: '2027-02-20T12:00:00.000Z',
  version: 3,
  ...overrides,
});

const octets = (line: string): number => Buffer.byteLength(line, 'utf8');

describe('iCalendar formatting (RFC 5545)', () => {
  it('writes UTC basic date-times', () => {
    expect(icsDateTime('2027-03-01T09:00:00Z')).toBe('20270301T090000Z');
    expect(icsDateTime('2027-03-01T04:00:00-05:00')).toBe('20270301T090000Z');
  });

  it('escapes backslash, semicolon, comma and line breaks, and drops control characters', () => {
    expect(icsText('a\\b;c,d\ne\r\nf\u0007')).toBe('a\\\\b\\;c\\,d\\ne\\nf');
  });

  it('folds lines over 75 octets with CRLF + space, never inside a UTF-8 character', () => {
    const long = `SUMMARY:${'é'.repeat(100)}`;
    const folded = foldLine(long);
    const parts = folded.split('\r\n');
    expect(parts.length).toBeGreaterThan(1);
    expect(octets(parts[0])).toBeLessThanOrEqual(75);
    for (const part of parts.slice(1)) {
      expect(part.startsWith(' ')).toBe(true);
      expect(octets(part)).toBeLessThanOrEqual(75);
    }
    expect(parts.map((p, i) => (i === 0 ? p : p.slice(1))).join('')).toBe(long);
    expect(foldLine('SHORT:line')).toBe('SHORT:line');
  });

  it('builds a calendar with stable UIDs, DTSTAMP, UTC times and CRLF line endings', () => {
    const ics = toScheduleCalendar({ name: 'Spring Open, Day 1', matches: [match(), match({ id: 'm2', time: '2027-03-01T10:00:00Z', endTime: undefined, court: undefined })] });
    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    const lines = ics.split('\r\n');
    expect(lines.slice(0, 5)).toEqual(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CourtMastr//Schedule//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH']);
    expect(lines).toContain('X-WR-CALNAME:Spring Open\\, Day 1');
    expect(lines).toContain('UID:m1@courtmastr.app');
    expect(lines).toContain('DTSTAMP:20270220T120000Z');
    expect(lines).toContain('DTSTART:20270301T090000Z');
    expect(lines).toContain('DTEND:20270301T093000Z');
    expect(lines).toContain('SUMMARY:Ana Lee vs Bo Kim (Open Singles\\, Round 1)');
    expect(lines).toContain('LOCATION:Court 1');
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(2);
    // The second match has no end and no court: no DTEND or LOCATION for it.
    const second = lines.slice(lines.indexOf('UID:m2@courtmastr.app'));
    expect(second.slice(0, second.indexOf('END:VEVENT')).some((l) => l.startsWith('DTEND') || l.startsWith('LOCATION'))).toBe(false);
    expect(lines.at(-2)).toBe('END:VCALENDAR');
    expect(lines.every((l) => octets(l) <= 75)).toBe(true);
  });

  it('folds a long summary and keeps it intact once unfolded', () => {
    const ics = toScheduleCalendar({ name: 'T', matches: [match({ player1: 'Maximilian Alexander von Habsburg-Lothringen', player2: 'Wilhelmina Charlotte Abernathy-Smythe' })] });
    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).toContain('SUMMARY:Maximilian Alexander von Habsburg-Lothringen vs Wilhelmina Charlotte Abernathy-Smythe (Open Singles\\, Round 1)');
    expect(ics.split('\r\n').every((l) => octets(l) <= 75)).toBe(true);
  });
});

describe('CSV formatting (RFC 4180)', () => {
  it('quotes cells with quotes, commas and line breaks', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
  });

  it('guards against formula injection: = + - @ tab and CR get an apostrophe', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\tx')).toBe("'\tx");
  });

  it('writes court, start, end, match rows in UTC with CRLF line endings', () => {
    const csv = toScheduleCsv({ name: 'T', matches: [match(), match({ id: 'm2', court: undefined, endTime: undefined, player1: '=cmd', player2: 'Bo, Jr.' })] });
    expect(csv).toBe(
      [
        'court,start,end,match',
        'Court 1,2027-03-01T09:00:00.000Z,2027-03-01T09:30:00.000Z,"Ana Lee vs Bo Kim (Open Singles, Round 1)"',
        ',2027-03-01T09:00:00.000Z,,"\'=cmd vs Bo, Jr. (Open Singles, Round 1)"',
        '',
      ].join('\r\n'),
    );
  });
});

describe('feeds in the projected read models', () => {
  let h: Harness;
  let owner: TestUser;
  let tournamentId: string;
  let slug: string;
  let courtId: string;
  let otherCourtId: string;
  let scheduleVersion: number;
  let categoryId: string;

  const build = async (): Promise<ReadModelFile[]> => {
    const source = await loadTournamentSource(h.runtime.deps.table, tournamentId);
    if (!source) throw new Error('no source');
    return buildReadModels(source, { now: new Date('2026-11-28T10:00:00.000Z') });
  };
  const fileOf = (files: ReadModelFile[], key: string | null): ReadModelFile | undefined => files.find((f) => f.key === key);

  beforeAll(async () => {
    h = await startHarness();
    owner = await h.user('feed-owner');
    const orgId = await h.org(owner);
    const t = await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } });
    tournamentId = t.id;
    slug = String(t.slug);
    expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'round_robin' } });
    categoryId = ws.categoryId;
    await generate(h, owner, ws);
    courtId = expectStatus(await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentId}/courts`, { token: owner.token, body: { name: 'Court, North', number: 1 } }), 201).body.id;
    otherCourtId = expectStatus(await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentId}/courts`, { token: owner.token, body: { name: 'Court 2', number: 2 } }), 201).body.id;
    scheduleVersion = expectStatus(
      await h.call<{ scheduleVersion: number }>('POST', `/v1/tournaments/${tournamentId}/schedule`, {
        token: owner.token,
        body: { categoryIds: [categoryId], courtIds: [courtId], startTime: '2026-12-05T09:00:00Z', matchDurationMinutes: 20, bufferMinutes: 0, minRestTimeMinutes: 0 },
        headers: cmd(),
      }),
      200,
    ).body.scheduleVersion;
  });

  afterAll(async () => {
    await h.close();
  });

  it('a draft schedule is not exposed: the feeds exist but list no match', async () => {
    const files = await build();
    const ics = fileOf(files, objectKeyFor('getPublicScheduleCalendar', { slug }));
    const csv = fileOf(files, objectKeyFor('getPublicScheduleCsv', { slug }));
    expect(ics?.contentType).toBe('text/calendar; charset=utf-8');
    expect(csv?.contentType).toBe('text/csv; charset=utf-8');
    expect(String(ics?.body)).not.toContain('BEGIN:VEVENT');
    expect(String(csv?.body)).toBe('court,start,end,match\r\n');
  });

  it('after publish: one event per published match, per-court feeds, all valid against the spec', async () => {
    expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/schedule/publish`, { token: owner.token, body: { categoryIds: [categoryId], scheduleVersion }, headers: cmd() }), 200);
    const files = await build();
    expect(validateReadModels(files)).toEqual([]);
    const schedule = fileOf(files, objectKeyFor('getPublicSchedule', { slug }))?.body as Schema<'PublicSchedule'>;
    expect(schedule.items.length).toBeGreaterThan(0);

    const ics = String(fileOf(files, objectKeyFor('getPublicScheduleCalendar', { slug }))?.body);
    expect(ics.split('\r\n').filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(schedule.items.length);
    for (const m of schedule.items) expect(ics).toContain(`UID:${m.id}@courtmastr.app`);
    const csvRows = String(fileOf(files, objectKeyFor('getPublicScheduleCsv', { slug }))?.body).trimEnd().split('\r\n');
    expect(csvRows).toHaveLength(schedule.items.length + 1);

    // The generator plans times; a match's court shows once it has one. Each court has its own (possibly empty) feed.
    for (const court of [courtId, otherCourtId]) {
      const courtIcs = fileOf(files, objectKeyFor('getPublicScheduleCalendar', { slug, courtId: court }));
      const courtCsv = fileOf(files, objectKeyFor('getPublicScheduleCsv', { slug, courtId: court }));
      expect(courtIcs?.key).toBe(`public/t/${slug}/schedule-${court}.ics`);
      expect(courtCsv?.key).toBe(`public/t/${slug}/schedule-${court}.csv`);
      const onCourt = schedule.items.filter((m) => m.courtId === court);
      expect(String(courtIcs?.body).split('\r\n').filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(onCourt.length);
    }
    expect(String(fileOf(files, objectKeyFor('getPublicScheduleCalendar', { slug, courtId }))?.body)).toContain('Court\\, North');
  });

  it('the projector stores feeds as text with their content type', async () => {
    const store = new MemoryPublicStore();
    const projector = new Projector({ table: h.runtime.deps.table, store, clock: { now: () => new Date('2026-11-28T10:00:00.000Z') } });
    await projector.rebuild({ tournamentId, snapshot: false });
    const key = `public/t/${slug}/schedule.ics`;
    const stored = store.objects.get(key);
    expect(stored?.contentType).toBe('text/calendar; charset=utf-8');
    expect(stored?.body.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(store.objects.get(`public/t/${slug}/schedule.csv`)?.contentType).toBe('text/csv; charset=utf-8');
    expect(store.objects.get(`public/t/${slug}/schedule.json`)?.contentType).toBe('application/json');
  });
});
