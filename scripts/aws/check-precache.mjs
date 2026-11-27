// C-02: fail the deploy when the service worker precaches a file that is not in the upload.
// Workbox precaching is all-or-nothing: one missing URL fails the whole service-worker install.
// Usage: node scripts/aws/check-precache.mjs [distDir]   (default: dist)
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Returns the URLs listed in the `precacheAndRoute([...])` manifest of a generated sw.js. */
export const readPrecacheUrls = (swSource) => {
  const start = swSource.indexOf('precacheAndRoute(');
  if (start < 0) throw new Error('check-precache: no precacheAndRoute( call found in sw.js');
  const end = swSource.indexOf(']', start);
  if (end < 0) throw new Error('check-precache: precache manifest is not closed in sw.js');
  const manifest = swSource.slice(start, end);
  const urls = [];
  for (const match of manifest.matchAll(/["']?url["']?\s*:\s*["']([^"']+)["']/g)) urls.push(match[1]);
  return urls;
};

/** Returns the precache URLs of `<distDir>/sw.js` that have no file in `distDir`. */
export const findMissingPrecacheFiles = (distDir) => {
  const swSource = readFileSync(join(distDir, 'sw.js'), 'utf8');
  return readPrecacheUrls(swSource).filter((url) => {
    const path = decodeURIComponent(url.split(/[?#]/)[0].replace(/^\//, ''));
    return !existsSync(join(distDir, path));
  });
};

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  const distDir = resolve(process.argv[2] ?? 'dist');
  const urls = readPrecacheUrls(readFileSync(join(distDir, 'sw.js'), 'utf8'));
  const missing = findMissingPrecacheFiles(distDir);
  if (missing.length > 0) {
    console.error(`check-precache: ${missing.length} precache URL(s) missing from ${distDir}:`);
    for (const url of missing) console.error(`- ${url}`);
    process.exit(1);
  }
  console.log(`check-precache: all ${urls.length} precache URLs exist in ${distDir}`);
}
