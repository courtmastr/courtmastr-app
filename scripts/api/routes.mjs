// Route registry generation for services/api (ADR-001 4.2): one handler module per operation at
// src/handlers/<tag folder>/<operationId>.ts exporting `default defineHandler('<operationId>', ...)`.
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

/** OpenAPI tag -> handler folder name, e.g. 'Tournament staff' -> 'tournament-staff'. */
export const tagFolder = (tag) => (tag ?? 'untagged').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Scans the handler folders. Fails (throws) on a handler for an unknown operationId, a handler in the wrong tag
 * folder or a module that does not declare its operationId; with `requireAll`, also on operations without a handler.
 * S3 read-model operations (`readModels`, x-courtmastr-cache origin s3-readmodel) are served by CloudFront from
 * projector-written objects (the dev runner serves the same files), so they count as covered and must have no handler.
 * @param {string} handlersDir
 * @param {{operationId: string, tag: string | null}[]} operations
 * @param {{requireAll?: boolean, readModels?: string[]}} [options]
 */
export const collectHandlers = async (handlersDir, operations, options = {}) => {
  const byId = new Map(operations.map((op) => [op.operationId, op]));
  const readModels = new Set(options.readModels ?? []);
  const problems = [];
  const handlers = [];
  let folders = [];
  try {
    folders = (await readdir(handlersDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const folder of folders.sort()) {
    const files = (await readdir(path.join(handlersDir, folder))).filter((f) => f.endsWith('.ts')).sort();
    for (const file of files) {
      const id = file.slice(0, -'.ts'.length);
      const rel = `handlers/${folder}/${file}`;
      const op = byId.get(id);
      if (readModels.has(id)) {
        problems.push(`${rel}: ${id} is an S3 read model (x-courtmastr-cache origin s3-readmodel); the projector serves it, not a Lambda`);
        continue;
      }
      if (!op) {
        problems.push(`${rel}: no operation with operationId '${id}' in api/openapi.yaml`);
        continue;
      }
      const expectedFolder = tagFolder(op.tag);
      if (folder !== expectedFolder) problems.push(`${rel}: ${id} is tagged '${op.tag}', so it belongs in handlers/${expectedFolder}/`);
      const source = await readFile(path.join(handlersDir, folder, file), 'utf8');
      if (!source.includes(`defineHandler('${id}'`)) problems.push(`${rel}: must export default defineHandler('${id}', ...)`);
      handlers.push({ id, importPath: `./handlers/${folder}/${id}` });
    }
  }
  handlers.sort((a, b) => a.id.localeCompare(b.id));
  const implemented = new Set(handlers.map((h) => h.id));
  const missing = operations.map((op) => op.operationId).filter((id) => !implemented.has(id) && !readModels.has(id));
  if (options.requireAll && missing.length > 0) problems.push(`${missing.length} operations have no handler (--require-handlers): ${missing.join(', ')}`);
  if (problems.length > 0) throw new Error(`routes.gen.ts:\n  ${problems.join('\n  ')}`);
  return { handlers, missing };
};

export const renderRoutes = (banner, handlers, operationCount, missingCount, readModels = []) =>
  [
    banner.trimEnd(),
    '// Route registry: operationId -> lazily loaded handler module (services/api/src/handlers/<tag>/<operationId>.ts).',
    "import type { RouteLoaders } from './context';",
    '',
    'export const routes = {',
    ...handlers.map((h) => `  ${h.id}: () => import('${h.importPath}').then((m) => m.default),`),
    '} as const satisfies RouteLoaders;',
    '',
    `export const IMPLEMENTED_OPERATIONS = ${JSON.stringify(handlers.map((h) => h.id))} as const;`,
    '/** Served by CloudFront from projector-written S3 objects (no Lambda); the dev runner serves the same files. */',
    `export const READ_MODEL_OPERATIONS = ${JSON.stringify([...readModels].sort())} as const;`,
    `export const OPERATION_COUNT = ${operationCount};`,
    '/** Operations with neither a handler nor a read model (501 after authn/authz). --require-handlers fails while > 0. */',
    `export const MISSING_HANDLER_COUNT = ${missingCount};`,
    '',
  ].join('\n');
