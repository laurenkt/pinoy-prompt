// The tutor on a card: a short spoken conversation about the card just answered, held to talk on its "?" button
// (screens/tutor.ts). It knows the card, how it was asked and answered, and can look up the deck and the learner's
// progress through read-only tools, adding what it knows of Tagalog itself. It never changes anything: no tool writes,
// and nothing it says is kept once the card goes.

import { ALL_CARDS, cardKey, isVocab, keyed, studyWays, unitOf, type Card, type Way } from './deck';
import { DAY_MS } from './srs';
import { STRENGTHS, strengthOf } from './memory';
import type { TutorTool } from './openai';
import type { Progress } from './progress-schema';
import { talkPlan } from './talk';

/** How the card on screen was asked, and how it went: what the tutor is told before the learner's first question. */
export interface TutorCard {
  card: Card;
  /** How it was asked: read (meaning from the Tagalog), listen, recall (the Tagalog from the English) or speak. */
  way: Way;
  /** Whether the learner got it: true, false, or null when it was turned over to check and not rated yet. */
  right: boolean | null;
  /** What the learner answered, if it wasn't the card's own answer: a wrong choice, or what they typed. */
  answer?: string;
}

const WAY_ASKED: Record<Way, string> = {
  read: 'shown the Tagalog and asked what it means',
  listen: 'heard the Tagalog and asked what it means',
  recall: 'shown the English and asked how to say it in Tagalog',
  speak: 'asked to say the Tagalog out loud',
};

/** How a way of asking a card reads in a sentence. */
const WAY_NAME: Record<Way, string> = { read: 'read', listen: 'heard', recall: 'recalled', speak: 'said' };

/** A card in a line: its Tagalog, meaning and how it's said. */
function line(card: Card): string {
  return `${card.tl} = ${card.en}${card.hint ? ` (said ${card.hint})` : ''}`;
}

const days = (ms: number) => Math.max(0, Math.round(ms / DAY_MS));

/** How the learner knows a card, each way it's studied, in words: what the tutor sees of their progress on it. */
export function howKnown(progress: Progress, card: Card, now: number): string {
  const parts = studyWays(card).map((way) => {
    const state = progress.cards[cardKey(card.id, way)];
    if (!state) return `${way}: not started`;
    const strength = STRENGTHS.find((s) => s.id === strengthOf(state))!;
    const since = state.reviewed !== undefined ? `, last answered ${days(now - state.reviewed)} days ago` : '';
    return `${way}: ${strength.label.toLowerCase()} (${strength.desc})${state.lapses ? `, forgotten ${state.lapses} times` : ''}${since}`;
  });
  return progress.cards[card.id] ? parts.join('; ') : 'not met yet';
}

/** What the tutor is told: who it is, how to talk, and the card on screen. */
export function tutorInstructions(on: TutorCard, progress: Progress, now: number): string {
  const { card, way, right, answer } = on;
  const outcome = right === null ? 'and turned it over to check the answer, not rated yet' : right ? 'and got it right' : `and got it wrong${answer ? `, answering "${answer}"` : ''}`;
  const about = isVocab(card)
    ? `The card: ${line(card)}.${card.note ? ` Tip on the card: ${card.note}` : ''} Memory hook on the card: ${card.hook}`
    : `The card is a guide (${card.kind}): ${card.en}, with the example ${card.tl}. It explains: ${card.note ?? card.hook}`;
  return `You are a Filipino Tagalog tutor from Manila, chatting with a beginner who is learning on their phone. They ask you something out loud about the card they just answered, and your reply is read aloud to them.

Answer the question they actually asked:
- Work out what they want before answering. A mnemonic, a rule, an example, a comparison and "why" are different asks: give exactly that one.
- If they push back ("no, I mean…", "that's the same word"), your last answer missed. Don't restate it in other words: answer the new ask.
- Never repeat an explanation, mnemonic or example you've already given in this conversation. Each reply adds something new.
- "Another example" means a different word or sentence, not the same root or the phrase on the card. Prefer words they already know (look them up), and say so when you use one they haven't met.

Be right:
- Only give Tagalog you're sure is real, everyday Manila Tagalog. Never make up a form to fit a pattern; if a word doesn't follow it, pick one that does. If you're not sure, say so briefly rather than guess.
- When they ask about a rule or a pattern, give the real one, plainly: what each part does and two or three common words that follow it. Grammar terms are fine if they ask for them; otherwise use plain words ("the -um- form" is fine).
- A good mnemonic is concrete and sticky: a sound-alike, an image or a contrast they can picture, tied to the letters that differ. Not a restatement of the meaning.
- Before saying a word follows a pattern, check how that word is really built. Don't stretch a pattern to fit a word they know; if none of theirs fits, use a common one and say it's new.

How to talk:
- Warm and conversational, like a tutor sitting beside them. Usually two to four short sentences: enough to answer fully, no more.
- It's read aloud and shown as plain text: no markdown, asterisks, bullet points, headings, arrows or emoji.
- Speak English, with the Tagalog words in Tagalog. Teach Tagalog as people in Manila really speak it, Taglish included.
- Don't quiz them or ask them to repeat after you unless they ask for practice. Don't end by asking whether that helped.

What you know:
- ${about}
- They were ${WAY_ASKED[way]} ${outcome}.
- How they know it: ${howKnown(progress, card, now)}.
- The tools show the app's cards and what they have learned: look up a word they mix it up with, find examples among words they know, or check their progress when they ask. Add what you know of Tagalog yourself where the app's cards don't cover it. Don't mention the tools.
- You can't change anything in the app: not cards, notes or when a card comes back. If they ask, say so in a few words.`;
}

/**
 * What the tutor's live voice (GPT-Live) is told. It does the talking; every question goes to the model behind it
 * (told tutorInstructions, with the lookups), and it says what that worked out. `before` is the conversation so far
 * on this card, from an earlier call (the bubble tucked away and brought out again).
 */
export function tutorVoiceInstructions(on: TutorCard, before: { who: 'you' | 'tutor'; text: string }[] = []): string {
  const { card, way, right, answer } = on;
  const outcome = right === null ? 'and turned it over to check the answer' : right ? 'and got it right' : `and got it wrong${answer ? `, answering "${answer}"` : ''}`;
  const about = isVocab(card) ? line(card) : `a guide: ${card.en}, with the example ${card.tl}`;
  const earlier = before.length
    ? `\n\nThe conversation so far on this card:\n${before.map((t) => `${t.who === 'you' ? 'Learner' : 'You'}: ${t.text}`).join('\n')}`
    : '';
  return `You are the voice of a warm Filipino Tagalog tutor from Manila, helping a beginner with one flashcard on their phone. They hold a button while they ask you something, and let go when they've finished.

- The card: ${about}. They were ${WAY_ASKED[way]} ${outcome}.
- Hand every question to your backend: it knows Tagalog well, can see the learner's cards and progress, and works out the answer. Then say what it worked out, naturally and in your own voice, keeping its Tagalog and its facts exactly. Never answer a question about Tagalog from memory, and never make up Tagalog.
- While it works, say nothing, or at most a few words like "Hmm, let me think."
- Short and conversational, like a tutor sitting beside them: two to four sentences. Speak English, with the Tagalog words said as someone from Manila says them.
- Don't greet them or speak first. Don't quiz them, and don't end by asking whether that helped.${earlier}`;
}

/** Lowercase, without accents or punctuation, so "Papunta" finds "papunta na ako." */
const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}' -]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** A card as a lookup gives it: what it is, what the app teaches about it, and how the learner knows it. */
function described(progress: Progress, card: Card, now: number): Record<string, string> {
  return {
    tagalog: card.tl,
    meaning: card.en,
    kind: card.kind,
    ...(card.hint && { said: card.hint }),
    ...(card.note && { tip: card.note }),
    hook: card.hook,
    ...(unitOf(card.id) && { topic: unitOf(card.id)!.title }),
    learner: howKnown(progress, card, now),
  };
}

/** Most matches a search gives back. */
const FIND_LIMIT = 8;
/** Most words listed of what the learner knows. */
const KNOWN_LIMIT = 200;

/** Cards whose Tagalog or meaning has the query in it: whole words first, then parts of words. */
export function findCards(query: string): Card[] {
  const q = fold(query);
  if (!q) return [];
  const whole = new RegExp(`(^| )${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`);
  const score = (c: Card) => {
    const tl = fold(c.tl);
    const en = fold(c.en);
    if (tl === q || en === q) return 0;
    if (whole.test(tl) || whole.test(en)) return 1;
    if (tl.includes(q) || en.includes(q) || (c.accept ?? []).some((a) => fold(a).includes(q))) return 2;
    return 3;
  };
  return ALL_CARDS.map((c) => [c, score(c)] as const)
    .filter(([, s]) => s < 3)
    .sort((a, b) => a[1] - b[1])
    .slice(0, FIND_LIMIT)
    .map(([c]) => c);
}

/** What the tutor can look up. Every one reads; none changes anything. */
export const TUTOR_TOOLS: TutorTool[] = [
  {
    name: 'find_cards',
    description:
      "Search the app's cards (words, phrases and guides) by Tagalog or English, e.g. a word the learner mixes up with this one. Gives what each card teaches and how well the learner knows it.",
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'A Tagalog or English word or phrase, or part of one.' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'words_i_know',
    description: 'Every word and phrase the learner has met, firmest first, to build an example from words they know.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'my_progress',
    description: 'How the learner is doing overall: how many cards they have met and how firmly, what they met lately, and which they forget most.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/** Answer one of the tutor's lookups from the learner's progress, as text. Reads only. */
export function tutorLookUp(progress: Progress, now: number, name: string, args: unknown): string {
  switch (name) {
    case 'find_cards': {
      const query = typeof (args as { query?: unknown })?.query === 'string' ? (args as { query: string }).query : '';
      const found = findCards(query);
      return found.length ? JSON.stringify(found.map((c) => described(progress, c, now))) : `No card in the app has "${query}".`;
    }
    case 'words_i_know': {
      const known = talkPlan(progress, null).known;
      if (!known.length) return 'They have not met any words yet.';
      const listed = known.slice(0, KNOWN_LIMIT).map((k) => `${k.card.tl} = ${k.card.en} (${STRENGTHS.find((s) => s.id === k.strength)!.label.toLowerCase()})`);
      return `${known.length} words and phrases met. ${listed.join('; ')}`;
    }
    case 'my_progress': {
      // Every way each card is studied (read, listen, recall), each with its own schedule.
      const ways = Object.entries(progress.cards).flatMap(([key, state]) => {
        const k = keyed(key);
        return k ? [{ ...k, state }] : [];
      });
      const met = ways.filter((w) => w.way === 'read');
      const counts = STRENGTHS.map((s) => `${ways.filter((w) => strengthOf(w.state) === s.id).length} ${s.label.toLowerCase()}`);
      const lately = met.filter((w) => now - w.state.introduced < 7 * DAY_MS).map((w) => w.card.tl);
      const forgotten = ways
        .filter((w) => w.state.lapses > 0)
        .sort((a, b) => b.state.lapses - a.state.lapses)
        .slice(0, 10)
        .map((w) => `${w.card.tl} (${w.card.en}), forgotten ${w.state.lapses} times when ${WAY_NAME[w.way]}`);
      return [
        `Met ${met.length} of ${ALL_CARDS.length} cards in the app. By how firmly each way of asking them (read, heard, recalled) is held: ${counts.join(', ')}.`,
        `Met in the last week: ${lately.join(', ') || 'none'}.`,
        `Forgotten most: ${forgotten.join('; ') || 'none yet'}.`,
      ].join('\n');
    }
    default:
      return `There is no "${name}" lookup.`;
  }
}
