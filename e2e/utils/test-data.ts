import * as fs from 'fs';
import { join } from 'path';

const testDataFile = join(process.cwd(), 'e2e', '.test-data.json');

export interface TestData {
  tournamentId: string;
  /** The stack that seeded the data: always the local API stack. */
  backend?: 'api';
  orgId?: string;
  createdAt: string;
}

/**
 * Reads what the setup project (auth.setup.ts) seeded. Every project depends on setup, so the file exists before
 * any spec runs; a missing file is a configuration error, not something to wait for (TO-08).
 */
export async function getTestData(): Promise<TestData> {
  if (!fs.existsSync(testDataFile)) {
    throw new Error(`Test data file ${testDataFile} not found. Run the setup project (auth.setup.ts) first to seed the test tournament.`);
  }
  return JSON.parse(fs.readFileSync(testDataFile, 'utf-8')) as TestData;
}

export async function getTournamentId(): Promise<string> {
  const data = await getTestData();
  return data.tournamentId;
}
