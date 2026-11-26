#!/usr/bin/env node
// Bundles a TypeScript entry (dev/main.ts, dev/seed.ts) with esbuild and runs it with Node, forwarding signals.
// Workspace packages are TypeScript sources, so they are bundled; npm dependencies stay external.
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(here, '..');
const entry = process.argv[2];
if (!entry) {
  console.error('usage: node dev/run.mjs <entry.ts> [args...]');
  process.exit(2);
}
const outDir = path.resolve(serviceRoot, '..', '..', 'node_modules', '.cache', 'services-api-dev');
await mkdir(outDir, { recursive: true });
const outfile = path.join(outDir, `${path.basename(entry, '.ts')}.mjs`);

await build({
  entryPoints: [path.resolve(serviceRoot, entry)],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'inline',
  logLevel: 'warning',
  external: ['@aws-sdk/*', '@smithy/*', '@aws-lambda-powertools/*', 'aws-jwt-verify', 'aws-jwt-verify/*', 'ajv', 'ajv/*', 'ajv-formats', 'ajv-formats/*'],
});

const child = spawn(process.execPath, ['--enable-source-maps', outfile, ...process.argv.slice(3)], { stdio: 'inherit', cwd: serviceRoot });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
