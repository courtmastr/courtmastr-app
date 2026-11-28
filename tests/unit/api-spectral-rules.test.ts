// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

interface SpectralResult {
  code: string;
  message: string;
  severity: number;
}

const lintFixture = (): SpectralResult[] => {
  const run = spawnSync(
    'npx',
    ['spectral', 'lint', 'tests/fixtures/api/spectral-violations.yaml', '--ruleset', 'api/.spectral.yaml', '--format', 'json', '--quiet'],
    { encoding: 'utf8' },
  );
  const out = run.stdout.trim();
  if (!out.startsWith('[')) throw new Error(`Spectral produced no JSON output: ${run.stderr || out}`);
  return JSON.parse(out) as SpectralResult[];
};

describe('api/.spectral.yaml CourtMastr rules', () => {
  it('reports every rule on the violation fixture', () => {
    const errors = lintFixture().filter((r) => r.severity === 0);
    const has = (code: string, fragment: string): boolean => errors.some((r) => r.code === code && r.message.includes(fragment));

    expect(has('courtmastr-security', 'allowed only under /public/*')).toBe(true);
    expect(has('courtmastr-security', 'must declare `security: []`')).toBe(true);
    expect(has('courtmastr-authz', 'Unknown authz term "tournament:owner"')).toBe(true);
    expect(has('courtmastr-authz', 'resource placeholder {slug} is not a path parameter')).toBe(true);
    // Partner API keys (INT-02): scheme coupling, read on GET only, never on a membership path.
    expect(has('courtmastr-authz', 'term requires the "partnerKey" security scheme')).toBe(true);
    expect(has('courtmastr-authz', '"partner:read" is valid only on GET operations')).toBe(true);
    expect(has('courtmastr-authz', 'is never allowed on /tournaments/{tournamentId}/members')).toBe(true);
    expect(has('courtmastr-idempotency-key', 'must declare the Idempotency-Key header')).toBe(true);
    expect(has('courtmastr-closed-request-body', 'must be closed')).toBe(true);
    expect(has('courtmastr-public-schemas', 'forbidden property "PublicTournament.email"')).toBe(true);
    expect(has('courtmastr-public-schemas', 'forbidden property "PublicTournament.pinHint"')).toBe(true);
    expect(has('courtmastr-public-schemas', 'PublicTournament: schema must be closed')).toBe(true);
    expect(has('courtmastr-id-ref', '"matchId" must use')).toBe(true);
    expect(has('courtmastr-operation-id-camel-case', 'camel case')).toBe(true);
    expect(has('courtmastr-problem-responses', '"429"')).toBe(true);
    expect(has('courtmastr-cache', 'requires an `objectKey`')).toBe(true);
  }, 60_000);
});
