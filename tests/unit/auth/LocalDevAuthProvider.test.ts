import { describe, expect, it, vi } from 'vitest';
import { AuthProviderError } from '@/services/auth/AuthProvider';
import { LocalDevAuthProvider, personaSubject } from '@/services/auth/LocalDevAuthProvider';

const b64 = (value: string): string => btoa(value).replace(/=+$/, '');
const jwt = (payload: Record<string, unknown>): string => `${b64('{"alg":"none"}')}.${b64(JSON.stringify(payload))}.sig`;

const memoryStorage = (): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
};

const tokenResponse = (exp: number): Response =>
  new Response(JSON.stringify({ accessToken: jwt({ sub: 'x', exp }), expiresIn: 3600 }), { status: 200 });

describe('LocalDevAuthProvider', () => {
  it('derives the dev issuer subject from the email', () => {
    expect(personaSubject('  Admin@CourtMastr.com ')).toBe('dev-admin-courtmastr-com');
  });

  it('signs in through POST /__dev/token with only sub and email, and remembers the persona', async () => {
    const nowMs = 1_000_000;
    const fetchFn = vi.fn().mockResolvedValue(tokenResponse(nowMs / 1000 + 3600));
    const storage = memoryStorage();
    const provider = new LocalDevAuthProvider({ baseUrl: 'http://api.local/', storage, fetch: fetchFn, now: () => nowMs });

    const session = await provider.signInWithPassword('Organizer@courtmastr.com', 'local-dev');

    expect(fetchFn).toHaveBeenCalledWith('http://api.local/__dev/token', expect.objectContaining({ method: 'POST' }));
    const body = JSON.parse(String(fetchFn.mock.calls[0][1].body)) as Record<string, unknown>;
    expect(body).toEqual({ sub: 'dev-organizer-courtmastr-com', email: 'organizer@courtmastr.com' });
    expect(body).not.toHaveProperty('groups');
    expect(session.email).toBe('organizer@courtmastr.com');
    expect(session.expiresAtMs).toBe(nowMs + 3_600_000);
    expect(storage.items.size).toBe(1);
  });

  it('reuses a fresh token and re-issues one close to expiry', async () => {
    let nowMs = 1_000_000;
    const fetchFn = vi.fn().mockImplementation(() => Promise.resolve(tokenResponse(nowMs / 1000 + 120)));
    const provider = new LocalDevAuthProvider({ storage: memoryStorage(), fetch: fetchFn, now: () => nowMs });

    await provider.signInWithPassword('player@courtmastr.com', 'x');
    await provider.getAccessToken();
    expect(fetchFn).toHaveBeenCalledTimes(1);

    nowMs += 90_000; // inside the 60s refresh margin
    await provider.getAccessToken();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('restores the stored persona after a reload and forgets it on sign-out', async () => {
    const storage = memoryStorage();
    const fetchFn = vi.fn().mockImplementation(() => Promise.resolve(tokenResponse(9_999_999_999)));
    await new LocalDevAuthProvider({ storage, fetch: fetchFn }).signInWithPassword('admin@courtmastr.com', 'x');

    const reloaded = new LocalDevAuthProvider({ storage, fetch: fetchFn });
    const restored = await reloaded.restore();
    expect(restored?.sub).toBe('dev-admin-courtmastr-com');

    await reloaded.signOut();
    expect(storage.items.size).toBe(0);
    expect(await reloaded.getAccessToken()).toBeNull();
  });

  it('maps issuer failures to stable error codes', async () => {
    const disabled = new LocalDevAuthProvider({ storage: memoryStorage(), fetch: vi.fn().mockResolvedValue(new Response('{}', { status: 403 })) });
    await expect(disabled.signInWithPassword('a@b.co', 'x')).rejects.toMatchObject({ code: 'user_disabled' });

    const down = new LocalDevAuthProvider({ storage: memoryStorage(), fetch: vi.fn().mockRejectedValue(new TypeError('fetch failed')) });
    await expect(down.signInWithPassword('a@b.co', 'x')).rejects.toMatchObject({ code: 'network' });

    await expect(down.signInWithPassword('not-an-email', 'x')).rejects.toBeInstanceOf(AuthProviderError);
    await expect(down.signUp('a@b.co', 'short', 'A')).rejects.toMatchObject({ code: 'weak_password' });
    await expect(down.signInWithGoogle()).rejects.toMatchObject({ code: 'google_unavailable' });
  });

  it('signs up straight into a session carrying the display name', async () => {
    const provider = new LocalDevAuthProvider({ storage: memoryStorage(), fetch: vi.fn().mockResolvedValue(tokenResponse(9_999_999_999)) });
    const result = await provider.signUp('new@courtmastr.com', 'long-enough', ' New Player ');
    expect(result.status).toBe('signed_in');
    expect(result.status === 'signed_in' && result.session.displayName).toBe('New Player');
  });

  it('accepts any password change for the signed-in persona but refuses an empty current password', async () => {
    const provider = new LocalDevAuthProvider({ storage: memoryStorage(), fetch: vi.fn().mockResolvedValue(tokenResponse(9_999_999_999)) });
    await expect(provider.changePassword('old', 'new-password-1')).rejects.toMatchObject({ code: 'not_signed_in' });

    await provider.signInWithPassword('player@courtmastr.com', 'local-dev');
    await expect(provider.changePassword('old', 'new-password-1')).resolves.toBeUndefined();
    await expect(provider.changePassword('', 'new-password-1')).rejects.toMatchObject({ code: 'invalid_credentials' });
    await expect(provider.changePassword('old', 'short')).rejects.toMatchObject({ code: 'weak_password' });
  });
});
