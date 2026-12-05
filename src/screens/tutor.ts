// The "?" on an answered card's answer: hold it and ask the tutor about the card out loud, let go, and the tutor answers
// out loud, its words in a speech bubble that pops out of the "?" over the card. Hold again to follow up. The conversation belongs to the card
// on screen: the screen makes one tutor per question and drops it when the question goes (dispose), so nothing of it
// is kept. Only with an OpenAI key, the microphone on and the sound on (quiet mode turns it off with either).

import { audioContext, clipsSupported } from '../audio-engine';
import { AiError, askTutor, errorText, getApiKey, speakTutor, transcribe, type TutorMessage } from '../openai';
import type { Progress } from '../progress-schema';
import { askMicrophone, microphoneAllowed } from '../microphone';
import { record, recordingSupported, RecordError, toWav, type Recording } from '../recorder';
import { listeningSound, playAudio, stop } from '../speech';
import { TUTOR_TOOLS, tutorInstructions, tutorLookUp, type TutorCard } from '../tutor';
import { h, icon } from '../ui';
import { PROBLEMS } from './speak';

/** A press shorter than this was a tap, not a question: the bubble says to hold it. */
export const MIN_HOLD_MS = 450;
/**
 * How long the "?" is held before the microphone opens: let go sooner, it was a tap, which opens or tucks away the
 * conversation without opening the microphone or stopping the tutor's voice.
 */
export const TAP_MS = 250;

export interface TutorDeps {
  key(): string | null;
  record: typeof record;
  recordingSupported(): boolean;
  askTutor: typeof askTutor;
  speakTutor: typeof speakTutor;
  transcribe: typeof transcribe;
  /** A short sound as the microphone starts listening, so the learner knows to speak without looking. */
  listeningSound(): void;
  /** Play the tutor's answer, its pieces one after the other, as card audio plays a clip (so stop() and the sound switch reach it). */
  playAudio(pieces: ArrayBuffer[]): Promise<void>;
  /** Start the shared audio inside the learner's letting go, a tap to iOS, so the answer can play when it comes. */
  wakeAudio(): void;
  /** Whether the microphone would open without the browser asking (microphone.ts). */
  microphoneAllowed(): boolean;
  /** Ask for the microphone now, so the browser's question never comes in the middle of a question held to ask. */
  askMicrophone(): Promise<boolean>;
  /** Run `fn` after `ms`, unless the function it gives back is called first. */
  after(ms: number, fn: () => void): () => void;
}

export const browserTutorDeps: TutorDeps = {
  key: getApiKey,
  record,
  recordingSupported: () => recordingSupported() && clipsSupported(),
  askTutor,
  speakTutor,
  transcribe,
  listeningSound,
  playAudio,
  wakeAudio: () => {
    if (clipsSupported()) audioContext();
  },
  microphoneAllowed,
  askMicrophone,
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

/** Whether a card can offer the tutor: a key to ask with, and the mic and sound both on. */
export function tutorAvailable(progress: Progress, deps: Pick<TutorDeps, 'key' | 'recordingSupported'> = browserTutorDeps): boolean {
  return !!deps.key() && progress.settings.mic && progress.settings.sound && deps.recordingSupported();
}

export interface Tutor {
  /** The "?" to hold, beside the answer. The same element on every redraw of the question. */
  button: HTMLButtonElement;
  /** The speech bubble, laid over the panel from the "?" (placeTutor). Empty and hidden until the first question. */
  bubble: HTMLElement;
  /** Lay the bubble over the panel again from where the "?" is now, once the view is on screen. */
  place(): void;
  /** The question is going: stop listening, give up a question on its way and forget the conversation. */
  dispose(): void;
}

type Status = { kind: 'idle' } | { kind: 'starting' } | { kind: 'listening' } | { kind: 'thinking' } | { kind: 'note'; text: string };

interface Turn {
  who: 'you' | 'tutor';
  text: string;
}

/**
 * A tutor for the card on screen. `on` says how the card was asked and answered, read as each question is asked (a
 * card rated Again after the tutor first showed is asked about as missed). `onPress` runs as the "?" is pressed, so a
 * screen can stop moving on by itself.
 */
export function tutorFor(
  progress: Progress,
  now: () => number,
  on: () => TutorCard,
  { onPress, deps = browserTutorDeps }: { onPress?: () => void; deps?: TutorDeps } = {},
): Tutor {
  const turns: Turn[] = [];
  /** The conversation as the tutor sees it: the learner's questions as written out, its answers, its lookups. */
  const messages: TutorMessage[] = [];
  let status: Status = { kind: 'idle' };
  let recording: Recording | null = null;
  let pressedAt = 0;
  let gone = false;
  let asking: AbortController | null = null;
  /** The learner tucked the bubble away; a tap on the "?" brings it out again, and so does a new question. */
  let closed = false;
  /** The "?" is down: a tap until TAP_MS, then a question (`waiting` cancels the wait). */
  let down = false;
  let waiting: (() => void) | null = null;

  const button: HTMLButtonElement = h(
    'button',
    {
      type: 'button',
      class: 'icon-btn tutor-btn',
      'aria-label': 'Ask the tutor: hold and speak',
      title: 'Hold to ask about this card',
      // It opens the microphone, so it makes no tap sound of its own (tickOnPress).
      'data-no-tap': '',
    },
    icon('ask'),
  );
  const log = h('div', { class: 'tutor-log', role: 'log', 'aria-live': 'polite' });
  // A tap on the bubble tucks it back into the "?", as the "?" does when tapped.
  const bubble = h('div', { class: 'tutor-bubble', hidden: true, onclick: () => tuck() }, log);
  bubble.addEventListener('animationend', () => {
    bubble.classList.remove('opening');
    if (bubble.classList.contains('tucking')) {
      bubble.classList.remove('tucking');
      draw();
    }
  });

  /** Put the conversation away into the "?", its voice stopped; a tap on the "?" brings it out again. */
  function tuck(): void {
    if (closed || bubble.hidden) return;
    closed = true;
    stop();
    draw();
  }

  /** Lay the bubble over the panel the "?" is in, under the "?" (or over it, without room below), its tail on the "?". */
  function place(): void {
    const panel = button.closest<HTMLElement>('.panel');
    if (bubble.hidden || !panel) return;
    if (bubble.parentElement !== panel) panel.prepend(bubble);
    const p = panel.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    const below = window.innerHeight - b.bottom;
    // Over the "?" when there's more room above than below, and too little below for a few lines.
    const up = below < 320 && b.top > below;
    bubble.classList.toggle('above', up);
    bubble.style.top = up ? '' : `${b.bottom - p.top + 12}px`;
    bubble.style.bottom = up ? `${p.bottom - b.top + 12}px` : '';
    bubble.style.maxHeight = `${Math.max(160, (up ? b.top : below) - 28)}px`;
    bubble.style.setProperty('--tail', `${p.right - (b.left + b.width / 2)}px`);
  }

  function draw(): void {
    const busy = status.kind === 'starting' || status.kind === 'listening';
    button.classList.toggle('listening', busy);
    button.setAttribute('aria-pressed', String(busy));
    const line =
      status.kind === 'starting'
        ? h('p', { class: 'tutor-status' }, 'Getting the mic ready…')
        : status.kind === 'listening'
          ? h('p', { class: 'tutor-status live' }, 'Listening. Let go to ask.')
          : status.kind === 'thinking'
            ? h('p', { class: 'tutor-status thinking' }, h('span', { class: 'dots', 'aria-label': 'Thinking' }, h('i'), h('i'), h('i')))
            : status.kind === 'note'
              ? h('p', { class: 'tutor-status note' }, status.text)
              : null;
    const more =
      turns.length > 0 && status.kind === 'idle' ? h('p', { class: 'tutor-status' }, 'Hold the ? to ask more. Tap to tuck away.') : null;
    log.replaceChildren(...turns.map((t) => h('p', { class: t.who === 'you' ? 'tutor-you' : 'tutor-says' }, t.text)), ...[line, more].filter((n) => n !== null));
    const hidden = closed || (!turns.length && status.kind === 'idle');
    // A conversation tucked away shows as a dot on the "?".
    button.classList.toggle('tucked', closed && turns.length > 0);
    // It pops out of the "?" as it opens, and shrinks back into it as it's tucked away, not on every change between.
    if (bubble.hidden && !hidden) bubble.classList.add('opening');
    if (!bubble.hidden && hidden && closed && !bubble.classList.contains('tucking')) {
      bubble.classList.remove('opening');
      bubble.classList.add('tucking');
      // Hidden once it has shrunk (animationend), or now where nothing animates (reduced motion, a test).
      const name = getComputedStyle(bubble).animationName;
      if (name && name !== 'none') return;
      bubble.classList.remove('tucking');
    }
    if (bubble.classList.contains('tucking')) {
      if (hidden) return;
      bubble.classList.remove('tucking');
    }
    bubble.hidden = hidden;
    place();
    // The newest question in sight, with the answer under it, scrolling only the bubble.
    const latest = [...log.querySelectorAll<HTMLElement>('.tutor-you')].pop();
    log.scrollTop = latest ? latest.offsetTop - log.offsetTop : 0;
  }

  function show(next: Status): void {
    if (gone) return;
    status = next;
    // Something to say (a problem, how to ask) comes out of the "?" even with the conversation tucked away.
    if (next.kind === 'note') closed = false;
    draw();
  }

  /** The "?" goes down: a tap or a question, which only TAP_MS says. */
  function press(): void {
    if (gone || down || recording || status.kind === 'thinking') return;
    down = true;
    pressedAt = performance.now();
    // The phone's own question about the microphone comes now, over this press, rather than in the middle of the next.
    if (!deps.microphoneAllowed()) {
      onPress?.();
      show({ kind: 'note', text: 'Allow the microphone, then hold the ? and ask your question.' });
      // As askForMicrophone (speak.ts) asks for a round: false is the card gone meanwhile, a throw is refused.
      deps.askMicrophone().then(
        (asked) => asked && show({ kind: 'note', text: 'Ready. Hold the ? and ask your question.' }),
        () => show({ kind: 'note', text: PROBLEMS.denied }),
      );
      return;
    }
    waiting = deps.after(TAP_MS, listen);
  }

  /** Held past a tap: open the microphone for a question. */
  function listen(): void {
    waiting = null;
    if (gone || !down || recording) return;
    onPress?.();
    closed = false;
    // The tutor's last answer (or the card's word) stops for the new question, and an answer still on its way is given up.
    asking?.abort();
    stop();
    deps.wakeAudio();
    show({ kind: 'starting' });
    recording = deps.record({
      held: true,
      onListening: () => {
        if (!recording) return;
        deps.listeningSound();
        show({ kind: 'listening' });
      },
    });
    const mine = recording;
    void mine.audio.then(
      (take) => {
        if (recording === mine) recording = null;
        if (gone || status.kind === 'idle' || status.kind === 'note') return;
        if (!take.speech) return show({ kind: 'note', text: "I didn't hear a question. Hold the ? while you ask, then let go." });
        void ask(take.samples);
      },
      (e) => {
        if (recording === mine) recording = null;
        show({ kind: 'note', text: e instanceof RecordError ? PROBLEMS[e.problem] : 'Something went wrong with the microphone. Try again.' });
      },
    );
  }

  /** The "?" comes up: a tap opens or tucks away the conversation (or says how to ask); a hold sends the question. */
  function release(): void {
    if (!down) return;
    down = false;
    if (waiting) {
      waiting();
      waiting = null;
      if (!turns.length) return show({ kind: 'note', text: 'Hold the ? while you ask your question, then let go.' });
      if (closed || bubble.hidden) {
        closed = false;
        return show({ kind: 'idle' });
      }
      return tuck();
    }
    const mine = recording;
    if (!mine) return;
    deps.wakeAudio();
    // Let go before the microphone gave any sound (it's slow to open), nothing was heard: stopping now would count it
    // as a dead microphone (recorder.ts), so it's thrown away, as a tap is.
    if (status.kind === 'starting') {
      recording = null;
      mine.cancel();
      if (turns.length && performance.now() - pressedAt < MIN_HOLD_MS) return show({ kind: 'idle' });
      return show({ kind: 'note', text: 'Hold the ? until it says it\'s listening, then ask.' });
    }
    if (performance.now() - pressedAt < MIN_HOLD_MS) {
      recording = null;
      mine.cancel();
      if (turns.length) return show({ kind: 'idle' });
      return show({ kind: 'note', text: 'Hold the ? while you ask your question, then let go.' });
    }
    show({ kind: 'thinking' });
    mine.stop();
  }

  async function ask(samples: Float32Array): Promise<void> {
    const key = deps.key();
    if (!key) return show({ kind: 'note', text: 'The tutor needs an OpenAI key. Add one in Settings.' });
    const controller = (asking = new AbortController());
    const live = () => !gone && !controller.signal.aborted;
    show({ kind: 'thinking' });
    const yours: Turn = { who: 'you', text: '…' };
    try {
      // Written out first: the tutor reads the question, as a reasoning model can't hear it.
      const text = await deps.transcribe(key, toWav(samples), 'question', undefined, controller.signal);
      if (!live()) return;
      if (!text) return show({ kind: 'note', text: "I didn't catch that. Hold the ? and ask again." });
      yours.text = text;
      turns.push(yours);
      draw();
      const question: TutorMessage = { role: 'user', content: text };
      const answer = await deps.askTutor(key, {
        instructions: tutorInstructions(on(), progress, now()),
        messages: [...messages, question],
        tools: TUTOR_TOOLS,
        lookUp: (name, args) => tutorLookUp(progress, now(), name, args),
        signal: controller.signal,
      });
      if (!live()) return;
      messages.push(question, ...answer.messages);
      // The words show as soon as they come; the voice follows.
      turns.push({ who: 'tutor', text: answer.said });
      show({ kind: 'idle' });
      const audio = await deps.speakTutor(key, answer.said, controller.signal).catch(() => null);
      // Not once the card has gone from the screen (the learner moved on, or left), or a new question started.
      if (audio && live() && button.isConnected && !recording) void deps.playAudio(audio).catch(() => {});
    } catch (e) {
      if (!live()) return;
      const at = turns.indexOf(yours);
      if (at >= 0) turns.splice(at, 1);
      show({ kind: 'note', text: e instanceof AiError ? errorText(e) : 'Something went wrong. Try again.' });
    } finally {
      if (asking === controller) asking = null;
    }
  }

  button.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    // Holding is the gesture: no text selection, no scroll, and no long-press menu on a phone.
    e.preventDefault();
    try {
      button.setPointerCapture(e.pointerId);
    } catch {
      // Capture only keeps the release coming here when the finger slides off; the release still ends the question.
    }
    press();
  });
  button.addEventListener('pointerup', release);
  button.addEventListener('pointercancel', release);
  button.addEventListener('contextmenu', (e) => e.preventDefault());
  // Space or Enter held down does the same, for a keyboard.
  button.addEventListener('keydown', (e) => {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
      e.preventDefault();
      press();
    }
  });
  button.addEventListener('keyup', (e) => {
    if (e.key === ' ' || e.key === 'Enter') release();
  });

  return {
    button,
    bubble,
    place,
    dispose() {
      if (gone) return;
      gone = true;
      waiting?.();
      waiting = null;
      recording?.cancel();
      recording = null;
      asking?.abort();
      turns.length = 0;
      messages.length = 0;
    },
  };
}

/**
 * Put a question's tutor on its view once it's answered: the "?" beside the answer (in the feedback, beside the word's
 * play buttons, or by the meaning), and its bubble laid over the panel from there.
 */
export function placeTutor(view: HTMLElement, tutor: Tutor, answered: boolean): void {
  if (!answered) return;
  const feedback = view.querySelector('.feedback');
  const audio = view.querySelector('.answer .tl-row .audio-group, .panel.missed .tl-row .audio-group');
  // The meaning, when that's the answer shown (a word turned over to its meaning).
  const answer = [...view.querySelectorAll('.answer')].find((a) => a.firstElementChild?.classList.contains('meaning'));
  // Otherwise (a pattern or know-how card) by the Tagalog's play buttons, the meaning, or the question shown with its answer.
  const corner = view.querySelector('.meaning') ?? view.querySelector('.prompt');
  const spot = feedback ?? audio ?? answer ?? view.querySelector('.tl-row .audio-group') ?? corner;
  if (!spot) return;
  spot.classList.add('has-tutor');
  if (spot === corner) spot.classList.add('tutor-corner');
  spot.append(tutor.button);
  // In the new panel straight away, so an open bubble doesn't blink out as the view is redrawn.
  const panel = view.classList.contains('panel') ? view : view.querySelector('.panel');
  if (panel && !tutor.bubble.hidden) panel.prepend(tutor.bubble);
  // Laid over the panel once the view is on screen, where the "?" can be measured.
  requestAnimationFrame(() => tutor.place());
}
