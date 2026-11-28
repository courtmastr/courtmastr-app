// Shared date and time display (design review rule R1): always the viewer's local time zone from the stored instant,
// "2:36 PM", "Sat 28 Nov", "Sat 28 Nov, 2:36 PM". Never an ISO string, seconds or a UTC marker. The year is added
// only when it differs from the current year.

type DateInput = string | number | Date | null | undefined;

const toDate = (value: DateInput): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** "2:36 PM" (empty string for a missing or invalid value). */
export const formatMatchTime = (value: DateInput, locale = 'en'): string => {
  const date = toDate(value);
  return date ? new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(date) : '';
};

/** "Sat 28 Nov", with the year when it is not this year. */
export const formatMatchDay = (value: DateInput, locale = 'en', now: Date = new Date()): string => {
  const date = toDate(value);
  if (!date) return '';
  const options: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };
  if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric';
  // Fixed order "weekday day month [year]" whatever the locale's own order is.
  const parts = new Intl.DateTimeFormat(locale, options).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  return [part('weekday'), part('day'), part('month'), part('year')].filter(Boolean).join(' ');
};

/** "Sat 28 Nov, 2:36 PM". */
export const formatMatchDateTime = (value: DateInput, locale = 'en', now: Date = new Date()): string => {
  const date = toDate(value);
  return date ? `${formatMatchDay(date, locale, now)}, ${formatMatchTime(date, locale)}` : '';
};
