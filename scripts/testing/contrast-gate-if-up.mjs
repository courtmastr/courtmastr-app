#!/usr/bin/env node
// pre-pr step: runs the contrast gate (e2e/contrast-gate.spec.ts) when the local stack is already up, and skips it
// otherwise. CI always runs it with the rest of E2E.
import { spawnSync } from 'node:child_process';

const up = async (url) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
};

if (!(await up('http://127.0.0.1:3010/v1/public/health')) || !(await up('http://localhost:3000'))) {
  console.log('[contrast gate] local stack not running (api:dev on 3010, vite on 3000); skipped. CI runs it with E2E.');
  process.exit(0);
}
const run = spawnSync('npx', ['playwright', 'test', 'e2e/contrast-gate.spec.ts', '--project=feature-registration', '--trace', 'off', '--reporter=line'], { stdio: 'inherit' });
process.exit(run.status ?? 1);
