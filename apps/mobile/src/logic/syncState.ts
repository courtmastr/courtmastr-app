// The always-visible sync chip of the score pad: a scorer must know if points are saved, queued or stuck.
export type SyncTone = 'synced' | 'queued' | 'offline' | 'auth';

export interface SyncInput {
  /** Taps written on this device and not yet applied by the server. */
  readonly pending: number;
  /** The outbox paused because the server refused the credential (PIN rotated or session expired). */
  readonly authPaused: boolean;
  readonly online: boolean;
}

export interface SyncChip {
  readonly tone: SyncTone;
  readonly label: string;
}

export const syncChip = ({ pending, authPaused, online }: SyncInput): SyncChip => {
  if (authPaused) return { tone: 'auth', label: pending > 0 ? `Sign in again · ${pending} saved` : 'Sign in again' };
  if (pending > 0) return online ? { tone: 'queued', label: `${pending} queued` } : { tone: 'offline', label: `Offline · ${pending} saved` };
  return online ? { tone: 'synced', label: 'Synced' } : { tone: 'offline', label: 'Offline' };
};
