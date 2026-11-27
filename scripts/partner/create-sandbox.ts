// One-step partner sandbox (#232). Prints the sandbox ids and two partner keys as JSON (the keys are shown once).
//
//   Local API (npm run api:dev):  npm run partner:sandbox -- --local
//   Staging:  COURTMASTR_API_URL=https://<staging api host> COURTMASTR_ADMIN_TOKEN=<platform admin access token> \
//             npm run partner:sandbox -- --label acme
//
// The admin token is read from the environment only, never from an argument (AGENTS.md secrets rule). The caller
// must be a platform admin; it becomes the sandbox org's admin. Hand the partner the write key and the org id.
import { randomUUID } from 'node:crypto';
import { createPartnerSandbox, type SandboxCall } from '../../services/api/dev/partner-sandbox';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const local = args.includes('--local');
const baseUrl = (process.env.COURTMASTR_API_URL ?? (local ? `http://localhost:${process.env.API_PORT ?? 3010}` : '')).replace(/\/+$/, '').replace(/\/v1$/, '');
if (!baseUrl) {
  console.error('Set COURTMASTR_API_URL (or pass --local for npm run api:dev).');
  process.exit(2);
}

const main = async (): Promise<void> => {
  let token = process.env.COURTMASTR_ADMIN_TOKEN;
  if (!token && local) {
    // The local API's dev issuer (services/api/dev/auth-stub.ts); never present on a deployed stage.
    const res = await fetch(`${baseUrl}/__dev/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub: 'sandbox-admin', groups: ['admin'] }) });
    token = ((await res.json()) as { accessToken: string }).accessToken;
    await fetch(`${baseUrl}/v1/me`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'Sandbox Admin' }) });
  }
  if (!token) throw new Error('Set COURTMASTR_ADMIN_TOKEN to a platform admin access token.');
  const call: SandboxCall = async <T>(method: string, path: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
  const sandbox = await createPartnerSandbox(call, { label: flag('--label') });
  console.log(JSON.stringify({ apiBaseUrl: `${baseUrl}/v1`, ...sandbox }, null, 2));
};

main().catch((err: unknown) => {
  console.error('Sandbox creation failed:', err);
  process.exit(1);
});
