// Shared runner for the rehearsal scripts (spec 07 7b). It talks to the API only: no table access, no raw token on the
// command line. Tokens come from an environment variable that holds a JSON object of role -> bearer token
// (`--tokens-env NAME`, default REHEARSAL_TOKENS_JSON), or, against a local API stack only, from the dev token issuer
// (`--dev-tokens`). Each check carries the proposal's step number so a reviewer can tick it off.
//
// Results: `<out>/result.json` and `<out>/result.md` list every step, its expectation, what was observed, pass, fail
// or gap, and the time it took. A gap names something the rehearsal cannot exercise yet (a route not built); it is
// reported, never counted as a pass.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** `--flag value` and `--flag` (boolean) pairs. Values never hold secrets: tokens are read from the environment. */
export const parseArgs = (argv) => {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
};

export const optionsFrom = (args, env = process.env) => {
  if (typeof args.api !== 'string') throw new Error('--api URL is required (for example http://127.0.0.1:3010)');
  const seed = args.seed ?? 'fresh';
  if (seed !== 'fresh' && seed !== 'migrated') throw new Error('--seed is fresh or migrated');
  const races = args.races === undefined ? 10 : Number(args.races);
  if (!Number.isInteger(races) || races < 1) throw new Error('--races is a whole number of runs');
  const tokensEnv = typeof args['tokens-env'] === 'string' ? args['tokens-env'] : 'REHEARSAL_TOKENS_JSON';
  if (args.token !== undefined) throw new Error('Pass tokens through --tokens-env NAME, never on the command line.');
  return {
    api: args.api.replace(/\/+$/, ''),
    seed,
    races,
    out: typeof args.out === 'string' ? args.out : 'rehearsal-out',
    devTokens: args['dev-tokens'] === true,
    tokensJson: args['dev-tokens'] === true ? undefined : env[tokensEnv],
    tokensEnv,
    tournamentSlug: typeof args['tournament-slug'] === 'string' ? args['tournament-slug'] : undefined,
    orgId: typeof args.org === 'string' ? args.org : undefined,
    day: typeof args.day === 'string' ? args.day : undefined,
  };
};

/**
 * A small API client: JSON in and out, an idempotency key on every write, If-Match when a version is given. A 429 is
 * waited out (Retry-After, at most three times, same idempotency key) and counted in `throttled`; the time spent
 * waiting is not in `ms`.
 */
export const apiClient = (base, { sleep = (s) => new Promise((r) => setTimeout(r, s * 1000)) } = {}) => {
  const stats = { throttled: 0 };
  const call = async (method, p, { token, body, version, key } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (method !== 'GET') headers['idempotency-key'] = key ?? randomUUID();
    if (version !== undefined && version !== null) headers['if-match'] = `"${version}"`;
    let started = performance.now();
    let res = await fetch(`${base}${p}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    for (let tries = 0; res.status === 429 && tries < 3; tries += 1) {
      stats.throttled += 1;
      await res.text();
      await sleep(Math.min(Number(res.headers.get('retry-after')) || 5, 65));
      started = performance.now();
      res = await fetch(`${base}${p}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    }
    const text = await res.text();
    let parsed = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text.slice(0, 200) };
    }
    const etag = res.headers.get('etag');
    return { status: res.status, body: parsed, ms: Math.round(performance.now() - started), version: etag ? etag.replace(/^W\//, '').replace(/"/g, '') : undefined };
  };
  return { call, stats, v1: (method, p, opts) => call(method, `/v1${p}`, opts) };
};

/** Role -> token. With dev tokens, every role is a persona on the local issuer (the admin one is a platform admin). */
export const loadTokens = async (options, client, roles) => {
  const out = new Map();
  if (options.devTokens) {
    for (const role of roles) {
      const res = await client.call('POST', '/__dev/token', { body: { sub: `rehearsal-${role}`, email: `${role}@rehearsal.test`, groups: role === 'admin' ? ['admin'] : [] } });
      if (res.status !== 200) throw new Error(`dev token for ${role}: HTTP ${res.status} (the dev issuer runs on a local API stack only)`);
      out.set(role, res.body.accessToken);
    }
    return out;
  }
  if (!options.tokensJson) throw new Error(`Set ${options.tokensEnv} to a JSON object of role -> token (roles: ${roles.join(', ')}), or pass --dev-tokens locally.`);
  for (const [k, v] of Object.entries(JSON.parse(options.tokensJson))) out.set(k, v);
  if (!out.has('admin')) throw new Error(`${options.tokensEnv} needs at least an "admin" token.`);
  return out;
};

/**
 * Paths where two JSON values differ, ignoring object key order (a body stored in DynamoDB comes back with its map
 * keys in another order). Empty when they are equal. At most `limit` paths.
 */
export const jsonDiff = (a, b, limit = 10) => {
  const out = [];
  const walk = (x, y, path) => {
    if (out.length >= limit) return;
    if (x === y) return;
    const kind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
    if (kind(x) !== kind(y) || (kind(x) !== 'object' && kind(x) !== 'array')) {
      out.push(`${path || '$'}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}`);
      return;
    }
    if (kind(x) === 'array') {
      if (x.length !== y.length) out.push(`${path}: length ${x.length} vs ${y.length}`);
      for (let i = 0; i < Math.min(x.length, y.length); i++) walk(x[i], y[i], `${path}[${i}]`);
      return;
    }
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], `${path}.${k}`);
  };
  walk(a, b, '');
  return out;
};

/**
 * A player's phone sign-in (spec 07 7b phone checks). Tokens JSON may name one as `player:<Name>` (and the account's
 * email as `player:<Name>:email`, which the roster entry must carry for the API to link it). Locally a dev token is
 * minted for `email`. Null when neither applies: the phone checks then report as skipped.
 */
export const playerEmail = (tokens, name, fallback) => tokens.get(`player:${name}:email`) ?? fallback;
export const playerToken = async (options, client, tokens, name, email) => {
  if (tokens.has(`player:${name}`)) return tokens.get(`player:${name}`);
  if (!options.devTokens) return null;
  const res = await client.call('POST', '/__dev/token', { body: { sub: `rehearsal-player-${email.replace(/[^A-Za-z0-9_-]/g, "_")}`, email, groups: [] } });
  if (res.status !== 200) throw new Error(`dev token for player ${name}: HTTP ${res.status}`);
  return res.body.accessToken;
};
/** Staff roles only: player phone entries in the tokens JSON are not staff. */
export const staffRoles = (tokens) => [...tokens].filter(([role]) => !role.startsWith('player:'));

/** The step log. `check` records pass or fail; `gap` records what cannot be exercised yet. */
export const createRecorder = () => {
  const rows = [];
  const record = (row) => {
    rows.push(row);
    return row.outcome === 'pass';
  };
  return {
    rows,
    check: (step, expectation, observed, ok, ms) => record({ step, expectation, observed: typeof observed === 'string' ? observed : JSON.stringify(observed), outcome: ok ? 'pass' : 'fail', ms: ms ?? null }),
    gap: (step, expectation, reason) => record({ step, expectation, observed: reason, outcome: 'gap', ms: null }),
    /** Runs a step; a thrown error becomes a failed row instead of stopping the rehearsal. */
    step: async (step, expectation, fn) => {
      const started = performance.now();
      try {
        await fn();
      } catch (err) {
        record({ step, expectation, observed: `error: ${err instanceof Error ? err.message : String(err)}`, outcome: 'fail', ms: Math.round(performance.now() - started) });
      }
    },
  };
};

/**
 * One race: both requests are built first, then released together. Each run gets fresh data from `setup`. `classify`
 * names the outcome of a run (an allowed outcome string, or null when not allowed); a run with a 5xx is never allowed.
 * Odd runs start the requests in reverse order. Passes when every run is allowed; warns (not fails) when only one
 * ordering was seen.
 */
export const race = async ({ runs, setup, requests, classify }) => {
  const outcomes = new Map();
  let disallowed = 0;
  let serverErrors = 0;
  const examples = [];
  for (let i = 0; i < runs; i += 1) {
    const ctx = await setup(i);
    const built = requests(ctx);
    // Odd runs start the requests in reverse order, so a server that answers in arrival order still shows both.
    const results = new Array(built.length);
    const order = built.map((_, k) => k);
    if (i % 2 === 1) order.reverse();
    await Promise.all(order.map(async (k) => { results[k] = await built[k](); }));
    if (results.some((r) => r.status >= 500)) serverErrors += 1;
    const name = results.some((r) => r.status >= 500) ? null : await classify(results, ctx);
    if (name === null) {
      disallowed += 1;
      if (examples.length < 3) examples.push(results.map((r) => `${r.status} ${r.body?.code ?? ''}`.trim()).join(' | '));
    } else outcomes.set(name, (outcomes.get(name) ?? 0) + 1);
  }
  return { ok: disallowed === 0, outcomes: Object.fromEntries(outcomes), disallowed, serverErrors, examples, bothOrderings: outcomes.size > 1 };
};

const escapeCell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** The commit under test: REHEARSAL_COMMIT, then GITHUB_SHA, then the checkout's HEAD; null when none is known. */
export const currentCommit = (env = process.env) => {
  const given = env.REHEARSAL_COMMIT || env.GITHUB_SHA;
  if (given) return given;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
};

export const writeResults = async (out, meta, rows) => {
  await mkdir(out, { recursive: true });
  const totals = { pass: 0, fail: 0, gap: 0, warn: 0 };
  for (const r of rows) totals[r.outcome] = (totals[r.outcome] ?? 0) + 1;
  // The acceptance report refuses results from different commits (spec 07 section 7).
  const result = { commit: currentCommit(), ...meta, finishedAt: new Date().toISOString(), totals, rows };
  await writeFile(path.join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  const md = [
    `# ${meta.rehearsal} (${meta.seed})`,
    '',
    `API ${meta.api}, ${meta.races} runs per race, started ${meta.startedAt}.`,
    '',
    `**${totals.fail === 0 ? 'PASS' : 'FAIL'}**: ${totals.pass} pass, ${totals.fail} fail, ${totals.warn} warn, ${totals.gap} gap.`,
    '',
    '| Step | Expectation | Observed | Outcome | ms |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${escapeCell(r.step)} | ${escapeCell(r.expectation)} | ${escapeCell(r.observed)} | ${r.outcome} | ${r.ms ?? ''} |`),
    '',
  ].join('\n');
  await writeFile(path.join(out, 'result.md'), md);
  return result;
};

/** `HH:MM` on a venue-local day in an IANA zone -> ISO instant (no dependency; two passes settle DST edges). */
export const zonedInstant = (day, hhmm, timeZone) => {
  const target = Date.parse(`${day}T${hhmm}:00Z`);
  let guess = target;
  for (let i = 0; i < 2; i += 1) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
    const shown = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`);
    guess += target - shown;
  }
  return new Date(guess).toISOString();
};
