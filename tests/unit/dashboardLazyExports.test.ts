import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The organizer dashboard chunk carried xlsx-js-style (backup export) on every load. The backup writer is imported
// when the organizer clicks Backup, not with the view.
describe('TournamentDashboardView export libraries', () => {
  it('imports the backup writer on demand', () => {
    const source = readFileSync('src/features/tournaments/views/TournamentDashboardView.vue', 'utf8');
    expect(source).not.toMatch(/^import .* from '\.\.\/utils\/tournamentBackupExport';?$/m);
    expect(source).toContain("await import('../utils/tournamentBackupExport')");
  });
});
