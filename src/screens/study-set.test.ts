// @vitest-environment happy-dom
// Study on a big backlog: a set at a time, the next only when the learner chooses it.

import { describe, expect, it } from 'vitest';
import { VOCAB } from '../deck';
import { SET_SIZE } from '../session';
import { DAY_MS } from '../srs';
import { button, fakeApp } from '../test/screen';
import { homeScreen } from './home';
import { sessionScreen } from './session';

/** A learner back after days away: `n` settled words, every one due. */
function backlog(n: number) {
  const app = fakeApp(VOCAB.slice(0, n).map((c) => c.id));
  app.progress.settings.dailyNew = 0;
  for (const state of Object.values(app.progress.cards)) Object.assign(state, { interval: 10, reps: 2, due: app.now() - DAY_MS });
  return app;
}

/** Answer whatever is asked: the first choice, or Good, then on past any feedback. */
function step(root: HTMLElement): void {
  const choice = root.querySelector<HTMLButtonElement>('.choice');
  if (choice) choice.click();
  else answer(root);
  root.querySelector<HTMLButtonElement>('.continue')?.click();
}

const left = (root: HTMLElement) => Number(root.querySelector('.session-count')!.textContent!.split(' ')[0]);

/** Answer the card on screen right. */
function answer(root: HTMLElement): void {
  button(root, 'Show').click();
  button(root, 'Good').click();
}

describe('Study on a big backlog', () => {
  it('counts only the set, keeps it for the day, and offers the next once it is done', () => {
    const app = backlog(SET_SIZE + 21);
    const root = sessionScreen(app, null);
    expect(left(root)).toBe(SET_SIZE);
    // Saved, so leaving and coming back carries on with the same cards.
    const set = app.progress.today.set!;
    expect(set).toHaveLength(SET_SIZE);
    // The chart is the set's.
    expect(root.querySelector('.burn-scale.top')!.textContent).toBe(String(SET_SIZE));
    for (let i = 0; i < SET_SIZE; i++) answer(root);
    expect(left(root)).toBe(0);
    expect(root.textContent).toContain("That's the set done");
    expect(root.textContent).toContain('21 more cards are due');
    expect(app.progress.today.set).toEqual(set);

    button(root, 'Study 21 more').click();
    expect(app.progress.today.set).toHaveLength(21);
    expect(app.progress.today.set!.some((key) => set.includes(key))).toBe(false);
    root.querySelector<HTMLButtonElement>('button.session-count')!.click();
    expect(root.querySelector('#set-breakdown')!.textContent).toContain('21 of 21 left in this set');
    // The last set: what comes after it counts too, as it always has, so a right answer never adds to the count.
    let before = left(root);
    for (let i = 0; i < 21; i++) {
      answer(root);
      expect(left(root)).toBe(before - 1);
      before = left(root);
    }
    // Done, with nothing else due: the set is finished, and Study goes on to the ways those words start, without
    // making a set of each card it starts.
    expect(app.progress.today.set).toEqual([]);
    for (let i = 0; i < 10; i++) {
      expect(root.textContent).not.toContain("That's the set done");
      expect(root.querySelector('button.session-count')).toBeNull();
      step(root);
    }
  });

  it('opens the count out into the full breakdown', () => {
    const root = sessionScreen(backlog(SET_SIZE + 21), null);
    const count = root.querySelector<HTMLButtonElement>('button.session-count')!;
    expect(count.getAttribute('aria-expanded')).toBe('false');
    count.click();
    const breakdown = root.querySelector('#set-breakdown')!.textContent!;
    expect(breakdown).toContain(`${SET_SIZE} of ${SET_SIZE} left in this set`);
    expect(breakdown).toContain('21 more due after it');
    root.querySelector<HTMLButtonElement>('button.session-count')!.click();
    expect(root.querySelector('#set-breakdown')).toBeNull();
  });

  it('leaves a backlog of SET_SIZE or fewer as it was, with a plain count', () => {
    const app = backlog(SET_SIZE);
    const root = sessionScreen(app, null);
    expect(root.querySelector('button.session-count')).toBeNull();
    expect(app.progress.today.set).toBeUndefined();
  });

  it("has Home count the set, and say when it's done", () => {
    const app = backlog(SET_SIZE + 21);
    const kicker = () => homeScreen(app).querySelector('.study-btn .hub-kicker')?.textContent;
    expect(kicker()).toBe(`${SET_SIZE} cards due`);
    const root = sessionScreen(app, null);
    for (let i = 0; i < SET_SIZE; i++) answer(root);
    expect(kicker()).toBe('Set done');
  });
});
