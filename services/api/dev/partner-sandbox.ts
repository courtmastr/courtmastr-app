// Partner sandbox (#232): builds a demo organization a new facility partner can build against, through the public
// API only (no table access), so the same code seeds local, staging or any other stage:
//   org -> tournament (with an external ID) -> category -> 4 courts -> 16 synced members -> event roster import
//   -> partner API entitlement on -> one sync key and one read key (shown once).
// The caller must be a platform admin (createOrganization); it becomes the sandbox org's admin.
import { randomUUID } from 'node:crypto';

export interface SandboxCall {
  <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
}

export interface PartnerSandbox {
  readonly orgId: string;
  readonly orgSlug: string;
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly courtIds: readonly string[];
  readonly playerIds: readonly string[];
  readonly registrationIds: readonly string[];
  readonly system: string;
  readonly writeKey: { readonly id: string; readonly token: string };
  readonly readKey: { readonly id: string; readonly token: string };
}

export const SANDBOX_SYSTEM = 'sandbox';
const MEMBERS = 16;

const expect2xx = <T>(what: string, res: { status: number; body: T }): T => {
  if (res.status < 200 || res.status > 299) throw new Error(`${what}: HTTP ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

/** Creates one sandbox org with demo data. `label` names it (default: a short random suffix). */
export const createPartnerSandbox = async (call: SandboxCall, options: { label?: string; startDate?: Date } = {}): Promise<PartnerSandbox> => {
  const label = (options.label ?? randomUUID().slice(0, 8)).toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const orgSlug = `sandbox-${label}`;
  const org = expect2xx('create org', await call<{ id: string }>('POST', '/v1/orgs', { name: `Partner Sandbox ${label}`, slug: orgSlug, timezone: 'America/New_York' }));

  const start = options.startDate ?? new Date(Date.now() + 30 * 86_400_000);
  const day = start.toISOString().slice(0, 10);
  const tournament = expect2xx(
    'create tournament',
    await call<{ id: string }>('POST', '/v1/tournaments', {
      name: 'Sandbox Club Open',
      format: 'single_elimination',
      startDate: `${day}T13:00:00Z`,
      endDate: `${day}T23:00:00Z`,
      timezone: 'America/New_York',
      orgId: org.id,
      externalRefs: [{ system: SANDBOX_SYSTEM, externalId: 'event-1' }],
    }),
  );
  const category = expect2xx(
    'create category',
    await call<{ id: string }>('POST', `/v1/tournaments/${tournament.id}/categories`, { name: 'Open Singles', type: 'singles', gender: 'mixed', ageGroup: 'open', format: 'single_elimination' }),
  );
  const courtIds: string[] = [];
  for (let n = 1; n <= 4; n += 1) {
    const court = expect2xx(
      `create court ${n}`,
      await call<{ id: string }>('POST', `/v1/tournaments/${tournament.id}/courts`, { name: `Court ${n}`, number: n, externalRefs: [{ system: SANDBOX_SYSTEM, externalId: `court-${n}` }] }),
    );
    courtIds.push(court.id);
  }
  const members = Array.from({ length: MEMBERS }, (_, i) => ({
    externalRef: { system: SANDBOX_SYSTEM, externalId: `member-${i + 1}` },
    firstName: `Demo${i + 1}`,
    lastName: 'Member',
    email: `demo${i + 1}.${label}@sandbox.courtmastr.invalid`,
    skillLevel: (i % 10) + 1,
  }));
  const sync = expect2xx('sync members', await call<{ results: { playerId?: string }[] }>('POST', `/v1/orgs/${org.id}/players/upserts`, { players: members }));
  const roster = members.slice(0, 12).map((m, i) => ({
    categoryId: category.id,
    firstName: m.firstName,
    lastName: m.lastName,
    email: m.email,
    externalRef: { system: SANDBOX_SYSTEM, externalId: `registration-${i + 1}` },
    paymentStatus: i % 3 === 0 ? 'unpaid' : 'paid',
    ...(i % 3 === 0 ? {} : { payment: { amountMinor: 2500, currency: 'USD', externalPaymentId: `pay-${i + 1}` } }),
  }));
  const imported = expect2xx(
    'import roster',
    await call<{ registrationIds: string[] }>('POST', `/v1/tournaments/${tournament.id}/registrations/imports`, { rows: roster, mode: 'upsert' }),
  );
  // Partner keys need the partnerApi entitlement (a paid plan); the platform admin turns it on for the sandbox org.
  expect2xx('turn on the partner API', await call('PUT', `/v1/orgs/${org.id}/entitlements`, { partnerApi: true }));
  const write = expect2xx('create sync key', await call<{ credential: { id: string }; token: string }>('POST', `/v1/orgs/${org.id}/partner-credentials`, { name: 'Sandbox sync', scope: 'sync' }));
  const read = expect2xx('create read key', await call<{ credential: { id: string }; token: string }>('POST', `/v1/orgs/${org.id}/partner-credentials`, { name: 'Sandbox read', scope: 'read' }));
  return {
    orgId: org.id,
    orgSlug,
    tournamentId: tournament.id,
    categoryId: category.id,
    courtIds,
    playerIds: sync.results.map((r) => r.playerId).filter((p): p is string => Boolean(p)),
    registrationIds: imported.registrationIds,
    system: SANDBOX_SYSTEM,
    writeKey: { id: write.credential.id, token: write.token },
    readKey: { id: read.credential.id, token: read.token },
  };
};
