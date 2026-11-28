// Cognito user export (DDB 10.2 step 6, O7, O16). No password or hash ever leaves Firebase:
//   - Google-only accounts are imported (CSV, AdminImportUsers job) as native users with a verified email and
//     custom:uid = Firebase uid; the Pre Sign-up trigger links their first Google sign-in to that user (O7).
//   - Password accounts (with or without Google) are not imported: the Migrate User trigger creates them on their
//     first password sign-in, verifying the password against Firebase (lazy migration, O16). After the 72 h window,
//     --include-password-users imports the stragglers too (they land in RESET_REQUIRED and set a new password).
//   - Disabled accounts, accounts without an email, and emails shared by two accounts are reported, never imported.
// Platform admins come only from the owner-approved O6 list, as an `admin` group plan for AdminAddUserToGroup.
import { normalizeEmail } from '@courtmastr/services-api';
import type { AuthAccount } from './snapshot';

/** The default Cognito CSV columns (GetCSVHeader) plus the pool's custom:uid. Compare with get-csv-header before a run. */
export const COGNITO_CSV_HEADER = [
  'name',
  'given_name',
  'family_name',
  'middle_name',
  'nickname',
  'preferred_username',
  'profile',
  'picture',
  'website',
  'email',
  'email_verified',
  'gender',
  'birthdate',
  'zoneinfo',
  'locale',
  'phone_number',
  'phone_number_verified',
  'address',
  'updated_at',
  'custom:uid',
  'cognito:mfa_enabled',
  'cognito:username',
] as const;

export type CognitoPlan = 'import_google' | 'import_password_straggler' | 'lazy_password' | 'skip_disabled' | 'skip_no_email' | 'skip_duplicate_email' | 'skip_unsupported_provider';

export interface CognitoPlanEntry {
  readonly uid: string;
  readonly plan: CognitoPlan;
  readonly providers: readonly string[];
  /** Full email: only in the output directory (migration bucket), never in git or logs. */
  readonly email?: string;
}

export interface CognitoExport {
  readonly csv: string;
  readonly plan: readonly CognitoPlanEntry[];
  readonly counts: Record<CognitoPlan, number>;
  readonly adminGroup: { readonly uid: string; readonly email?: string; readonly status: 'add' | 'missing_account' | 'not_imported_yet' }[];
}

const csvCell = (value: string): string => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

const providersOf = (a: AuthAccount): string[] => [...new Set((a.providerUserInfo ?? []).map((p) => p.providerId))].sort();

export const buildCognitoExport = (accounts: readonly AuthAccount[], options: { includePasswordUsers?: boolean; approvedAdmins?: readonly string[]; now?: string } = {}): CognitoExport => {
  const byEmail = new Map<string, number>();
  for (const a of accounts) if (a.email) byEmail.set(normalizeEmail(a.email), (byEmail.get(normalizeEmail(a.email)) ?? 0) + 1);
  const updatedAt = String(Math.floor(Date.parse(options.now ?? new Date().toISOString()) / 1000));
  const rows: string[] = [COGNITO_CSV_HEADER.join(',')];
  const plan: CognitoPlanEntry[] = [];
  for (const a of [...accounts].sort((x, y) => x.localId.localeCompare(y.localId))) {
    const providers = providersOf(a);
    const email = a.email ? normalizeEmail(a.email) : undefined;
    // An email/password account may have an empty providerUserInfo; the extract keeps that a hash exists (not the hash).
    const hasPassword = providers.includes('password') || a.hasPassword === true;
    const hasGoogle = providers.includes('google.com');
    let decision: CognitoPlan;
    if (!email) decision = 'skip_no_email';
    else if (a.disabled) decision = 'skip_disabled';
    else if ((byEmail.get(email) ?? 0) > 1) decision = 'skip_duplicate_email';
    else if (hasPassword) decision = options.includePasswordUsers ? 'import_password_straggler' : 'lazy_password';
    else if (hasGoogle) decision = 'import_google';
    else decision = 'skip_unsupported_provider';
    plan.push({ uid: a.localId, plan: decision, providers, ...(email ? { email } : {}) });
    if ((decision === 'import_google' || decision === 'import_password_straggler') && email) {
      const values: Record<string, string> = {
        name: a.displayName ?? '',
        email,
        // Google verified the address for a Google account; a password account keeps what Firebase recorded.
        email_verified: decision === 'import_google' || a.emailVerified ? 'true' : 'false',
        updated_at: updatedAt,
        'custom:uid': a.localId,
        'cognito:mfa_enabled': 'false',
        // Email-as-username pools take the email in cognito:username; Cognito assigns the sub.
        'cognito:username': email,
      };
      rows.push(COGNITO_CSV_HEADER.map((h) => csvCell(values[h] ?? '')).join(','));
    }
  }
  const counts = Object.fromEntries(
    (['import_google', 'import_password_straggler', 'lazy_password', 'skip_disabled', 'skip_no_email', 'skip_duplicate_email', 'skip_unsupported_provider'] as const).map((p) => [p, plan.filter((e) => e.plan === p).length]),
  ) as Record<CognitoPlan, number>;
  const byUid = new Map(plan.map((e) => [e.uid, e]));
  const adminGroup = (options.approvedAdmins ?? []).map((uid) => {
    const entry = byUid.get(uid);
    if (!entry) return { uid, status: 'missing_account' as const };
    const imported = entry.plan === 'import_google' || entry.plan === 'import_password_straggler';
    return { uid, ...(entry.email ? { email: entry.email } : {}), status: imported ? ('add' as const) : ('not_imported_yet' as const) };
  });
  return { csv: `${rows.join('\n')}\n`, plan, counts, adminGroup };
};
