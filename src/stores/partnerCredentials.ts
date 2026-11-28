// Partner Credentials Store — partner API keys of one org (create, rotate, revoke, last use) for org admins (#290).
// The key itself is only ever in the create or rotate answer; it is handed to the caller and never kept in state.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api, call, toDate, type Schema } from '@/services/api';
import { logger } from '@/utils/logger';

export type PartnerKeyScope = Schema<'PartnerCredentialScope'>;
export type PartnerKeyStatus = Schema<'PartnerCredentialStatus'>;

export interface PartnerKey {
  id: string;
  name: string;
  scope: PartnerKeyScope;
  status: PartnerKeyStatus;
  createdAt: Date | undefined;
  rotatedAt: Date | undefined;
  revokedAt: Date | undefined;
  /** The last UTC day with requests in the last 30 days; null when unused in that window, undefined while unknown. */
  lastUsedOn: Date | null | undefined;
}

export interface IssuedPartnerKey {
  key: PartnerKey;
  /** `cmk_<credentialId>.<secret>`: shown once, never stored. */
  token: string;
}

export const USAGE_WINDOW_DAYS = 30;

const mapKey = (c: Schema<'PartnerCredential'>): PartnerKey => ({
  id: c.id,
  name: c.name,
  scope: c.scope,
  status: c.status,
  createdAt: toDate(c.createdAt),
  rotatedAt: toDate(c.rotatedAt),
  revokedAt: toDate(c.revokedAt),
  lastUsedOn: undefined,
});

/** The newest day with at least one request, or null. Days are oldest first (API contract). */
export const lastUsedDay = (days: readonly Schema<'PartnerUsageDay'>[]): Date | null => {
  for (let i = days.length - 1; i >= 0; i -= 1) {
    if (days[i].requests > 0) return toDate(`${days[i].date}T00:00:00Z`) ?? null;
  }
  return null;
};

/** The visible prefix of a key: "cmk_" plus the first characters of its id. The secret is never shown. */
export const keyPrefix = (credentialId: string): string => `cmk_${credentialId.slice(0, 6)}…`;

export const usePartnerCredentialsStore = defineStore('partnerCredentials', () => {
  const keys = ref<PartnerKey[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  const upsert = (key: PartnerKey): void => {
    const index = keys.value.findIndex((k) => k.id === key.id);
    if (index === -1) keys.value.unshift(key);
    else keys.value.splice(index, 1, { ...key, lastUsedOn: keys.value[index].lastUsedOn });
  };

  const loadUsage = async (orgId: string, key: PartnerKey): Promise<void> => {
    try {
      const usage = await call(
        api.GET('/orgs/{orgId}/partner-credentials/{credentialId}/usage', {
          params: { path: { orgId, credentialId: key.id }, query: { days: USAGE_WINDOW_DAYS } },
        }),
        { toast: false },
      );
      const current = keys.value.find((k) => k.id === key.id);
      if (current) current.lastUsedOn = lastUsedDay(usage.days);
    } catch (err) {
      // "Last used" is a nice-to-have: the list stays usable without it.
      logger.warn(`Could not load usage of partner key ${key.id}`, err);
    }
  };

  const fetchKeys = async (orgId: string): Promise<void> => {
    loading.value = true;
    error.value = null;
    try {
      const list = await call(api.GET('/orgs/{orgId}/partner-credentials', { params: { path: { orgId } } }), { toast: false });
      keys.value = list.items.map(mapKey).sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
      await Promise.all(keys.value.filter((k) => k.status === 'active').map((k) => loadUsage(orgId, k)));
    } catch (err) {
      logger.error('Error fetching partner keys:', err);
      error.value = 'Partner keys could not be loaded.';
    } finally {
      loading.value = false;
    }
  };

  const createKey = async (orgId: string, name: string, scope: PartnerKeyScope): Promise<IssuedPartnerKey> => {
    const issued = await call(
      api.POST('/orgs/{orgId}/partner-credentials', { params: { path: { orgId } }, body: { name: name.trim(), scope } }),
      { toast: 'Failed to create key' },
    );
    const key = { ...mapKey(issued.credential), lastUsedOn: null };
    upsert(key);
    return { key, token: issued.token };
  };

  const rotateKey = async (orgId: string, credentialId: string): Promise<IssuedPartnerKey> => {
    const issued = await call(
      api.POST('/orgs/{orgId}/partner-credentials/{credentialId}/rotate', { params: { path: { orgId, credentialId } } }),
      { toast: 'Failed to rotate key' },
    );
    const key = mapKey(issued.credential);
    upsert(key);
    return { key, token: issued.token };
  };

  const revokeKey = async (orgId: string, credentialId: string): Promise<void> => {
    await call(api.DELETE('/orgs/{orgId}/partner-credentials/{credentialId}', { params: { path: { orgId, credentialId } } }), {
      toast: 'Failed to revoke key',
    });
    const current = keys.value.find((k) => k.id === credentialId);
    if (current) {
      current.status = 'revoked';
      current.revokedAt = new Date();
    }
  };

  const reset = (): void => {
    keys.value = [];
    error.value = null;
  };

  return { keys, loading, error, fetchKeys, createKey, rotateKey, revokeKey, reset };
});
