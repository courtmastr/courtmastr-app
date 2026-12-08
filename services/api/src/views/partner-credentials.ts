// API view of a partner credential (INT-01). Built field by field from the metadata record, which never holds the
// secret or its hash, so neither can reach a response.
import type { Schema } from '@courtmastr/api-types';
import type { PartnerCredentialRecord } from '../partner/credentials';

export const partnerCredentialToApi = (c: PartnerCredentialRecord): Schema<'PartnerCredential'> => ({
  id: c.id,
  orgId: c.orgId,
  name: c.name,
  scope: c.scope,
  status: c.status,
  mode: c.mode,
  createdBy: c.createdBy,
  createdAt: c.createdAt,
  ...(c.rotatedAt ? { rotatedAt: c.rotatedAt } : {}),
  ...(c.revokedAt ? { revokedAt: c.revokedAt } : {}),
  ...(c.revokedBy ? { revokedBy: c.revokedBy } : {}),
});

/** Responses that carry a key are never stored by a cache. */
export const NO_STORE = { 'cache-control': 'no-store' } as const;
