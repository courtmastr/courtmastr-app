// @vitest-environment node
// The route-registry generator (scripts/api/routes.mjs, run by npm run api:gen).
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OPERATIONS } from '@courtmastr/api-schema';
// @ts-expect-error: plain ESM build script without type declarations
import { collectHandlers, tagFolder } from '../../../scripts/api/routes.mjs';
import { IMPLEMENTED_OPERATIONS, MISSING_HANDLER_COUNT, OPERATION_COUNT, READ_MODEL_OPERATIONS, routes } from '../src/routes.gen';
import { READ_MODEL_ROUTES } from '@courtmastr/api-schema';

interface Collected {
  handlers: { id: string; importPath: string }[];
  missing: string[];
}
const collect = collectHandlers as (dir: string, ops: { operationId: string; tag: string | null }[], options?: { requireAll?: boolean; readModels?: string[] }) => Promise<Collected>;

const OPS = [
  { operationId: 'getMe', tag: 'Me' },
  { operationId: 'listTournamentMembers', tag: 'Tournament staff' },
];

let dir: string | undefined;
const handlersDir = async (files: Record<string, string>): Promise<string> => {
  dir = await mkdtemp(path.join(tmpdir(), 'routes-gen-'));
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), content);
  }
  return dir;
};

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('routes.gen.ts generator', () => {
  it('maps tags to folders', () => {
    expect((tagFolder as (t: string) => string)('Tournament staff')).toBe('tournament-staff');
  });

  it('collects handlers and reports missing ones as a count', async () => {
    const root = await handlersDir({ 'me/getMe.ts': "export default defineHandler('getMe', h);" });
    const result = await collect(root, OPS);
    expect(result.handlers).toEqual([{ id: 'getMe', importPath: './handlers/me/getMe' }]);
    expect(result.missing).toEqual(['listTournamentMembers']);
  });

  it('fails for a handler whose operationId is not in the spec', async () => {
    const root = await handlersDir({ 'me/getMee.ts': "export default defineHandler('getMee', h);" });
    await expect(collect(root, OPS)).rejects.toThrow(/no operation with operationId 'getMee'/);
  });

  it('fails for a handler in the wrong tag folder or without its defineHandler declaration', async () => {
    await expect(collect(await handlersDir({ 'tournaments/getMe.ts': "defineHandler('getMe', h)" }), OPS)).rejects.toThrow(/belongs in handlers\/me/);
    await rm(dir as string, { recursive: true, force: true });
    await expect(collect(await handlersDir({ 'me/getMe.ts': "defineHandler('other', h)" }), OPS)).rejects.toThrow(/must export default defineHandler/);
  });

  it('fails on missing handlers only with requireAll (the --require-handlers flag)', async () => {
    const root = await handlersDir({ 'me/getMe.ts': "defineHandler('getMe', h)" });
    await expect(collect(root, OPS, { requireAll: true })).rejects.toThrow(/1 operations have no handler/);
  });

  it('counts S3 read models as covered and refuses a Lambda handler for one', async () => {
    const ops = [...OPS, { operationId: 'getPublicTournament', tag: 'Public' }];
    const root = await handlersDir({ 'me/getMe.ts': "defineHandler('getMe', h)", 'tournament-staff/listTournamentMembers.ts': "defineHandler('listTournamentMembers', h)" });
    const result = await collect(root, ops, { requireAll: true, readModels: ['getPublicTournament'] });
    expect(result.missing).toEqual([]);
    await rm(dir as string, { recursive: true, force: true });
    const withHandler = await handlersDir({ 'public/getPublicTournament.ts': "defineHandler('getPublicTournament', h)" });
    await expect(collect(withHandler, ops, { readModels: ['getPublicTournament'] })).rejects.toThrow(/is an S3 read model/);
  });

  it('the committed registry matches the spec', () => {
    expect(OPERATION_COUNT).toBe(Object.keys(OPERATIONS).length);
    expect([...READ_MODEL_OPERATIONS].sort()).toEqual(Object.keys(READ_MODEL_ROUTES).sort());
    expect(MISSING_HANDLER_COUNT).toBe(OPERATION_COUNT - IMPLEMENTED_OPERATIONS.length - READ_MODEL_OPERATIONS.length);
    expect(Object.keys(routes).sort()).toEqual([...IMPLEMENTED_OPERATIONS].sort());
  });
});
