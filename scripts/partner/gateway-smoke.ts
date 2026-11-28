// Gateway smoke test (ARCH-11), run after a staging deploy and before the first production partner key:
//
//   COURTMASTR_API_URL=https://<staging api host> COURTMASTR_ADMIN_TOKEN=<platform admin access token> \
//     npm run partner:smoke
//
// The admin token is read from the environment only (AGENTS.md secrets rule). Exits 1 when any check differs.
// A non-local host is treated as a deployed gateway, whose Lambda authorizer refuses with 403 (see gateway-smoke.ts).
import { runGatewaySmoke, type SmokeCall } from '../../services/api/dev/gateway-smoke';

const baseUrl = (process.env.COURTMASTR_API_URL ?? '').replace(/\/+$/, '').replace(/\/v1$/, '');
const token = process.env.COURTMASTR_ADMIN_TOKEN;
if (!baseUrl || !token) {
  console.error('Set COURTMASTR_API_URL and COURTMASTR_ADMIN_TOKEN.');
  process.exit(2);
}

const call: SmokeCall = async <T>(method: string, path: string, options: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), 'content-type': 'application/json', ...(options.headers ?? {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
};

const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname);

runGatewaySmoke(call, token, undefined, isLocal ? 401 : 403)
  .then((checks) => {
    for (const c of checks) console.log(`${c.actual === c.expected ? 'ok  ' : 'FAIL'} ${c.name}: expected ${c.expected}, got ${c.actual}`);
    if (checks.some((c) => c.actual !== c.expected)) process.exit(1);
  })
  .catch((err: unknown) => {
    console.error('Gateway smoke test failed:', err);
    process.exit(1);
  });
