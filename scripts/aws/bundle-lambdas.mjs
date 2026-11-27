#!/usr/bin/env node
// Lambda bundles for infra/terraform/aws (ADR-001 4.3, 4.8): one esbuild bundle per service entry point, zipped
// deterministically into build/lambda/<artifact>.zip with build/lambda/manifest.json ({artifact: {sha256, bytes}}).
// Terraform reads the zips from that directory (lambda_artifacts_dir) or from the artifacts bucket at
// <artifact_version>/<artifact>.zip after CI uploads them. Node 22, ESM, arm64-agnostic (pure JS).
//
// Guards (ADR-001 4.7 safety rails): a bundle fails when it pulls in the local runner (services/*/dev), the auth stub
// or the in-process DynamoDB fake, or when its output mentions the local token issuer.
//
// Usage: npm run bundle:lambdas [-- --out <dir>]
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createZip } from './zip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const outArg = process.argv.indexOf('--out');
const OUT_DIR = path.resolve(ROOT, outArg > 0 ? process.argv[outArg + 1] : 'build/lambda');

/** Artifact name -> entry point. Terraform maps functions to artifacts + handler exports (modules/courtmastr). */
export const BUNDLES = {
  api: 'services/api/src/lambda.ts',
  authorizer: 'services/api/src/authorizers/lambda.ts',
  realtime: 'services/realtime/src/lambda.ts',
  projector: 'services/projector/src/lambda.ts',
  'cognito-triggers': 'services/cognito-triggers/src/lambda.ts',
};

const FORBIDDEN_INPUTS = [/^services\/[^/]+\/dev\//, /^packages\/ddb-local-fake\//, /auth-stub/];
const FORBIDDEN_OUTPUT = ['dev-idp', '/__dev/token'];

// Some CommonJS dependencies call require() at runtime; give the ESM bundle a real one.
const BANNER = "import { createRequire as __cmCreateRequire } from 'node:module'; const require = __cmCreateRequire(import.meta.url);";

const listFiles = async (dir, prefix = '') => {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(path.join(dir, entry.name), rel)));
    else out.push(rel);
  }
  return out;
};

const bundle = async (name, entry) => {
  const stage = path.join(OUT_DIR, name);
  await rm(stage, { recursive: true, force: true });
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: { index: entry },
    outdir: stage,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outExtension: { '.js': '.mjs' },
    chunkNames: 'chunks/[name]-[hash]',
    minifyWhitespace: true,
    minifySyntax: true,
    keepNames: true,
    legalComments: 'none',
    banner: { js: BANNER },
    define: { 'process.env.NODE_ENV': '"production"' },
    metafile: true,
    logLevel: 'warning',
  });
  const bad = Object.keys(result.metafile.inputs).filter((input) => FORBIDDEN_INPUTS.some((re) => re.test(input)));
  if (bad.length > 0) throw new Error(`${name}: the bundle includes dev-only modules:\n  ${bad.join('\n  ')}`);

  const files = (await listFiles(stage)).sort();
  const entries = [];
  for (const file of files) {
    const data = await readFile(path.join(stage, file));
    const text = data.toString('utf8');
    const marker = FORBIDDEN_OUTPUT.find((m) => text.includes(m));
    if (marker) throw new Error(`${name}: ${file} mentions '${marker}' (dev-only code reached a Lambda bundle)`);
    entries.push({ name: file, data });
  }
  // The package.json marks the .mjs files as ESM for Node in the Lambda runtime as well (belt and braces).
  entries.push({ name: 'package.json', data: Buffer.from('{"type":"module"}\n') });
  const zip = createZip(entries);
  await writeFile(path.join(OUT_DIR, `${name}.zip`), zip);
  await rm(stage, { recursive: true, force: true });
  return { sha256: createHash('sha256').update(zip).digest('base64'), bytes: zip.length, files: entries.length };
};

const main = async () => {
  await mkdir(OUT_DIR, { recursive: true });
  const manifest = {};
  for (const [name, entry] of Object.entries(BUNDLES)) {
    manifest[name] = await bundle(name, entry);
    console.log(`bundle:lambdas: ${name}.zip ${Math.round(manifest[name].bytes / 1024)} KiB (${manifest[name].files} files)`);
  }
  await writeFile(path.join(OUT_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`bundle:lambdas: wrote ${Object.keys(manifest).length} artifacts to ${path.relative(ROOT, OUT_DIR)}`);
};

main().catch((err) => {
  console.error('bundle:lambdas failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
