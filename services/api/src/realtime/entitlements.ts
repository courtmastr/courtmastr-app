// Paid features (spec 01 section 3a). `liveScores` turns on live push to phone and web viewers; venue displays get
// live push on every tournament through a display key, up to `freeDisplayLimit` active displays when live scores are
// off. The org holds the values, a tournament may override them (null inherits), and org-less legacy tournaments use
// the override only. Platform admins write both until billing flips the same flags.
import type { Schema } from '@courtmastr/api-types';
import type { AppDeps } from '../context';
import { keys } from '../data/keys';
import { listDisplayRecords } from '../workspace/displays';

export const DEFAULT_FREE_DISPLAY_LIMIT = 2;

export interface EntitlementValues {
  readonly liveScores?: boolean | null;
  readonly freeDisplayLimit?: number | null;
  /** Org only: partner API keys may be created and used (paid plans). */
  readonly partnerApi?: boolean | null;
}

export interface Entitled {
  readonly entitlements?: EntitlementValues | null;
}

export const liveScoresEnabled = (tournament: Entitled, org: Entitled | null): boolean =>
  tournament.entitlements?.liveScores ?? org?.entitlements?.liveScores ?? false;

/** Active displays allowed, or null for no limit (live scores on). */
export const displayLimit = (tournament: Entitled, org: Entitled | null): number | null =>
  liveScoresEnabled(tournament, org) ? null : (tournament.entitlements?.freeDisplayLimit ?? org?.entitlements?.freeDisplayLimit ?? DEFAULT_FREE_DISPLAY_LIMIT);

/** Partner API keys are a paid feature of the org (no tournament override); off unless a plan turns it on. */
export const partnerApiEnabled = (org: Entitled): boolean => org.entitlements?.partnerApi === true;

export const orgEntitlementsToApi = (org: Entitled): Schema<'OrgEntitlements'> => ({
  liveScores: org.entitlements?.liveScores === true,
  freeDisplayLimit: org.entitlements?.freeDisplayLimit ?? DEFAULT_FREE_DISPLAY_LIMIT,
  partnerApi: partnerApiEnabled(org),
});

export const tournamentEntitlementsToApi = (tournament: Entitled): Schema<'TournamentEntitlements'> => ({
  liveScores: tournament.entitlements?.liveScores ?? null,
  freeDisplayLimit: tournament.entitlements?.freeDisplayLimit ?? null,
});

/** The owning org's item (entitlements only matter here), or null for org-less tournaments. */
export const loadOrgEntitled = async (deps: Pick<AppDeps, 'table'>, orgId: string | undefined): Promise<Entitled | null> =>
  orgId ? (((await deps.table.get(keys.org(orgId), { consistent: true })) as Entitled | undefined) ?? null) : null;

export interface LiveAccess {
  readonly liveScores: boolean;
  readonly activeDisplays: ReadonlySet<string>;
}

const NONE: LiveAccess = { liveScores: false, activeDisplays: new Set() };

/** Who may get public live events for a tournament: every viewer (live scores), or its oldest active displays up to the free limit. */
export const loadLiveAccess = async (deps: Pick<AppDeps, 'table' | 'repos'>, tournamentId: string): Promise<LiveAccess> => {
  const tournament = await deps.repos.tournaments.get(tournamentId, { consistent: true });
  if (!tournament) return NONE;
  const org = await loadOrgEntitled(deps, tournament.orgId);
  const limit = displayLimit(tournament as Entitled, org);
  // Oldest first: after a downgrade only the first `limit` active displays stay live; newer ones wait for a revoke.
  const active = (await listDisplayRecords(deps.table, tournamentId)).filter((d) => !d.revokedAt).map((d) => d.id);
  return { liveScores: liveScoresEnabled(tournament as Entitled, org), activeDisplays: new Set(limit === null ? active : active.slice(0, limit)) };
};

/** LiveAccess per tournament, kept `ttlMs` in a warm Lambda so a downgrade or a revoked display bites within that time. */
export class LiveAccessCache {
  private readonly entries = new Map<string, { access: Promise<LiveAccess>; loadedAtMs: number }>();

  constructor(
    private readonly deps: Pick<AppDeps, 'table' | 'repos'>,
    private readonly ttlMs = 60_000,
  ) {}

  get(tournamentId: string, nowMs: number): Promise<LiveAccess> {
    const hit = this.entries.get(tournamentId);
    if (hit && nowMs - hit.loadedAtMs < this.ttlMs) return hit.access;
    const access = loadLiveAccess(this.deps, tournamentId);
    this.entries.set(tournamentId, { access, loadedAtMs: nowMs });
    access.catch(() => this.entries.delete(tournamentId));
    return access;
  }
}

/** May a public connection (a ticket, of display `displayId` when it has one) receive this tournament's live events? */
export const publicLiveAllowed = (access: LiveAccess, displayId: string | undefined): boolean =>
  access.liveScores || (displayId !== undefined && access.activeDisplays.has(displayId));
