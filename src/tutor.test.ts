// What the tutor is told and what it can look up: the card on screen, and read-only lookups over the deck and progress.

import { describe, expect, it } from 'vitest';
import { getCard } from './deck';
import { emptyProgress, recordAnswer } from './store';
import { findCards, howKnown, TUTOR_TOOLS, tutorInstructions, tutorLookUp } from './tutor';

const now = Date.UTC(2026, 11, 5, 10);

function learner() {
  const progress = emptyProgress(now - 20 * 86_400_000);
  recordAnswer(progress, 'pumunta', 'good', now - 10 * 86_400_000);
  recordAnswer(progress, 'pumunta', 'again', now - 86_400_000);
  recordAnswer(progress, 'papunta-na-ako', 'good', now - 2 * 86_400_000);
  return progress;
}

describe('the tutor', () => {
  it('is told the card, how it was asked and what was answered', () => {
    const text = tutorInstructions({ card: getCard('pumunta')!, way: 'recall', right: false, answer: 'papunta' }, learner(), now);
    expect(text).toContain('pumunta = to go (somewhere)');
    expect(text).toContain('shown the English and asked how to say it in Tagalog and got it wrong, answering "papunta"');
    expect(text).toContain(getCard('pumunta')!.hook);
    expect(text).toMatch(/short/i);
  });

  it("says how the learner knows a card each way, and when they haven't met it", () => {
    const progress = learner();
    expect(howKnown(progress, getCard('pumunta')!, now)).toMatch(/^read: just met .*forgotten 1 times, last answered 1 days ago; listen: not started; recall: not started$/);
    expect(howKnown(progress, getCard('kumusta')!, now)).toBe('not met yet');
  });

  it('finds a word the learner mixes up, by its Tagalog, inside phrases too', () => {
    expect(findCards('Pumunta')[0].id).toBe('pumunta');
    expect(findCards('punta').map((c) => c.id)).toEqual(expect.arrayContaining(['papunta-na-ako', 'saan-ka-pupunta']));
    expect(findCards('papunta').map((c) => c.id)).toContain('papunta-na-ako');
    expect(findCards('to go (somewhere)')[0].id).toBe('pumunta');
    expect(findCards('   ')).toEqual([]);
  });

  it('looks things up without changing anything', () => {
    const progress = learner();
    const before = JSON.stringify(progress);
    const found = JSON.parse(tutorLookUp(progress, now, 'find_cards', { query: 'papunta' })) as { tagalog: string; learner: string }[];
    expect(found.find((c) => c.tagalog === 'Papunta na ako.')?.learner).toMatch(/^read: just met|^read: days/);
    expect(tutorLookUp(progress, now, 'find_cards', { query: 'zzzz' })).toBe('No card in the app has "zzzz".');
    expect(tutorLookUp(progress, now, 'words_i_know', {})).toMatch(/^2 words and phrases met\. .*pumunta = to go/);
    const overview = tutorLookUp(progress, now, 'my_progress', {});
    expect(overview).toContain('Met 2 of');
    expect(overview).toContain('pumunta (to go (somewhere)), forgotten 1 times when read');
    expect(tutorLookUp(progress, now, 'delete_everything', {})).toBe('There is no "delete_everything" lookup.');
    expect(JSON.stringify(progress)).toBe(before);
  });

  it('only offers lookups, each described for the model', () => {
    expect(TUTOR_TOOLS.map((t) => t.name)).toEqual(['find_cards', 'words_i_know', 'my_progress']);
    for (const tool of TUTOR_TOOLS) expect(tutorLookUp(learner(), now, tool.name, { query: 'x' })).not.toMatch(/^There is no/);
  });
});
