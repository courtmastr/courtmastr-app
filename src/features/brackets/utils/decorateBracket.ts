// Organizer bracket labels (spec 06 6c), applied to the DOM brackets-viewer renders: every box shows how many games
// it is, and an empty slot in a later round names where its player comes from ("Winner of M 1.2") instead of a blank.
// brackets-viewer has no option for either, so this runs right after each render.

/** "Best of 3", or "1 game". */
export const bestOfLabel = (gamesPerMatch: number | undefined): string =>
  gamesPerMatch && gamesPerMatch > 1 ? `Best of ${gamesPerMatch}` : '1 game';

const labelOf = (match: Element): string => match.querySelector('.opponents > span')?.textContent?.trim() ?? '';

/**
 * Decorates every elimination bracket under root. A later-round slot is fed by the two matches of the previous round
 * at positions 2k and 2k+1 (top and bottom), the standard knockout tree; rounds that do not halve (a losers bracket)
 * keep their own hints.
 */
export const decorateBracket = (root: ParentNode, gamesPerMatch: number | undefined): void => {
  const games = bestOfLabel(gamesPerMatch);
  for (const bracket of Array.from(root.querySelectorAll('.elimination .bracket'))) {
    const rounds = Array.from(bracket.querySelectorAll(':scope > .rounds > .round')).map((r) => Array.from(r.querySelectorAll(':scope > .match')));
    rounds.forEach((matches, r) => {
      const previous = rounds[r - 1];
      const halves = previous !== undefined && previous.length === matches.length * 2;
      matches.forEach((match, k) => {
        const label = match.querySelector('.opponents > span');
        if (label && !label.querySelector('.cm-best-of')) {
          const tag = document.createElement('span');
          tag.className = 'cm-best-of';
          tag.textContent = ` · ${games}`;
          label.appendChild(tag);
        }
        if (!halves) return;
        Array.from(match.querySelectorAll('.opponents > .participant')).forEach((slot, j) => {
          const name = slot.querySelector('.name');
          if (!name || slot.hasAttribute('data-participant-id') || name.classList.contains('bye') || (name.textContent ?? '').trim() !== '') return;
          const feeder = previous[2 * k + j];
          const feederLabel = feeder ? labelOf(feeder).replace(/ · .*$/, '') : '';
          if (!feederLabel) return;
          name.textContent = `Winner of ${feederLabel}`;
          name.classList.add('cm-feeder');
        });
      });
    });
  }
};
