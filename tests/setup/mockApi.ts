// Helpers for faking the typed API client in src/services/api.ts. In a test:
//   const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
//   vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal()), api }));
// and resolve each method like openapi-fetch does: api.GET.mockResolvedValue(apiOk(data)).
export const apiOk = <T>(data: T, status = 200): { data: T; error: undefined; response: Response } => ({
  data,
  error: undefined,
  response: new Response(null, { status: status === 204 ? 204 : status }),
});

export const apiFail = (
  status: number,
  problem: Record<string, unknown> = {},
): { data: undefined; error: Record<string, unknown>; response: Response } => ({
  data: undefined,
  error: { type: 'about:blank', title: 'Error', status, ...problem },
  response: new Response(null, { status }),
});

export const page = <T>(items: T[], nextCursor: string | null = null): { items: T[]; nextCursor: string | null } => ({ items, nextCursor });
