// TO-08: e2e/ has no fixed sleeps. A spec waits for an event or a web-first assertion (expect(locator)..., expect.poll,
// expect(...).toPass, waitForResponse, waitForURL), never for a number of milliseconds.
// `test.setTimeout(ms)` sets a test's time budget and is not a sleep, so it is allowed.
// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const E2E_DIR = path.resolve(__dirname, '../../e2e');
const SOURCE = /\.(ts|js|mjs)$/;

const SLEEP_PATTERNS: readonly RegExp[] = [
  /\bwaitForTimeout\s*\(/,
  /(^|[^.\w])setTimeout\s*\(/,
  /\bsleep\s*\(/,
  /\bdelay\s*\(\s*\d/,
];

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name.startsWith('.') ? [] : walk(full);
    return SOURCE.test(entry.name) ? [full] : [];
  });

describe('e2e fixed sleeps (TO-08)', () => {
  const files = walk(E2E_DIR);

  it('scans the e2e sources', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it('has no waitForTimeout, setTimeout or sleep in e2e/', () => {
    const hits: string[] = [];
    for (const file of files) {
      readFileSync(file, 'utf-8')
        .split('\n')
        .forEach((line, index) => {
          if (SLEEP_PATTERNS.some((pattern) => pattern.test(line))) {
            hits.push(`${path.relative(E2E_DIR, file)}:${index + 1}: ${line.trim()}`);
          }
        });
    }
    expect(hits).toEqual([]);
  });
});
