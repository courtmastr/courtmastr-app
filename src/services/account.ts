// Account deletion (DELETE /me, store-required). The server erases the sign-in, profile, devices, alerts and staff
// roles, and unlinks the player; tournament results keep the name. It refuses a last owner / admin (409).
import { api, call, isApiError, type Schema } from '@/services/api';

/** What must be typed to confirm, and what the API checks. */
export const DELETE_CONFIRMATION = 'DELETE';

export interface DeletionBlocker {
  readonly kind: 'tournament' | 'org';
  readonly id: string;
  readonly name: string;
  readonly reason: 'last_owner' | 'last_organizer' | 'last_admin';
}

export type AccountDeletionRequest = Schema<'AccountDeletionRequest'>;

export const deleteMyAccount = async (): Promise<void> => {
  await call(api.DELETE('/me', { body: { confirm: DELETE_CONFIRMATION } }), { toast: false });
};

/** The roles to hand over first, from a 409 ACCOUNT_HOLDS_LAST_ROLE; empty for any other error. */
export const blockersOf = (err: unknown): DeletionBlocker[] => {
  if (!isApiError(err) || err.code !== 'ACCOUNT_HOLDS_LAST_ROLE') return [];
  const raw = (err.problem as { blockers?: unknown } | undefined)?.blockers;
  return Array.isArray(raw) ? (raw as DeletionBlocker[]) : [];
};

export const blockerText = (b: DeletionBlocker): string => {
  const what = b.reason === 'last_admin' ? 'the last admin of' : b.reason === 'last_owner' ? 'the last owner of' : 'the last organizer of';
  return `You are ${what} ${b.name}. Add another ${b.reason === 'last_admin' ? 'admin' : b.reason === 'last_owner' ? 'owner' : 'organizer'} first.`;
};
