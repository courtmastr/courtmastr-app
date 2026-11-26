// @vitest-environment node
// generateLevels writes levels, assignments and the config in BatchWriteItem chunks before its finalize transaction
// (category, audit, idempotency). Like the bracket bulk flush (f783937), a foreseeable finalize failure must abort
// before anything is batch-written, and the batch must never overwrite a level that got a bracket concurrently.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/data/keys';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, expectStatus, generate, playable, workspace, type BracketView, type Workspace } from './support/workspace';

let h: Harness;
let owner: TestUser;
let tournamentId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('levels-owner');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId)).id;
});

afterAll(async () => {
  await h.close();
});

interface LevelView {
  readonly id: string;
  readonly name: string;
  readonly stageId: string | null;
}

/** An 8-player pool category with every pool match played and Gold/Silver levels generated. */
const leveled = async (): Promise<{ ws: Workspace; levelsPath: string; levels: LevelView[] }> => {
  const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
  await generate(h, owner, ws, { poolGroupCount: 2 });
  const bracketPath = `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/bracket`;
  for (let guard = 0; guard < 20; guard += 1) {
    const open = playable(expectStatus(await h.call<BracketView>('GET', bracketPath, { token: owner.token }), 200).body);
    if (open.length === 0) break;
    for (const m of open) expectStatus(await completeWith(h, owner, tournamentId, m), 200);
  }
  const levelsPath = `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/levels`;
  expectStatus(await h.call('POST', levelsPath, { token: owner.token, body: { mode: 'global_bands', levelCount: 2, levelNames: ['Gold', 'Silver'] }, headers: cmd() }), 200);
  const levels = expectStatus(await h.call<LevelView[]>('GET', levelsPath, { token: owner.token }), 200).body;
  return { ws, levelsPath, levels };
};

const regenerate = (levelsPath: string) =>
  h.call<Record<string, unknown>>('POST', levelsPath, { token: owner.token, body: { mode: 'global_bands', levelCount: 2, levelNames: ['A', 'B'] }, headers: cmd() });

describe('generateLevels commit', () => {
  it('writes nothing when the finalize would fail (category changed after the read)', async () => {
    const { ws, levelsPath } = await leveled();
    const repo = h.runtime.deps.repos.levels;
    const original = repo.assignments.bind(repo);
    let bumped = false;
    repo.assignments = async (t, c) => {
      if (!bumped) {
        bumped = true;
        await h.runtime.deps.table.update({ Key: { ...keys.category(tournamentId, ws.categoryId) }, UpdateExpression: 'ADD ver :one', ExpressionAttributeValues: { ':one': 1 } });
      }
      return original(t, c);
    };
    let res;
    try {
      res = await regenerate(levelsPath);
    } finally {
      repo.assignments = original;
    }
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CATEGORY_CHANGED');
    const levels = expectStatus(await h.call<LevelView[]>('GET', levelsPath, { token: owner.token }), 200).body;
    expect(levels.map((l) => l.name)).toEqual(['Gold', 'Silver']);
    // Not left locked: the next attempt goes through.
    expectStatus(await regenerate(levelsPath), 200);
  });

  it('never overwrites a level whose bracket is generated while the levels are written', async () => {
    const { levelsPath, levels } = await leveled();
    const gold = levels[0].id;
    const table = h.runtime.deps.table;
    const original = table.batchWrite.bind(table);
    let during: { status: number; code?: string } | undefined;
    table.batchWrite = async (requests) => {
      if (!during) {
        const res = await h.call<Record<string, unknown>>('POST', `${levelsPath}/${gold}/bracket`, { token: owner.token, body: {}, headers: cmd() });
        during = { status: res.status, code: res.body.code as string | undefined };
      }
      return original(requests);
    };
    try {
      expectStatus(await regenerate(levelsPath), 200);
    } finally {
      table.batchWrite = original;
    }
    expect(during).toEqual({ status: 409, code: 'LEVELS_BUSY' });
    const after = expectStatus(await h.call<LevelView[]>('GET', levelsPath, { token: owner.token }), 200).body;
    expect(after.map((l) => l.name)).toEqual(['A', 'B']);
    expect(after.every((l) => l.stageId === null)).toBe(true);
    expect((await h.call('GET', `${levelsPath}/${gold}/bracket`, { token: owner.token })).status).toBe(404);
  });
});
