import { describe, expect, it } from 'vitest';
import { formatPageTitle, pageTitleFor } from '@/router/pageTitles';

describe('staff page titles (#304)', () => {
  it('joins page, tournament and brand', () => {
    expect(formatPageTitle('Match Control', 'Summit Grand Prix 2026')).toBe('Match Control · Summit Grand Prix 2026 · CourtMastr');
    expect(formatPageTitle('Players', null)).toBe('Players · CourtMastr');
    expect(formatPageTitle('Players', '   ')).toBe('Players · CourtMastr');
  });

  it('titles known staff routes only; public routes title themselves', () => {
    expect(pageTitleFor('match-control', 'Summit Grand Prix 2026')).toBe('Match Control · Summit Grand Prix 2026 · CourtMastr');
    expect(pageTitleFor('not-found')).toBe('Page not found · CourtMastr');
    expect(pageTitleFor('tournament-public-page', 'Summit')).toBeNull();
    expect(pageTitleFor(undefined)).toBeNull();
  });
});
