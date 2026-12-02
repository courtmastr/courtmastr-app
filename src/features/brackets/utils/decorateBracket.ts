// Organizer bracket labels (spec 06 6c), applied to the DOM brackets-viewer renders: every box shows how many games
// it is, and an empty slot in a later round names where its player comes from ("Winner of M 1.2") instead of a blank.
// A finished match also shows its game scores under the two rows (QA-20: "2-0" alone hid "21-11, 21-14").
// brackets-viewer has no option for any of these, so this runs right after each render.
import type { BracketGameScores } from './gameScores';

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

/**
 * Adds a labelled game-scores line inside each finished match box (any stage: elimination or round robin), keyed by the
 * box's brackets-viewer match id (data-match-id). Idempotent: a box keeps one line, replaced on each call.
 */
export const decorateGameScores = (root: ParentNode, scoresByMatchId: ReadonlyMap<number, BracketGameScores>): void => {
  for (const match of Array.from(root.querySelectorAll('.match[data-match-id]'))) {
    const box = match.querySelector(':scope > .opponents') ?? match;
    box.querySelector(':scope > .cm-game-scores')?.remove();
    const scores = scoresByMatchId.get(Number(match.getAttribute('data-match-id')));
    if (!scores) continue;
    const line = document.createElement('div');
    line.className = 'cm-game-scores';
    line.setAttribute('data-testid', 'bracket-game-scores');
    line.setAttribute('aria-label', scores.label);
    const label = document.createElement('span');
    label.className = 'cm-game-scores__label';
    label.textContent = 'Game scores';
    label.setAttribute('aria-hidden', 'true');
    const value = document.createElement('span');
    value.className = 'cm-game-scores__value';
    value.textContent = scores.line;
    value.setAttribute('aria-hidden', 'true');
    line.append(label, value);
    box.appendChild(line);
  }
};
