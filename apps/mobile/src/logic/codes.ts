// Typed codes and greetings: the tournament join code on the PIN screen ("SGP-4K7"), the player code from the desk
// ("ABCD-EFGH"), and the first name Today greets with (never a piece of the email address).

/** Letters and digits without the look-alikes 0, O, 1, I and L (same set as the API). */
const CODE_CHARS = /^[A-HJKMNP-Z2-9]+$/;

const compact = (raw: string): string => raw.replace(/[\s-]/g, '').toUpperCase();

/** "sgp4k7" -> "SGP-4K7" when it is a join code; anything else (a slug, an ID) stays as typed. */
export const formatTournamentCode = (raw: string): string => {
  const c = compact(raw);
  return c.length === 6 && CODE_CHARS.test(c) ? `${c.slice(0, 3)}-${c.slice(3)}` : raw.trim();
};

/** Player code as typed: upper case, only code characters, hyphen after the fourth ("ABCD-EF"). */
export const formatPlayerCode = (raw: string): string => {
  const c = compact(raw).replace(/[^A-HJKMNP-Z2-9]/g, '').slice(0, 8);
  return c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
};

export const isCompletePlayerCode = (raw: string): boolean => compact(raw).length === 8 && CODE_CHARS.test(compact(raw));

export type PinFormProblem = 'both' | 'code' | 'pin' | 'pinFormat' | null;

/** Which field of the PIN screen is wrong before anything is sent. */
export const pinFormProblem = (code: string, pin: string, codeNeeded: boolean): PinFormProblem => {
  const missingCode = codeNeeded && !code.trim();
  const missingPin = !pin.trim();
  if (missingCode && missingPin) return 'both';
  if (missingCode) return 'code';
  if (missingPin) return 'pin';
  return /^\d{6,8}$/.test(pin) ? null : 'pinFormat';
};

export const PIN_FORM_MESSAGES: Record<Exclude<PinFormProblem, null>, string> = {
  both: 'Enter the tournament code and the scorer PIN.',
  code: 'Enter the tournament code.',
  pin: 'Enter the scorer PIN.',
  pinFormat: 'The scorer PIN has 6 to 8 digits.',
};

/** The first name to greet with, or null. A display name that is only the email's local part is not a name. */
export const greetingName = (displayName: string | null | undefined, email: string | null | undefined): string | null => {
  const name = (displayName ?? '').trim();
  if (!name || name.includes('@')) return null;
  const local = (email ?? '').split('@')[0]?.toLowerCase() ?? '';
  if (local && name.toLowerCase() === local) return null;
  return name.split(/\s+/)[0] ?? null;
};
