// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { CLIENT_VERSION_HEADER, createApiClient } from '../src';

const capture = (): { requests: Request[]; fetch: (input: Request) => Promise<Response> } => {
  const requests: Request[] = [];
  return {
    requests,
    fetch: async (input: Request) => {
      requests.push(input);
      return new Response(JSON.stringify({ id: 't1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  };
};

describe('@courtmastr/api-client', () => {
  it('builds typed URLs and sends the bearer token', async () => {
    const { requests, fetch } = capture();
    const client = createApiClient('https://api.example.test/v1', async () => 'tok-123', { fetch, clientVersion: '2.18.1' });

    const { data, error } = await client.GET('/tournaments/{tournamentId}', { params: { path: { tournamentId: 't1' } } });

    expect(error).toBeUndefined();
    expect(data?.id).toBe('t1');
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://api.example.test/v1/tournaments/t1');
    expect(requests[0].headers.get('Authorization')).toBe('Bearer tok-123');
    expect(requests[0].headers.get(CLIENT_VERSION_HEADER)).toBe('2.18.1');
  });

  it('omits Authorization when there is no token', async () => {
    const { requests, fetch } = capture();
    const client = createApiClient('https://api.example.test/v1', () => null, { fetch });

    await client.GET('/public/health');

    expect(requests[0].headers.has('Authorization')).toBe(false);
    expect(requests[0].headers.has(CLIENT_VERSION_HEADER)).toBe(false);
  });

  it('keeps a per-request Authorization header instead of the provider token', async () => {
    const { requests, fetch } = capture();
    let asked = 0;
    const client = createApiClient('https://api.example.test/v1', () => {
      asked += 1;
      return 'staff-jwt';
    }, { fetch });

    await client.GET('/volunteer-sessions/current', { headers: { Authorization: 'Bearer volunteer-tok' } });

    expect(requests[0].headers.get('Authorization')).toBe('Bearer volunteer-tok');
    expect(asked).toBe(0);
  });
});
