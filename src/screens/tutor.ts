// The "?" on an answered card: hold it and ask the tutor about the card out loud, let go, and the tutor answers out
// loud, its words in a speech bubble under the card. Hold again to follow up. The conversation belongs to the card
// on screen: the screen makes one tutor per question and drops it when the question goes (dispose), so nothing of it
// is kept. Only with an OpenAI key, the microphone on and the sound on (quiet mode turns it off with either).

import { audioContext, clipsSupported } from '../audio-engine';
import { AiError, askTutor, errorText, getApiKey, transcribe, type TutorMessage } from '../openai';
import type { Progress } from '../progress-schema';
import { askMicrophone, microphoneAllowed } from '../microphone';
import { record, recordingSupported, RecordError, toWav, type Recording } from '../recorder';
import { playAudio, stop } from '../speech';
import { TUTOR_TOOLS, tutorInstructions, tutorLookUp, type TutorCard } from '../tutor';
import { h, icon } from '../ui';
import { PROBLEMS } from './speak';

/** A press shorter than this was a tap, not a question: the bubble says to hold it. */
export const MIN_HOLD_MS = 450;

export interface TutorDeps {
  key(): string | null;
  record: typeof record;
  recordingSupported(): boolean;
  askTutor: typeof askTutor;
  transcribe: typeof transcribe;
  /** Play the tutor's answer, as card audio plays a clip (so stop() and the sound switch reach it). */
  playAudio(bytes: ArrayBuffer): Promise<void>;
  /** Start the shared audio inside the learner's letting go, a tap to iOS, so the answer can play when it comes. */
  wakeAudio(): void;
  /** Whether the microphone would open without the browser asking (microphone.ts). */
  microphoneAllowed(): boolean;
  /** Ask for the microphone now, so the browser's question never comes in the middle of a question held to ask. */
  askMicrophone(): Promise<boolean>;
}

export const browserTutorDeps: TutorDeps = {
  key: getApiKey,
  record,
  recordingSupported: () => recordingSupported() && clipsSupported(),
  askTutor,
  transcribe,
  playAudio,
  wakeAudio: () => {
    if (clipsSupported()) audioContext();
  },
  microphoneAllowed,
  askMicrophone,
};

/** Whether a card can offer the tutor: a key to ask with, and the mic and sound both on. */
export function tutorAvailable(progress: Progress, deps: Pick<TutorDeps, 'key' | 'recordingSupported'> = browserTutorDeps): boolean {
  return !!deps.key() && progress.settings.mic && progress.settings.sound && deps.recordingSupported();
}

export interface Tutor {
  /** The "?" to hold, for the card's top corner. The same element on every redraw of the question. */
  button: HTMLButtonElement;
  /** The speech bubble, to go straight under the card. Empty and hidden until the first question. */
  bubble: HTMLElement;
  /** The question is going: stop listening, give up a question on its way and forget the conversation. */
  dispose(): void;
}

type Status = { kind: 'idle' } | { kind: 'starting' } | { kind: 'listening' } | { kind: 'thinking' } | { kind: 'note'; text: string };

interface Turn {
  who: 'you' | 'tutor';
  text: string;
}

/** A WAV as base64, as Chat Completions takes audio. In pieces, as one call with every byte overflows the stack. */
async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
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
  /** The conversation as the tutor sees it: the learner's questions as audio, its answers as text. */
  const messages: TutorMessage[] = [];
  let status: Status = { kind: 'idle' };
  let recording: Recording | null = null;
  let pressedAt = 0;
  let gone = false;
  let asking: AbortController | null = null;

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
  const bubble = h('div', { class: 'tutor-bubble', role: 'log', 'aria-live': 'polite', hidden: true });
  bubble.addEventListener('animationend', () => bubble.classList.remove('opening'));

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
    const more = turns.length > 0 && status.kind === 'idle' ? h('p', { class: 'tutor-status' }, 'Hold the ? to ask more.') : null;
    bubble.replaceChildren(...turns.map((t) => h('p', { class: t.who === 'you' ? 'tutor-you' : 'tutor-says' }, t.text)), ...[line, more].filter((n) => n !== null));
    const hidden = !turns.length && status.kind === 'idle';
    // It pops out of the "?" as it first shows, not on every change after.
    if (bubble.hidden && !hidden) bubble.classList.add('opening');
    bubble.hidden = hidden;
  }

  function show(next: Status): void {
    if (gone) return;
    status = next;
    draw();
  }

  function press(): void {
    if (gone || recording || status.kind === 'thinking') return;
    onPress?.();
    // The tutor's last answer (or the card's word) stops for the new question.
    stop();
    // The phone's own question about the microphone comes now, over this press, rather than in the middle of the next.
    if (!deps.microphoneAllowed()) {
      show({ kind: 'note', text: 'Allow the microphone, then hold the ? and ask your question.' });
      // As askForMicrophone (speak.ts) asks for a round: false is the card gone meanwhile, a throw is refused.
      deps.askMicrophone().then(
        (asked) => asked && show({ kind: 'note', text: 'Ready. Hold the ? and ask your question.' }),
        () => show({ kind: 'note', text: PROBLEMS.denied }),
      );
      return;
    }
    pressedAt = performance.now();
    show({ kind: 'starting' });
    recording = deps.record({ held: true, onListening: () => recording && show({ kind: 'listening' }) });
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

  function release(): void {
    const mine = recording;
    if (!mine) return;
    deps.wakeAudio();
    // Let go before the microphone gave any sound (it's slow to open), nothing was heard: stopping now would count it
    // as a dead microphone (recorder.ts), so it's thrown away, as a tap is.
    if (status.kind === 'starting') {
      recording = null;
      mine.cancel();
      return show({ kind: 'note', text: 'Hold the ? until it says it\'s listening, then ask.' });
    }
    if (performance.now() - pressedAt < MIN_HOLD_MS) {
      recording = null;
      mine.cancel();
      return show({ kind: 'note', text: 'Hold the ? while you ask your question, then let go.' });
    }
    show({ kind: 'thinking' });
    mine.stop();
  }

  async function ask(samples: Float32Array): Promise<void> {
    const key = deps.key();
    if (!key) return show({ kind: 'note', text: 'The tutor needs an OpenAI key. Add one in Settings.' });
    show({ kind: 'thinking' });
    const wav = toWav(samples);
    const data = await base64(wav);
    // The card went while the recording was being made ready: nothing is sent.
    if (gone) return;
    const question: TutorMessage = { role: 'user', content: [{ type: 'input_audio', input_audio: { data, format: 'wav' } }] };
    const controller = (asking = new AbortController());
    // What was asked, as words, for the bubble: written out alongside the answer, and fine to go without.
    const yours: Turn = { who: 'you', text: '…' };
    turns.push(yours);
    draw();
    void deps.transcribe(key, wav, 'question').then(
      (text) => {
        yours.text = text || '(a question)';
        if (!gone) draw();
      },
      () => {
        yours.text = '(a question)';
        if (!gone) draw();
      },
    );
    try {
      const answer = await deps.askTutor(key, {
        instructions: tutorInstructions(on(), progress, now()),
        messages: [...messages, question],
        tools: TUTOR_TOOLS,
        lookUp: (name, args) => tutorLookUp(progress, now(), name, args),
        signal: controller.signal,
      });
      if (gone || controller.signal.aborted) return;
      messages.push(question, ...answer.messages);
      turns.push({ who: 'tutor', text: answer.said });
      show({ kind: 'idle' });
      // Not once the card has gone from the screen (the learner moved on, or left).
      if (answer.audio && button.isConnected) void deps.playAudio(answer.audio).catch(() => {});
    } catch (e) {
      if (gone || controller.signal.aborted) return;
      turns.splice(turns.indexOf(yours), 1);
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
    dispose() {
      if (gone) return;
      gone = true;
      recording?.cancel();
      recording = null;
      asking?.abort();
      turns.length = 0;
      messages.length = 0;
    },
  };
}

/**
 * Put a question's tutor on its view: the "?" at the end of the card's heading (on the card's front, for a drill card
 * that turns over), shown once the question is `answered`, and its bubble straight under the card. Its room on the card
 * is kept while the question is asked too, so nothing on the card moves when it shows.
 */
export function placeTutor(view: HTMLElement, tutor: Tutor, answered: boolean): void {
  const card = view.querySelector('.prompt');
  const heading = card?.querySelector('.eyebrow');
  if (!card || !heading) return;
  card.classList.add('has-tutor');
  tutor.button.classList.toggle('waiting', !answered);
  heading.append(tutor.button);
  if (answered) card.after(tutor.bubble);
}
