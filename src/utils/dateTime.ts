// Date and time display (design review rule R1): always the viewer's local time zone, from the ISO value.
// Time "2:36 PM", day "Sat 28 Nov" (year only when it is not this year), combined "Sat 28 Nov, 2:36 PM".
// Never an ISO string, seconds or a UTC marker.

export type DateInput = string | number | Date | null | undefined;

/** A valid Date from a Date, ISO string or epoch ms; null otherwise. */
export const toDate = (value: DateInput): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** "2:36 PM" in the viewer's time zone; '' when the value is not a date. */
export const formatMatchTime = (value: DateInput, locale = 'en'): string => {
  const date = toDate(value);
  return date ? new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(date) : '';
};

/** "Sat 28 Nov" (plus the year when it differs from `now`'s); '' when the value is not a date. */
export const formatMatchDay = (value: DateInput, locale = 'en', now: Date = new Date()): string => {
  const date = toDate(value);
  if (!date) return '';
  const options: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };
  if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric';
  const parts = new Intl.DateTimeFormat(locale, options).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  return [part('weekday'), part('day'), part('month'), part('year')].filter(Boolean).join(' ');
};

/** "Sat 28 Nov, 2:36 PM"; '' when the value is not a date. */
export const formatMatchDateTime = (value: DateInput, locale = 'en', now: Date = new Date()): string => {
  const date = toDate(value);
  return date ? `${formatMatchDay(date, locale, now)}, ${formatMatchTime(date, locale)}` : '';
};

/** A local calendar-day key ("2026-11-28") for grouping by the viewer's day; '' when the value is not a date. */
export const localDayKey = (value: DateInput): string => {
  const date = toDate(value);
  if (!date) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/**
 * The value for an `<input type="datetime-local">` ("2026-11-28T14:36") in the viewer's time zone; '' when not a date.
 * `new Date(value)` reads it back as local time, so what the input shows and what is saved are the same instant
 * (never `toISOString().slice(0, 16)`, which shows UTC and is read back as local).
 */
export const toDateTimeLocalValue = (value: DateInput): string => {
  const date = toDate(value);
  if (!date) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${localDayKey(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** "Nov 28, 2026" in the viewer's time zone; `empty` when the value is not a date. */
/** "Mar 14, 2026", or "Mar 14, 2026 – Mar 15, 2026" across days, in the viewer's locale. */
export const formatDateSpan = (startIso: string, endIso: string): string => {
  const options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' };
  const start = new Date(startIso).toLocaleDateString(undefined, options);
  const end = new Date(endIso).toLocaleDateString(undefined, options);
  return start === end ? start : `${start} – ${end}`;
};

export const formatShortDate = (value: DateInput, empty = '', locale = 'en'): string => {
  const date = toDate(value);
  return date ? new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' }).format(date) : empty;
};
