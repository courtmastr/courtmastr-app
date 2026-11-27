import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findMissingPrecacheFiles, readPrecacheUrls } from '../../scripts/aws/check-precache.mjs';

// Shape of a minified generateSW output (vite-plugin-pwa / workbox-build).
const SW = 'define(["./workbox-1"],(function(e){"use strict";self.skipWaiting(),e.precacheAndRoute('
  + '[{url:"assets/index-abc.js",revision:null},{url:"index.html",revision:"1"},'
  + '{url:"bracket-test.html",revision:"2"},{url:"printables/qr-card.html",revision:"3"}],{}),'
  + 'e.registerRoute((({url:e})=>e.pathname.startsWith("/v1/public/")),new e.StaleWhileRevalidate,"GET")}));';

describe('check-precache (C-02)', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('reads only the precache manifest URLs', () => {
    expect(readPrecacheUrls(SW)).toEqual(['assets/index-abc.js', 'index.html', 'bracket-test.html', 'printables/qr-card.html']);
  });

  it('reports precache URLs whose file was removed from dist after the build', () => {
    dir = mkdtempSync(join(tmpdir(), 'precache-'));
    mkdirSync(join(dir, 'assets'));
    mkdirSync(join(dir, 'printables'));
    writeFileSync(join(dir, 'sw.js'), SW);
    for (const f of ['assets/index-abc.js', 'index.html', 'printables/qr-card.html']) writeFileSync(join(dir, f), '');

    expect(findMissingPrecacheFiles(dir)).toEqual(['bracket-test.html']);

    writeFileSync(join(dir, 'bracket-test.html'), '');
    expect(findMissingPrecacheFiles(dir)).toEqual([]);
  });

  it('fails loudly when sw.js has no precache manifest', () => {
    expect(() => readPrecacheUrls('self.skipWaiting()')).toThrow(/precacheAndRoute/);
  });
});
