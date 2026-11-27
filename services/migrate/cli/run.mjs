#!/usr/bin/env node
// Bundles a TypeScript entry (cli/main.ts) with esbuild and runs it with Node, forwarding signals.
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
  console.error('usage: node cli/run.mjs <entry.ts> [args...]');
  process.exit(2);
}
const outDir = path.resolve(serviceRoot, '..', '..', 'node_modules', '.cache', 'services-migrate-cli');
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

// Relative paths in the arguments resolve against the caller's directory (npm -w sets INIT_CWD).
const child = spawn(process.execPath, ['--enable-source-maps', outfile, ...process.argv.slice(3)], { stdio: 'inherit', cwd: process.env.INIT_CWD ?? process.cwd() });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
