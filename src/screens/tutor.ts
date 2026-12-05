// The "?" on an answered card's answer: hold it and ask the tutor about the card out loud, let go, and the tutor answers
// out loud, its words in a speech bubble that pops out of the "?" over the card. Hold again to follow up. The conversation belongs to the card
// on screen: the screen makes one tutor per question and drops it when the question goes (dispose), so nothing of it
// is kept. Only with an OpenAI key, the microphone on and the sound on (quiet mode turns it off with either).

import { audioContext, clipsSupported, holdAudio } from '../audio-engine';
import {
  AiError,
  askTutor,
  browserCallDeps,
  callSupported,
  errorText,
  getApiKey,
  liveTutorChosen,
  speakTutor,
  startCall,
  transcribe,
  TUTOR_EFFORT,
  TUTOR_MODEL,
  type Call,
  type CallDeps,
  type TutorMessage,
} from '../openai';
import type { Progress } from '../progress-schema';
import { askMicrophone, microphoneAllowed } from '../microphone';
import { record, recordingSupported, RecordError, toWav, type Recording } from '../recorder';
import { listeningSound, playAudio, stop } from '../speech';
import { addPiece, type SpokenTurn } from '../talk';
import { TUTOR_TOOLS, tutorInstructions, tutorLookUp, tutorVoiceInstructions, type TutorCard } from '../tutor';
import { h, icon } from '../ui';
import { PROBLEMS } from './speak';

/**
 * A press shorter than this was a tap, not a question: it opens or tucks away the conversation (or says how to ask),
 * and never stops the tutor's voice or gives up an answer on its way. The microphone starts opening as the "?" goes
 * down all the same, inside the learner's touch, as iOS needs (recorder.ts).
 */
export const TAP_MS = 400;
/** How long a tucked-away bubble takes to shrink into the "?", at most (its animation, or none, can end it sooner). */
const TUCK_MS = 300;
/** A live call with nothing said in it for this long is hung up, as it's billed while open; the next question calls again. */
export const CALL_IDLE_MS = 60_000;
/** How long a question to the live tutor waits for it to start answering before saying none came. */
const LIVE_ANSWER_MS = 30_000;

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
  /**
   * Whether the tutor talks live (GPT-Live, with the thinking model and lookups behind it) rather than writing out the
   * question, answering it and reading the answer aloud. Settings can turn it off.
   */
  liveTutor(): boolean;
  startCall: typeof startCall;
  callDeps: CallDeps;
  /** Keep the shared audio running through a call, for the listening sound (see "Sounds beside a call"). */
  holdAudio(hold: boolean): void;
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
  liveTutor: () => liveTutorChosen() && callSupported(),
  startCall,
  callDeps: browserCallDeps,
  holdAudio,
};

/** Whether a card can offer the tutor: a key to ask with, and the mic and sound both on. */
export function tutorAvailable(progress: Progress, deps: Pick<TutorDeps, 'key' | 'recordingSupported'> = browserTutorDeps): boolean {
  return !!deps.key() && progress.settings.mic && progress.settings.sound && deps.recordingSupported();
}

/** The live tutor's call, going or connecting (one at a time, across cards), so it can be hung up from outside. */
let activeHangUp: (() => void) | null = null;

/**
 * Hang up the live tutor's call, if one is going or connecting. Leaving the screen by any route comes here through
 * `app.navigate`, and so does putting the app away (main.ts), as Chat's call is.
 */
export function hangUpTutor(): void {
  activeHangUp?.();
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
  let gone = false;
  let asking: AbortController | null = null;
  /** The learner tucked the bubble away; a tap on the "?" brings it out again, and so does a new question. */
  let closed = false;
  /** The "?" is down: a tap until TAP_MS, then a question (`waiting` cancels the wait). */
  let down = false;
  let waiting: (() => void) | null = null;
  /** Past TAP_MS: the press is a question, and the microphone listening (`heard`) says so. */
  let committed = false;
  let heard = false;
  /** Pressed while the tutor thinks: only a tap, to bring out or tuck away the bubble. */
  let tapOnly = false;
  /** What the open bubble lies over, set aside (place()). */
  const under: Element[] = [];
  /** Talking live (GPT-Live) rather than one question at a time; fixed for the card. */
  const live = deps.liveTutor();
  /** The live call, once connected, or connecting (`calling`); `connected` once it's listening. */
  let call: Call | null = null;
  let calling: AbortController | null = null;
  let connected = false;
  /** Counts calls started and ended, so one hung up says nothing more. */
  let calls = 0;
  /** This call's transcript, and how many of `turns` came before it (an earlier call on this card). */
  let spoken: SpokenTurn[] = [];
  let base = 0;
  /** The press that started the call, so a tap that only opened it can hang up again. */
  let openedByPress = false;
  let idle: (() => void) | null = null;
  let unanswered: (() => void) | null = null;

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
  // A tap on the bubble tucks it back into the "?", as the "?" does when tapped; not one that selects its words.
  const bubble = h('div', {
    class: 'tutor-bubble',
    hidden: true,
    onclick: () => {
      if (!getSelection()?.isCollapsed) return;
      tuck();
    },
  }, log);
  /** Done shrinking: hidden now. */
  function tucked(): void {
    if (!bubble.classList.contains('tucking')) return;
    bubble.classList.remove('tucking');
    bubble.hidden = true;
    draw();
  }
  const ended = (e: Event) => {
    if (e.target !== bubble) return;
    bubble.classList.remove('opening');
    tucked();
  };
  bubble.addEventListener('animationend', ended);
  bubble.addEventListener('animationcancel', ended);

  /** Put the conversation away into the "?", its voice stopped; a tap on the "?" brings it out again. */
  function tuck(): void {
    if (closed || bubble.hidden) return;
    closed = true;
    stop();
    // A live voice stops with its call: the next question calls again, told what was said.
    hangUp();
    if (live && status.kind === 'thinking') status = { kind: 'idle' };
    draw();
  }

  /** Call the live tutor (inside the touch, so iOS lets its voice play), told the card and what was said before. */
  function openCall(): void {
    if (call || calling) return;
    const key = deps.key();
    if (!key) return show({ kind: 'note', text: 'The tutor needs an OpenAI key. Add one in Settings.' });
    // Another card's call, still going, ends first: one voice at a time.
    hangUpTutor();
    const controller = (calling = new AbortController());
    activeHangUp = hungUp;
    // This call, while it's the tutor's: not hung up, and no other started since.
    const token = ++calls;
    const mine = () => token === calls;
    connected = false;
    spoken = [];
    base = turns.length;
    deps.holdAudio(true);
    const card = on();
    void deps
      .startCall(
        key,
        {
          instructions: tutorVoiceInstructions(card, turns.slice()),
          signal: controller.signal,
          backend: { model: TUTOR_MODEL, effort: TUTOR_EFFORT, instructions: tutorInstructions(card, progress, now()), tools: TUTOR_TOOLS },
        },
        {
          onStarted: () => {
            if (!mine()) return;
            connected = true;
            if (committed && down) listening();
          },
          onTranscript: (who, text, start, end) => {
            if (!mine() || gone) return;
            addPiece(spoken, who, text, start, end);
            turns.splice(base, turns.length - base, ...spoken.map((t): Turn => ({ who: t.who === 'you' ? 'you' : 'tutor', text: t.text })));
            if (who === 'ai' && status.kind === 'thinking') {
              unanswered?.();
              unanswered = null;
              status = { kind: 'idle' };
            }
            stillTalking();
            draw();
          },
          onUsage: () => {},
          onToolCall: (name, args) => tutorLookUp(progress, now(), name, args),
          onEnded: (e) => {
            if (!mine()) return;
            calls++;
            callOver();
            if (e && !gone) show({ kind: 'note', text: errorText(e) });
            else cutOff();
          },
        },
        deps.callDeps,
      )
      .then(
        (c) => {
          if (!mine()) return c.hangUp();
          calling = null;
          call = c;
          // Heard only while the "?" is held.
          c.setMuted(!(committed && down));
          stillTalking();
        },
        (e: unknown) => {
          if (!mine()) return;
          calls++;
          calling = null;
          callOver();
          if (!gone) show({ kind: 'note', text: errorText(e) });
        },
      );
  }

  /** Something was said: the call stays open a while longer. */
  function stillTalking(): void {
    idle?.();
    idle = deps.after(CALL_IDLE_MS, hangUp);
  }

  /** The call is over, or given up: let go of what it held. */
  function callOver(): void {
    idle?.();
    idle = null;
    unanswered?.();
    unanswered = null;
    connected = false;
    call = null;
    if (activeHangUp === hungUp) activeHangUp = null;
    deps.holdAudio(false);
  }

  /** Hung up from outside (the app put away, the screen left): a question held or on its way is given up, and says so. */
  function hungUp(): void {
    hangUp();
    cutOff();
  }

  /** The call ended under a question: it's let go, and the bubble says to ask again rather than wait. */
  function cutOff(): void {
    if (gone) return;
    waiting?.();
    waiting = null;
    down = false;
    committed = false;
    if (status.kind === 'starting' || status.kind === 'listening' || status.kind === 'thinking') {
      show({ kind: 'note', text: 'The call ended. Hold the ? and ask again.' });
    }
  }

  /** End the live call, or stop it connecting. */
  function hangUp(): void {
    if (!call && !calling) return;
    calls++;
    calling?.abort();
    calling = null;
    const c = call;
    callOver();
    c?.hangUp();
  }

  /** Lay the bubble over the panel the "?" is in, under the "?" (or over it, without room below), its tail on the "?". */
  function place(): void {
    const panel = button.closest<HTMLElement>('.panel');
    uncover();
    if (bubble.hidden || !panel) return;
    if (bubble.parentElement !== panel) panel.prepend(bubble);
    const p = panel.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    const below = window.innerHeight - b.bottom;
    // Over the "?" when there's more room above than below, and too little below for a few lines.
    const up = below < 320 && b.top > below;
    bubble.classList.toggle('above', up);
    bubble.style.top = up ? '' : `${b.bottom - p.top + 12}px`;
    // Clear of the line over the answer just above the "?", its tail pointing across it.
    bubble.style.bottom = up ? `${p.bottom - b.top + 26}px` : '';
    bubble.style.maxHeight = `${Math.max(160, (up ? b.top : below) - 28)}px`;
    bubble.style.setProperty('--tail', `${p.right - (b.left + b.width / 2)}px`);
    // What it lies over is set aside while it's out, rather than left peeking past its edges (the rest of a card, half
    // a line of text); what the learner still needs (the ratings, a button) stays.
    // Its laid-out box, not as drawn: it may be mid-way through popping out (scaled).
    const top = p.top + panel.clientTop + bubble.offsetTop;
    const r = { top, bottom: top + bubble.offsetHeight };
    for (const x of covered(panel)) {
      // Needed: something to press or fill in, beyond play buttons and choices already answered (disabled).
      const needed = [...x.el.querySelectorAll('button:not(:disabled), a, input:not(:disabled), textarea, select')].some((e) => !e.closest('.audio-group'));
      // Only what little would be left showing of: one it just overlaps the edge of stays, as a card under a card
      // would, and so does a tall one mostly clear of it. (Hidden from screen readers too meanwhile, which the
      // bubble's own words, a live region, make up for.)
      const over = Math.min(r.bottom, x.bottom) - Math.max(r.top, x.top);
      const left = x.bottom - x.top - over;
      if (over > 0 && (left < 40 || (over >= (x.bottom - x.top) * 0.4 && left < 80)) && !needed) {
        x.el.classList.add('tutor-under');
        under.push(x.el);
      }
    }
  }

  /** Bring back what the bubble lay over. */
  function uncover(): void {
    for (const el of under) el.classList.remove('tutor-under');
    under.length = 0;
  }

  /** The blocks of the panel the bubble can lie over: its parts, down into the one the "?" is in. */
  function covered(within: Element): { el: Element; top: number; bottom: number }[] {
    return [...within.children].flatMap((el) => {
      if (el === bubble || el === button) return [];
      if (el.contains(button)) return covered(el);
      const { top, bottom } = el.getBoundingClientRect();
      return bottom > top ? [{ el, top, bottom }] : [];
    });
  }

  function draw(): void {
    const busy = status.kind === 'starting' || status.kind === 'listening';
    // Lit only once the microphone gives sound, so getting it ready never looks like listening.
    button.classList.toggle('listening', status.kind === 'listening');
    button.setAttribute('aria-pressed', String(busy));
    const line =
      status.kind === 'starting'
        ? h('p', { class: 'tutor-status' }, 'Getting the mic ready…')
        : status.kind === 'listening'
          ? h('p', { class: 'tutor-status' }, 'Listening. Let go to ask.')
          : status.kind === 'thinking'
            ? h('p', { class: 'tutor-status thinking' }, h('span', { class: 'dots', 'aria-label': 'Thinking' }, h('i'), h('i'), h('i')))
            : status.kind === 'note'
              ? h('p', { class: 'tutor-note' }, status.text)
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
      uncover();
      // Hidden once it has shrunk (animationend), or now where nothing animates (reduced motion, a test).
      const name = getComputedStyle(bubble).animationName;
      if (name && name !== 'none') {
        // And in any case by then, should the animation never end (taken off the page midway).
        deps.after(TUCK_MS, tucked);
        return;
      }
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

  /**
   * The "?" goes down: a tap or a question, which only TAP_MS says. The microphone starts opening now, inside the touch,
   * but nothing the learner hears changes until it's a question.
   */
  function press(): void {
    // Down still from a release that never came (the key let go elsewhere): this is a new press.
    if (down && !waiting && !recording && !tapOnly && !(live && committed)) down = false;
    if (gone || down || recording) return;
    down = true;
    onPress?.();
    if (status.kind === 'thinking') {
      tapOnly = true;
      return;
    }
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
    committed = false;
    heard = false;
    if (live) {
      openedByPress = !call && !calling;
      openCall();
      waiting = deps.after(TAP_MS, commit);
      return;
    }
    // The live call plays its voice itself; one question at a time plays its answer through the shared audio.
    deps.wakeAudio();
    const mine = deps.record({
      held: true,
      onListening: () => {
        if (recording !== mine) return;
        heard = true;
        if (committed) listening();
      },
    });
    recording = mine;
    void mine.audio.then(
      (take) => {
        // A take let go (a tap, a cancel) is already done with.
        if (recording !== mine) return;
        recording = null;
        if (gone) return;
        if (!take.speech) return show({ kind: 'note', text: "I didn't hear a question. Hold the ? while you ask, then let go." });
        void ask(take.samples);
      },
      (e) => {
        if (recording !== mine) return;
        recording = null;
        show({ kind: 'note', text: e instanceof RecordError ? PROBLEMS[e.problem] : 'Something went wrong with the microphone. Try again.' });
      },
    );
    waiting = deps.after(TAP_MS, commit);
  }

  /** Held past a tap: it's a question. */
  function commit(): void {
    waiting = null;
    if (gone || !down || (!recording && !live)) return;
    committed = true;
    closed = false;
    if (live) {
      // The voice stops for the question (GPT-Live hears it start), and so does the card's word.
      stop();
      if (!call && !calling) openCall();
      call?.setMuted(false);
      stillTalking();
      if (connected) listening();
      else show({ kind: 'starting' });
      return;
    }
    // The tutor's last answer (or the card's word) stops for the new question, and an answer still on its way is given up.
    asking?.abort();
    stop();
    if (heard) listening();
    else show({ kind: 'starting' });
  }

  function listening(): void {
    deps.listeningSound();
    show({ kind: 'listening' });
  }

  /** Throw the take away: a tap, or a press given up. */
  function drop(): void {
    waiting?.();
    waiting = null;
    const mine = recording;
    recording = null;
    mine?.cancel();
  }

  /** A tap on the "?": brings out the conversation, or tucks it away, or with none yet says how to ask. */
  function tap(): void {
    if (!turns.length && status.kind !== 'thinking') return show({ kind: 'note', text: 'Hold the ? while you ask your question, then let go.' });
    if (closed || bubble.hidden) {
      closed = false;
      return draw();
    }
    tuck();
  }

  /** The "?" comes up: a tap (see tap()), or a question held, sent. */
  function release(): void {
    if (!down) return;
    down = false;
    if (tapOnly) {
      tapOnly = false;
      return tap();
    }
    if (waiting) {
      drop();
      // A tap that only called the tutor (to say how to ask, or bring out the bubble) hangs up again.
      if (live && openedByPress) hangUp();
      return tap();
    }
    if (live) {
      committed = false;
      call?.setMuted(true);
      if (!connected) {
        hangUp();
        return show({ kind: 'note', text: "Hold the ? until it says it's listening, then ask." });
      }
      show({ kind: 'thinking' });
      unanswered?.();
      unanswered = deps.after(LIVE_ANSWER_MS, () => {
        unanswered = null;
        if (status.kind === 'thinking') show({ kind: 'note', text: 'No answer came. Hold the ? and ask again.' });
      });
      return;
    }
    const mine = recording;
    if (!mine) return;
    deps.wakeAudio();
    // Let go before the microphone gave any sound (it's slow to open), nothing was heard: stopping now would count it
    // as a dead microphone (recorder.ts), so it's thrown away.
    if (!heard) {
      drop();
      return show({ kind: 'note', text: "Hold the ? until it says it's listening, then ask." });
    }
    show({ kind: 'thinking' });
    mine.stop();
  }

  /** The press was taken away (a system gesture, a call): nothing asked, nothing opened or tucked. */
  function cancel(): void {
    if (!down) return;
    down = false;
    tapOnly = false;
    const wasQuestion = committed && (!!recording || live);
    drop();
    if (live) {
      committed = false;
      call?.setMuted(true);
      // GPT-Live heard the question start and would answer half of it: the call ends with it, as does one only just
      // opened by this press.
      if (wasQuestion || (openedByPress && !turns.length)) hangUp();
    }
    if (wasQuestion) show({ kind: 'idle' });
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
      // Not once the card has gone from the screen (the learner moved on, or left), a new question started, or the
      // learner tucked the conversation away meanwhile.
      if (audio && live() && button.isConnected && !recording && !closed) void deps.playAudio(audio).catch(() => {});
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
  button.addEventListener('pointercancel', cancel);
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
      drop();
      hangUp();
      uncover();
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
  const corner = view.querySelector('.answer .meaning') ?? view.querySelector('.meaning') ?? view.querySelector('.prompt');
  const spot = feedback ?? audio ?? answer ?? view.querySelector('.tl-row .audio-group') ?? corner;
  if (!spot) return;
  spot.classList.add('has-tutor');
  if (spot === corner) spot.classList.add('tutor-corner');
  spot.append(tutor.button);
  // In the new panel straight away, so an open bubble doesn't blink out as the view is redrawn.
  const panel = view.classList.contains('panel') ? view : view.querySelector('.panel');
  if (panel && !tutor.bubble.hidden) panel.prepend(tutor.bubble);
  // Laid over the panel where the "?" can be measured: now if the view is on screen (a redraw), so nothing under it
  // shows for a frame, else once it is.
  if (view.isConnected) tutor.place();
  else requestAnimationFrame(() => tutor.place());
}
