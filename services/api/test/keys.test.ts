// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { KeyPartError, gsiKeys, keys, lastSegment } from '../src/data/keys';

describe('key builders (DYNAMODB_DESIGN.md section 1)', () => {
  it('builds the documented keys', () => {
    expect(keys.user('u1')).toEqual({ PK: 'USER#u1', SK: 'PROFILE' });
    expect(keys.userContact('u1')).toEqual({ PK: 'USER#u1', SK: 'PII#CONTACT' });
    expect(keys.cognitoLink('0f8f-sub')).toEqual({ PK: 'COGNITO#0f8f-sub', SK: 'LINK' });
    expect(keys.tournament('t1')).toEqual({ PK: 'TOURN#t1', SK: 'META' });
    expect(keys.tournamentMember('t1', 'u1')).toEqual({ PK: 'TOURN#t1', SK: 'MEMBER#u1' });
    expect(keys.tournamentSlug('spring-open')).toEqual({ PK: 'TSLUG#spring-open', SK: 'CLAIM' });
    expect(keys.org('o1')).toEqual({ PK: 'ORG#o1', SK: 'PROFILE' });
    expect(keys.orgMember('o1', 'u1')).toEqual({ PK: 'ORG#o1', SK: 'MEMBER#u1' });
    expect(keys.orgSlug('club')).toEqual({ PK: 'OSLUG#club', SK: 'CLAIM' });
    expect(keys.auditEntry('t1', '2026-11-26T10:00:00.000Z', 'a1')).toEqual({ PK: 'TOURN#t1#LOG', SK: 'AUDIT#2026-11-26T10:00:00.000Z#a1' });
    expect(keys.idempotency('u1', '6f1c1f2e-8a4b-4c1d-9e2f-3a4b5c6d7e8f')).toEqual({ PK: 'IDEMP#u1#6f1c1f2e-8a4b-4c1d-9e2f-3a4b5c6d7e8f', SK: 'IDEMP' });
    expect(keys.idempotency('vol:s1', '6f1c1f2e-8a4b-4c1d-9e2f-3a4b5c6d7e8f').PK).toBe('IDEMP#vol:s1#6f1c1f2e-8a4b-4c1d-9e2f-3a4b5c6d7e8f');
    expect(keys.partnerCredential('o1', 'c1')).toEqual({ PK: 'ORG#o1#PCRED', SK: 'CRED#c1' });
    expect(keys.partnerSecret('c1')).toEqual({ PK: 'PCRED#c1', SK: 'SECRET' });
    expect(keys.externalRef('o1', 'player', 'courtreserve', 'm-1.a:b')).toEqual({ PK: 'ORG#o1#XREF', SK: 'player#courtreserve#m-1.a:b' });
    expect(keys.externalRef('o1', 'court', 'courtreserve', 'c-3', 't1')).toEqual({ PK: 'ORG#o1#XREF', SK: 'court#t1#courtreserve#c-3' });
    expect(keys.idempotency('partner:c1', '6f1c1f2e-8a4b-4c1d-9e2f-3a4b5c6d7e8f').PK).toBe('IDEMP#partner:c1#6f1c1f2e-8a4b-4c1d-9e2f-3a4b5c6d7e8f');
    expect(keys.rateCounter('partnerKey', 'partner:c1', 1764151200)).toEqual({ PK: 'RL#partnerKey#partner:c1', SK: 'W#1764151200' });
    expect(keys.rateCounter('createTournament', 'u1', 1764151200)).toEqual({ PK: 'RL#createTournament#u1', SK: 'W#1764151200' });
  });

  it('builds the documented GSI keys', () => {
    expect(gsiKeys.tournamentByOrg('o1', '2026-12-05T08:00:00Z', 't1')).toEqual({ GSI1PK: 'ORG#o1', GSI1SK: 'TOURN#2026-12-05#t1' });
    expect(gsiKeys.tournamentByStatus('draft', '2026-12-05T08:00:00Z', 't1')).toEqual({ GSI2PK: 'TSTATUS#draft', GSI2SK: '2026-12-05#t1' });
    expect(gsiKeys.tournamentMemberByUser('u1', '2026-11-26T10:00:00.000Z', 't1')).toEqual({ GSI1PK: 'USER#u1', GSI1SK: 'TOURN#2026-11-26T10:00:00.000Z#t1' });
    expect(gsiKeys.orgMemberByUser('u1', 'o1')).toEqual({ GSI1PK: 'USER#u1', GSI1SK: 'ORG#o1' });
    expect(gsiKeys.userList('2026-11-26T10:00:00.000Z', 'u1')).toEqual({ GSI2PK: 'USERS', GSI2SK: '2026-11-26T10:00:00.000Z#u1' });
  });

  it('refuses any ID that could reach another key prefix (SEC-08, SEC-13)', () => {
    for (const bad of ['t#META', 'a/b', '', 'x'.repeat(65), 'MEMBER#u', ' t1', 'é']) {
      expect(() => keys.tournament(bad), bad).toThrow(KeyPartError);
      expect(() => keys.tournamentMember('t1', bad), bad).toThrow(KeyPartError);
    }
    expect(() => keys.tournamentSlug('Upper')).toThrow(KeyPartError);
    expect(() => keys.idempotency('u1', 'not-a-uuid')).toThrow(KeyPartError);
    expect(() => keys.idempotency('u#1', '6f1c1f2e-8a4b-4c1d-9e2f-3a4b5c6d7e8f')).toThrow(KeyPartError);
    expect(() => keys.cognitoLink('sub#x')).toThrow(KeyPartError);
    expect(() => keys.partnerSecret('c#SECRET')).toThrow(KeyPartError);
    expect(() => keys.partnerCredential('o1', '../c')).toThrow(KeyPartError);
    expect(() => keys.externalRef('o1', 'player', 'courtreserve', 'a#b')).toThrow(KeyPartError);
    expect(() => keys.externalRef('o1', 'player', 'Court#Reserve', 'a')).toThrow(KeyPartError);
    expect(() => keys.externalRef('o1', 'user' as 'player', 'courtreserve', 'a')).toThrow(KeyPartError);
    expect(() => gsiKeys.tournamentByOrg('o1', 'garbage', 't1')).toThrow(KeyPartError);
  });

  it('extracts trailing ids', () => {
    expect(lastSegment('MEMBER#u1')).toBe('u1');
    expect(lastSegment('TOURN#2026-12-05#t1')).toBe('t1');
  });
});
