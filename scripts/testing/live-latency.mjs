#!/usr/bin/env node
// Live scores latency harness (spec 01 section 9). Node 22 (global fetch and WebSocket) and the installed Playwright.
//
// Config comes from the environment only, so no secret lands in shell history:
//   BASE_URL         the SPA (https://d29e0184zifyr7.cloudfront.net)
//   API_URL          the API including /v1 (https://.../v1)
//   TOURNAMENT_SLUG, TOURNAMENT_ID, MATCH_ID, COURT_ID   an in-progress match on a court
//   SCORER_TOKEN     bearer token of a user who may score the match
//   DISPLAY_KEY      optional: open the TV board and overlay through a venue display link (#dk=)
//   BROADCASTER_LOG_GROUP  optional: print broadcaster buildMs/postMs/oldestRecordAgeMs percentiles (aws CLI)
//   OUT              JSON output file (default live-latency-<time>.json)
//
// Modes: --taps (default, 50 taps per screen, one every 3 s), --drop (30 s offline, 3 points and a completion
// while offline, caught up within 5 s), --viewers N (N/2 tickets, 2 sockets each, opened over 60 s).
// Exit code 1 when a gate misses: p95 under 2 s and max under 5 s per screen; drop caught up within 5 s.
// Known limit (RamC, 2026-12-01): the first point after the stack sat idle can take ~5 s (Lambda cold start with $0
// idle, no provisioned concurrency). The 200-viewer run passed at p50 642 ms, p95 1724 ms with one such tap.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const env = (name, required = true) => {
  const value = process.env[name];
  if (required && !value) throw new Error(`Set ${name} in the environment.`);
  return value ?? '';
};
const BASE_URL = env('BASE_URL').replace(/\/$/, '');
const API_URL = env('API_URL').replace(/\/$/, '');
const SLUG = env('TOURNAMENT_SLUG');
const TOURNAMENT_ID = env('TOURNAMENT_ID');
const MATCH_ID = env('MATCH_ID');
const COURT_ID = env('COURT_ID');
const TOKEN = env('SCORER_TOKEN');
const DISPLAY_KEY = env('DISPLAY_KEY', false);
const args = process.argv.slice(2);
const mode = args.includes('--drop') ? 'drop' : args.includes('--viewers') ? 'viewers' : 'taps';
const viewers = Number(args[args.indexOf('--viewers') + 1]) || 200;
const TAPS = Number(process.env.TAPS ?? 50);
const TAP_EVERY_MS = 3_000;
const GATE = { p95: 2_000, max: 5_000, dropCatchUp: 5_000 };

const keyed = (url) => (DISPLAY_KEY ? `${url}#dk=${encodeURIComponent(DISPLAY_KEY)}` : url);
const SCREENS = [
  { name: 'public page', url: `${BASE_URL}/t/${SLUG}`, selector: '[data-testid^="score-row-"]' },
  { name: 'TV board', url: keyed(`${BASE_URL}/tournaments/${TOURNAMENT_ID}/schedule?view=display`), selector: '.display-live-card__score' },
  { name: 'court overlay', url: keyed(`${BASE_URL}/overlay/${TOURNAMENT_ID}/court/${COURT_ID}`), selector: '.broadcast-main-score' },
];

const api = async (method, path, body, headers = {}) => {
  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID(), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
};
const matchPath = `/tournaments/${TOURNAMENT_ID}/matches/${MATCH_ID}`;
const readMatch = () => api('GET', matchPath);
/** One point for side 1 in the current game; resolves with t0, taken just before the request leaves. */
const tap = async () => {
  const m = await readMatch();
  const gameNumber = (m.scores ?? []).filter((g) => g.isComplete).length + 1;
  const t0 = Date.now();
  await api('POST', `${matchPath}/points`, { seq: (m.lastSeq ?? 0) + 1, side: 'participant1', delta: 1, gameNumber }, { 'If-Match': `"${m.version}"` });
  return t0;
};

const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? NaN;
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? NaN };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textOf = (page, selector) => page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.textContent ?? '').join('|'), selector);

const runTaps = async (browser) => {
  const results = {};
  for (const screen of SCREENS) {
    const page = await browser.newPage();
    await page.goto(screen.url);
    await page.waitForSelector(screen.selector, { timeout: 30_000 });
    const samples = [];
    for (let i = 0; i < TAPS; i += 1) {
      const before = await textOf(page, screen.selector);
      const t0 = await tap();
      try {
        await page.waitForFunction(({ s, b }) => [...document.querySelectorAll(s)].map((e) => e.textContent ?? '').join('|') !== b, { s: screen.selector, b: before }, { timeout: 15_000, polling: 'raf' });
        samples.push(Date.now() - t0);
      } catch {
        samples.push(15_000);
      }
      await sleep(Math.max(0, TAP_EVERY_MS - (Date.now() - t0)));
    }
    results[screen.name] = { ...stats(samples), samples };
    await page.close();
  }
  return results;
};

const runDrop = async (browser) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const screen = SCREENS[1];
  await page.goto(screen.url);
  await page.waitForSelector(screen.selector, { timeout: 30_000 });
  await context.setOffline(true);
  for (let i = 0; i < 3; i += 1) await tap();
  const m = await readMatch();
  await api('PUT', `${matchPath}/scores`, { scores: m.scores.map((g) => ({ gameNumber: g.gameNumber, score1: g.score1, score2: g.score2 })), complete: true }, { 'If-Match': `"${m.version}"` }).catch((err) => {
    console.warn('Completion while offline failed (a game may still be open):', err.message);
  });
  await sleep(30_000);
  const back = Date.now();
  await context.setOffline(false);
  const ok = await page.waitForFunction((s) => document.querySelectorAll(s).length === 0, screen.selector, { timeout: GATE.dropCatchUp }).then(() => true, () => false);
  return { caughtUpMs: ok ? Date.now() - back : null, passed: ok };
};

const runViewers = async () => {
  const sockets = [];
  const receipts = new Map();
  const tickets = Math.ceil(viewers / 2);
  for (let i = 0; i < tickets; i += 1) {
    const ticketResponse = await fetch(`${API_URL}/public/tournaments/${SLUG}/live-tickets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!ticketResponse.ok) throw new Error(`live ticket answered ${ticketResponse.status}`);
    const t = await ticketResponse.json();
    for (let s = 0; s < 2; s += 1) {
      const ws = new WebSocket(`${t.wsUrl}?token=${encodeURIComponent(t.ticket)}`);
      const id = sockets.length;
      ws.onopen = () => ws.send(JSON.stringify({ action: 'subscribe', channel: `tournament/${TOURNAMENT_ID}` }));
      ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.type !== 'matchUpdated' || msg.data?.matchId !== MATCH_ID) return;
        const key = `${id}:${msg.data.version}`;
        if (!receipts.has(key)) receipts.set(key, Date.now());
      };
      sockets.push(ws);
    }
    await sleep(60_000 / tickets);
  }
  await sleep(2_000);
  const samples = [];
  for (let i = 0; i < Math.min(TAPS, 20); i += 1) {
    const t0 = await tap();
    await sleep(TAP_EVERY_MS);
    const version = (await readMatch()).version;
    for (let id = 0; id < sockets.length; id += 1) {
      const at = receipts.get(`${id}:${version}`);
      samples.push(at ? at - t0 : 15_000);
    }
  }
  sockets.forEach((ws) => ws.close());
  return { sockets: sockets.length, ...stats(samples) };
};

const broadcasterPercentiles = (startMs, endMs) => {
  const group = process.env.BROADCASTER_LOG_GROUP;
  if (!group) return null;
  const query = 'filter ispresent(buildMs) | stats pct(buildMs, 50) as build_p50, pct(buildMs, 95) as build_p95, pct(postMs, 95) as post_p95, pct(oldestRecordAgeMs, 95) as age_p95';
  const aws = (...a) => JSON.parse(execFileSync('aws', [...a, '--output', 'json'], { encoding: 'utf8' }));
  const { queryId } = aws('logs', 'start-query', '--log-group-name', group, '--start-time', String(Math.floor(startMs / 1000)), '--end-time', String(Math.ceil(endMs / 1000) + 60), '--query-string', query);
  for (let i = 0; i < 30; i += 1) {
    const result = aws('logs', 'get-query-results', '--query-id', queryId);
    if (result.status === 'Complete') return Object.fromEntries((result.results[0] ?? []).map((f) => [f.field, Number(f.value)]));
    execFileSync('sleep', ['2']);
  }
  return { error: 'Logs Insights query did not finish' };
};

const main = async () => {
  const started = Date.now();
  const browser = mode === 'viewers' ? null : await chromium.launch();
  let report;
  let passed = true;
  try {
    if (mode === 'taps') {
      const screens = await runTaps(browser);
      report = { mode, screens };
      console.table(Object.fromEntries(Object.entries(screens).map(([name, s]) => [name, { p50: s.p50, p95: s.p95, max: s.max }])));
      passed = Object.values(screens).every((s) => s.p95 < GATE.p95 && s.max < GATE.max);
    } else if (mode === 'drop') {
      report = { mode, drop: await runDrop(browser) };
      console.table({ drop: report.drop });
      passed = report.drop.passed;
    } else {
      report = { mode, viewers: await runViewers() };
      console.table({ viewers: { sockets: report.viewers.sockets, p50: report.viewers.p50, p95: report.viewers.p95, max: report.viewers.max } });
      passed = report.viewers.p95 < GATE.p95;
    }
  } finally {
    await browser?.close();
  }
  report.broadcaster = broadcasterPercentiles(started, Date.now());
  if (report.broadcaster) console.table({ broadcaster: report.broadcaster });
  report.passed = passed;
  const out = process.env.OUT ?? `live-latency-${new Date(started).toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`${passed ? 'PASS' : 'FAIL'}: results in ${out}`);
  process.exit(passed ? 0 : 1);
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
