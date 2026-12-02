// POST .../league-sessions/{s}/fixtures (spec 05 5a-2); the logic lives in league/fixtures.ts.
import { defineHandler } from '../../context';
import { publishLeagueFixtures } from '../../league/fixtures';

export default defineHandler('publishLeagueFixtures', (ctx) => publishLeagueFixtures(ctx));
