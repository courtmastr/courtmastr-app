import { describe, expect, it } from 'vitest';
import { bestOfLabel, decorateBracket } from '@/features/brackets/utils/decorateBracket';

const match = (label: string, slots: string[]): string =>
  `<div class="match"><div class="opponents"><span>${label}</span>${slots.map((s) => (s === '' ? '<div class="participant"><div class="name"></div></div>' : s === 'BYE' ? '<div class="participant"><div class="name bye">BYE</div></div>' : `<div class="participant" data-participant-id="1"><div class="name">${s}</div></div>`)).join('')}</div></div>`;

const html = `<div class="elimination"><section class="bracket"><div class="rounds">
  <article class="round">${match('M 1.1', ['Ana', 'BYE'])}${match('M 1.2', ['Ben', 'Cal'])}</article>
  <article class="round">${match('Final', ['Ana', ''])}</article>
</div></section></div>`;

describe('organizer bracket labels (spec 06 6c)', () => {
  it('names an empty later-round slot by its feeder and adds the games to every box', () => {
    const root = document.createElement('div');
    root.innerHTML = html;
    decorateBracket(root, 3);
    const names = Array.from(root.querySelectorAll('.name')).map((n) => n.textContent);
    expect(names).toEqual(['Ana', 'BYE', 'Ben', 'Cal', 'Ana', 'Winner of M 1.2']);
    expect(Array.from(root.querySelectorAll('.opponents > span')).map((s) => s.textContent)).toEqual(['M 1.1 · Best of 3', 'M 1.2 · Best of 3', 'Final · Best of 3']);
    decorateBracket(root, 3);
    expect(root.querySelectorAll('.cm-best-of')).toHaveLength(3);
  });

  it('labels one game plainly', () => {
    expect(bestOfLabel(1)).toBe('1 game');
    expect(bestOfLabel(undefined)).toBe('1 game');
    expect(bestOfLabel(5)).toBe('Best of 5');
  });
});
