// @vitest-environment happy-dom
// The tutor's "?" on an answered card: held to ask, let go to send, the answer shown and played; gone with the card.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCard } from '../deck';
import { AiError, type TutorMessage } from '../openai';
import type { RecorderEvents, Take } from '../recorder';
import { button, drillScope, fakeApp, flush, noMic } from '../test/screen';
import { practiceScreen } from './practice';
import { sessionScreen } from './session';
import { browserTutorDeps, hangUpTutor, TAP_MS, tutorAvailable, tutorFor, type TutorDeps } from './tutor';

let clock = 0;
let takes: { events: RecorderEvents; done(take: Take): void }[];
/** What's waiting on a timer (deps.after), run by elapse(). */
let timers: (() => void)[];

/** Let the timers run: a press held past a tap opens the microphone. */
function elapse(): void {
  const due = timers;
  timers = [];
  for (const fn of due) fn();
}

function fakeDeps(over: Partial<TutorDeps> = {}): TutorDeps {
  return {
    key: () => 'sk-test-0000000000000000000000',
    recordingSupported: () => true,
    record: vi.fn((events: RecorderEvents = {}) => {
      let done!: (take: Take) => void;
      const audio = new Promise<Take>((r) => (done = r));
      takes.push({ events, done });
      return { audio, stop: () => done({ samples: new Float32Array(1600).fill(0.1), speech: true }), cancel: () => done({ samples: new Float32Array(0), speech: false }) };
    }),
    transcribe: vi.fn(async () => 'What about papunta?'),
    askTutor: vi.fn(async () => ({ said: 'Papunta means on the way.', messages: [{ role: 'assistant', content: 'Papunta means on the way.' } as TutorMessage] })),
    speakTutor: vi.fn(async () => [new ArrayBuffer(4)]),
    listeningSound: vi.fn(),
    playAudio: vi.fn(async () => {}),
    wakeAudio: vi.fn(),
    microphoneAllowed: () => true,
    askMicrophone: vi.fn(async () => true),
    liveTutor: () => false,
    startCall: vi.fn(),
    callDeps: {} as TutorDeps['callDeps'],
    holdAudio: vi.fn(),
    after: (_ms, fn) => {
      timers.push(fn);
      return () => (timers = timers.filter((t) => t !== fn));
    },
    ...over,
  };
}

/** Hold the "?" for `ms`, then let go. */
async function hold(button: HTMLElement, ms = TAP_MS + 100): Promise<void> {
  const before = takes.length;
  button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }));
  if (takes.length > before) takes.at(-1)!.events.onListening?.();
  if (ms >= TAP_MS) elapse();
  clock += ms;
  button.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1, bubbles: true }));
  for (let i = 0; i < 5; i++) await flush();
}

function tutorOn(deps: TutorDeps, right: boolean | null = false) {
  const app = fakeApp(['pumunta']);
  const tutor = tutorFor(app.progress, app.now, () => ({ card: getCard('pumunta')!, way: 'recall', right, answer: right ? undefined : 'papunta' }), { deps });
  document.body.append(tutor.button, tutor.bubble);
  return tutor;
}

beforeEach(() => {
  clock = 1000;
  takes = [];
  timers = [];
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('the tutor', () => {
  it('is only there with a key, the mic on and the sound on', () => {
    const app = fakeApp();
    expect(tutorAvailable(app.progress, fakeDeps())).toBe(true);
    expect(tutorAvailable(app.progress, fakeDeps({ key: () => null }))).toBe(false);
    expect(tutorAvailable(app.progress, fakeDeps({ recordingSupported: () => false }))).toBe(false);
    app.progress.settings.mic = false;
    expect(tutorAvailable(app.progress, fakeDeps())).toBe(false);
    app.progress.settings.mic = true;
    app.progress.settings.sound = false;
    expect(tutorAvailable(app.progress, fakeDeps())).toBe(false);
  });

  it('listens while held, then answers out loud and in words', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    expect(tutor.bubble.hidden).toBe(true);
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    // The microphone starts opening inside the touch, but nothing shows until it's held past a tap.
    expect(deps.record).toHaveBeenCalledWith(expect.objectContaining({ held: true }));
    expect(tutor.bubble.hidden).toBe(true);
    elapse();
    expect(tutor.bubble.textContent).toContain('Getting the mic ready');
    // Not lit as listening until the microphone gives sound.
    expect(tutor.button.classList.contains('listening')).toBe(false);
    expect(deps.listeningSound).not.toHaveBeenCalled();
    takes[0].events.onListening!();
    // A sound as it starts listening, so the learner needn't look.
    expect(deps.listeningSound).toHaveBeenCalledTimes(1);
    expect(tutor.bubble.textContent).toContain('Listening. Let go to ask.');
    expect(tutor.button.classList.contains('listening')).toBe(true);
    clock += 1500;
    tutor.button.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1 }));
    expect(deps.wakeAudio).toHaveBeenCalled();
    for (let i = 0; i < 5; i++) await flush();
    const asked = vi.mocked(deps.askTutor).mock.calls[0][1];
    expect(asked.instructions).toContain('pumunta = to go (somewhere)');
    expect(asked.instructions).toContain('answering "papunta"');
    // The question goes to the tutor written out.
    expect(deps.transcribe).toHaveBeenCalledWith('sk-test-0000000000000000000000', expect.any(Blob), 'question', undefined, expect.any(AbortSignal));
    expect(asked.messages).toEqual([{ role: 'user', content: 'What about papunta?' }]);
    expect(deps.speakTutor).toHaveBeenCalledWith('sk-test-0000000000000000000000', 'Papunta means on the way.', expect.any(AbortSignal));
    expect(tutor.bubble.querySelector('.tutor-you')?.textContent).toBe('What about papunta?');
    expect(tutor.bubble.querySelector('.tutor-says')?.textContent).toBe('Papunta means on the way.');
    expect(deps.playAudio).toHaveBeenCalledTimes(1);
  });

  it('keeps the conversation going: a follow-up carries what was said before', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    await hold(tutor.button);
    await hold(tutor.button);
    const second = vi.mocked(deps.askTutor).mock.calls[1][1].messages;
    expect(second.map((m) => ('role' in m ? m.role : m.type))).toEqual(['user', 'assistant', 'user']);
    expect(tutor.bubble.querySelectorAll('.tutor-says')).toHaveLength(2);
  });

  it('says to hold it when it was only tapped, and asks nothing', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    await hold(tutor.button, 100);
    expect(deps.askTutor).not.toHaveBeenCalled();
    expect(tutor.bubble.textContent).toContain('Hold the ? while you ask your question');
  });

  it('asks for the microphone on the first press, rather than over a question held to ask', async () => {
    let allowed = false;
    const deps = fakeDeps({ microphoneAllowed: () => allowed });
    const tutor = tutorOn(deps);
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    expect(deps.askMicrophone).toHaveBeenCalled();
    expect(deps.record).not.toHaveBeenCalled();
    tutor.button.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1 }));
    await flush();
    expect(tutor.bubble.textContent).toContain('Ready. Hold the ? and ask');
    allowed = true;
    await hold(tutor.button);
    expect(deps.askTutor).toHaveBeenCalledTimes(1);
  });

  it("throws the take away when let go before the microphone gave sound, rather than calling it a dead microphone", async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    elapse();
    clock += 2000;
    tutor.button.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1 }));
    await flush();
    expect(deps.askTutor).not.toHaveBeenCalled();
    expect(tutor.bubble.textContent).toContain("until it says it's listening");
  });

  it('sends nothing when the card goes while the question is being made ready', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    elapse();
    takes[0].events.onListening!();
    clock += 1500;
    tutor.button.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1 }));
    tutor.dispose();
    for (let i = 0; i < 5; i++) await flush();
    expect(deps.askTutor).not.toHaveBeenCalled();
    expect(deps.transcribe).not.toHaveBeenCalled();
  });

  it('tucks away into the ? with a tap on the bubble, and a tap on the ? brings it out again without the microphone', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    await hold(tutor.button);
    tutor.bubble.click();
    expect(tutor.bubble.hidden).toBe(true);
    // A conversation tucked away shows on the "?".
    expect(tutor.button.classList.contains('tucked')).toBe(true);
    await hold(tutor.button, 100);
    expect(tutor.bubble.hidden).toBe(false);
    expect(tutor.button.classList.contains('tucked')).toBe(false);
    expect(tutor.bubble.querySelector('.tutor-says')?.textContent).toBe('Papunta means on the way.');
    // The take a tap started is thrown away, unheard.
    expect(deps.listeningSound).toHaveBeenCalledTimes(1);
    // And a tap on the "?" tucks it away again.
    await hold(tutor.button, 100);
    expect(tutor.bubble.hidden).toBe(true);
    expect(deps.askTutor).toHaveBeenCalledTimes(1);
  });

  it('comes out of the ? to say what went wrong, even tucked away', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    await hold(tutor.button);
    tutor.bubble.click();
    vi.mocked(deps.transcribe).mockResolvedValueOnce('');
    await hold(tutor.button);
    expect(tutor.bubble.hidden).toBe(false);
    expect(tutor.bubble.textContent).toContain("I didn't catch that");
  });

  it('gives up an answer still on its way when a new question starts, so it never plays over it', async () => {
    let speak!: (pieces: ArrayBuffer[]) => void;
    const deps = fakeDeps({ speakTutor: vi.fn(() => new Promise<ArrayBuffer[]>((r) => (speak = r))) });
    const tutor = tutorOn(deps);
    await hold(tutor.button);
    const signal = vi.mocked(deps.speakTutor).mock.calls[0][2]!;
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    elapse();
    expect(signal.aborted).toBe(true);
    speak([new ArrayBuffer(4)]);
    await flush();
    expect(deps.playAudio).not.toHaveBeenCalled();
  });

  it("doesn't give up an answer on its way for a tap, even a slow one", async () => {
    let speak!: (pieces: ArrayBuffer[]) => void;
    const deps = fakeDeps({ speakTutor: vi.fn(() => new Promise<ArrayBuffer[]>((r) => (speak = r))) });
    const tutor = tutorOn(deps);
    await hold(tutor.button);
    const signal = vi.mocked(deps.speakTutor).mock.calls[0][2]!;
    await hold(tutor.button, TAP_MS - 50);
    expect(signal.aborted).toBe(false);
    expect(tutor.bubble.hidden).toBe(true);
    // Tucked away, the answer that comes isn't read out.
    speak([new ArrayBuffer(4)]);
    await flush();
    expect(deps.playAudio).not.toHaveBeenCalled();
    expect(tutor.button.classList.contains('tucked')).toBe(true);
  });

  it('can be tucked away and brought out while the tutor thinks, without asking again', async () => {
    let answer!: (a: Awaited<ReturnType<TutorDeps['askTutor']>>) => void;
    const deps = fakeDeps({ askTutor: vi.fn(() => new Promise<Awaited<ReturnType<TutorDeps['askTutor']>>>((r) => (answer = r))) });
    const tutor = tutorOn(deps);
    await hold(tutor.button);
    expect(tutor.bubble.querySelector('.dots')).not.toBeNull();
    await hold(tutor.button, 100);
    expect(tutor.bubble.hidden).toBe(true);
    // Even held, it's only a tap while the tutor thinks.
    await hold(tutor.button);
    expect(tutor.bubble.hidden).toBe(false);
    expect(deps.record).toHaveBeenCalledTimes(1);
    answer({ said: 'Here.', messages: [] });
    for (let i = 0; i < 3; i++) await flush();
    expect(tutor.bubble.querySelector('.tutor-says')?.textContent).toBe('Here.');
    expect(deps.playAudio).toHaveBeenCalledTimes(1);
  });

  it('takes a tap and a hold from the keyboard too', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    tutor.button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    takes[0].events.onListening!();
    elapse();
    expect(deps.listeningSound).toHaveBeenCalledTimes(1);
    tutor.button.dispatchEvent(new KeyboardEvent('keyup', { key: ' ' }));
    for (let i = 0; i < 5; i++) await flush();
    expect(deps.askTutor).toHaveBeenCalledTimes(1);
    tutor.button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    tutor.button.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
    expect(tutor.bubble.hidden).toBe(true);
  });

  it('does nothing when the press is taken away, or the card goes, before it was a question', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    tutor.button.dispatchEvent(new PointerEvent('pointercancel', { button: 0, pointerId: 1 }));
    await flush();
    // Not taken as a tap: no note about holding it.
    expect(tutor.bubble.hidden).toBe(true);
    expect(timers).toHaveLength(0);
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    tutor.dispose();
    expect(timers).toHaveLength(0);
    await flush();
    expect(deps.transcribe).not.toHaveBeenCalled();
  });

  it('sets aside what it lies over much of, but not what it only overlaps the edge of or what is still needed', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    const panel = document.createElement('div');
    panel.className = 'panel';
    const [spot, hook, card, ratings, word] = ['spot', 'hook', 'card', 'ratings', 'word'].map((c) => Object.assign(document.createElement('div'), { className: c }));
    ratings.append(document.createElement('button'));
    // Play buttons don't count as needed: under the bubble they can't be reached anyway.
    word.append(Object.assign(document.createElement('div'), { className: 'audio-group' }));
    word.firstElementChild!.append(document.createElement('button'));
    spot.append(tutor.button);
    panel.append(spot, hook, card, ratings, word);
    document.body.replaceChildren(panel);
    // The bubble laid out from 100 to 200 (as drawn, it may be scaled mid-pop); the hook mostly under it, the card
    // only its top edge, the ratings half, the word with its play buttons nearly all.
    const rects = new Map<Element, [number, number]>([[panel, [0, 600]], [tutor.button, [40, 84]], [hook, [150, 230]], [card, [190, 320]], [ratings, [100, 300]], [word, [120, 210]]]);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const [top, bottom] = this === tutor.bubble ? [130, 160] : (rects.get(this) ?? [0, 0]);
      return { top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON() {} } as DOMRect;
    });
    vi.spyOn(tutor.bubble, 'offsetTop', 'get').mockReturnValue(100);
    vi.spyOn(tutor.bubble, 'offsetHeight', 'get').mockReturnValue(100);
    await hold(tutor.button);
    expect(hook.classList.contains('tutor-under')).toBe(true);
    expect(card.classList.contains('tutor-under')).toBe(false);
    expect(ratings.classList.contains('tutor-under')).toBe(false);
    expect(word.classList.contains('tutor-under')).toBe(true);
    // Back once it's tucked away, and once the card goes.
    tutor.bubble.click();
    expect(hook.classList.contains('tutor-under')).toBe(false);
    await hold(tutor.button, 100);
    expect(hook.classList.contains('tutor-under')).toBe(true);
    tutor.dispose();
    expect(hook.classList.contains('tutor-under')).toBe(false);
  });

  it('shrinks into the ? as it tucks away, then hides', async () => {
    const deps = fakeDeps();
    const tutor = tutorOn(deps);
    await hold(tutor.button);
    vi.stubGlobal('getComputedStyle', () => ({ animationName: 'tutor-tuck' }));
    tutor.bubble.click();
    expect(tutor.bubble.classList.contains('tucking')).toBe(true);
    expect(tutor.bubble.hidden).toBe(false);
    tutor.bubble.dispatchEvent(new Event('animationend'));
    expect(tutor.bubble.hidden).toBe(true);
    expect(tutor.bubble.classList.contains('tucking')).toBe(false);
    // An animation that never ends (taken off the page midway) still hides it in time.
    await hold(tutor.button, 100);
    tutor.bubble.click();
    expect(tutor.bubble.hidden).toBe(false);
    elapse();
    expect(tutor.bubble.hidden).toBe(true);
    vi.unstubAllGlobals();
  });

  it("says so when it heard nothing, and when OpenAI couldn't answer", async () => {
    const deps = fakeDeps({ askTutor: vi.fn(async (): Promise<never> => Promise.reject(new AiError('network', 'down'))) });
    const tutor = tutorOn(deps);
    await hold(tutor.button);
    expect(tutor.bubble.textContent).toContain("Couldn't reach OpenAI");
    // The question that failed isn't kept: asked again, it's asked afresh.
    expect(tutor.bubble.querySelector('.tutor-you')).toBeNull();
  });

  it('is forgotten with the card: a question on its way is given up and never played', async () => {
    let answer!: (a: Awaited<ReturnType<TutorDeps['askTutor']>>) => void;
    const deps = fakeDeps({ askTutor: vi.fn(() => new Promise<Awaited<ReturnType<TutorDeps['askTutor']>>>((r) => (answer = r))) });
    const tutor = tutorOn(deps);
    await hold(tutor.button);
    const signal = vi.mocked(deps.askTutor).mock.calls[0][1].signal!;
    tutor.dispose();
    expect(signal.aborted).toBe(true);
    answer({ said: 'Late.', messages: [] });
    await flush();
    expect(deps.playAudio).not.toHaveBeenCalled();
    expect(tutor.bubble.textContent).not.toContain('Late.');
  });
});

describe('the live tutor', () => {
  type Events = Parameters<TutorDeps['startCall']>[2];
  type Options = Parameters<TutorDeps['startCall']>[1];
  let calls: {
    options: Options;
    events: Events;
    call: { setMuted: ReturnType<typeof vi.fn>; hangUp: ReturnType<typeof vi.fn>; append: ReturnType<typeof vi.fn> };
    connected: boolean;
    connect(): Promise<void>;
  }[];

  function liveDeps(over: Partial<TutorDeps> = {}): TutorDeps {
    calls = [];
    return fakeDeps({
      liveTutor: () => true,
      startCall: vi.fn((_key: string, options: Options, events: Events) => {
        const call = { setMuted: vi.fn(), hangUp: vi.fn(() => events.onEnded()), append: vi.fn() };
        let connected!: () => void;
        const ready = new Promise<void>((r) => (connected = r));
        const entry = {
          options,
          events,
          call,
          connected: false,
          connect: async () => {
            entry.connected = true;
            connected();
            await flush();
            events.onStarted();
          },
        };
        calls.push(entry);
        return ready.then(() => call);
      }) as unknown as TutorDeps['startCall'],
      ...over,
    });
  }

  /** Hold the "?" past a tap, the call connecting meanwhile, say `asked`, then let go. */
  async function ask(button: HTMLElement, asked = 'What about papunta?') {
    button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    elapse();
    const c = calls.at(-1)!;
    if (!c.connected) await c.connect();
    c.events.onTranscript('you', asked, 0, 900);
    button.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1 }));
    await flush();
    return c;
  }

  it('talks live: the question heard while the ? is held, its answer as it speaks, with the lookups behind it', async () => {
    const deps = liveDeps();
    const tutor = tutorOn(deps);
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    // Called inside the touch, so iOS lets the voice play; nothing heard until it's held past a tap.
    expect(deps.startCall).toHaveBeenCalledTimes(1);
    const c = calls[0];
    expect(c.options.instructions).toContain('pumunta = to go (somewhere)');
    expect(c.options.greeting).toBeUndefined();
    expect(c.options.backend?.instructions).toContain('answering "papunta"');
    expect(c.options.backend?.tools.map((t) => t.name)).toContain('find_cards');
    expect(deps.holdAudio).toHaveBeenCalledWith(true);
    elapse();
    expect(tutor.bubble.textContent).toContain('Getting the mic ready');
    await c.connect();
    expect(c.call.setMuted).toHaveBeenLastCalledWith(false);
    expect(deps.listeningSound).toHaveBeenCalledTimes(1);
    expect(tutor.bubble.textContent).toContain('Listening');
    c.events.onTranscript('you', 'What about papunta?', 0, 900);
    tutor.button.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1 }));
    expect(c.call.setMuted).toHaveBeenLastCalledWith(true);
    expect(tutor.bubble.querySelector('.dots')).not.toBeNull();
    c.events.onTranscript('ai', 'Papunta means', 1500, 2000);
    c.events.onTranscript('ai', ' on the way.', 2000, 2600);
    expect(tutor.bubble.querySelector('.tutor-you')?.textContent).toBe('What about papunta?');
    expect(tutor.bubble.querySelector('.tutor-says')?.textContent).toBe('Papunta means on the way.');
    expect(tutor.bubble.querySelector('.dots')).toBeNull();
    // Its lookups are the tutor's own (read-only, tested in tutor.test.ts).
    expect(c.events.onToolCall!('find_cards', { query: 'pumunta' })).toContain('pumunta');
  });

  it("hangs up a call a tap only opened, and calls again for a follow-up after it's tucked away, told what was said", async () => {
    const deps = liveDeps();
    const tutor = tutorOn(deps);
    await hold(tutor.button, 100);
    expect(calls[0].call.hangUp).not.toHaveBeenCalled();
    await flush();
    expect(deps.holdAudio).toHaveBeenLastCalledWith(false);
    expect(tutor.bubble.textContent).toContain('Hold the ? while you ask');
    const c = await ask(tutor.button);
    c.events.onTranscript('ai', 'Papunta means on the way.', 1500, 2600);
    tutor.bubble.click();
    expect(c.call.hangUp).toHaveBeenCalled();
    expect(tutor.bubble.hidden).toBe(true);
    const next = await ask(tutor.button, 'And kumain?');
    expect(next).not.toBe(c);
    expect(next.options.instructions).toContain('Learner: What about papunta?');
    expect(next.options.instructions).toContain('You: Papunta means on the way.');
    next.events.onTranscript('ai', 'Kumain is to eat.', 1000, 1800);
    expect([...tutor.bubble.querySelectorAll('.tutor-says')].map((p) => p.textContent)).toEqual(['Papunta means on the way.', 'Kumain is to eat.']);
  });

  it('hangs up when nothing has been said for a while, and when the card goes', async () => {
    const deps = liveDeps();
    const tutor = tutorOn(deps);
    const c = await ask(tutor.button);
    c.events.onTranscript('ai', 'Sure.', 1000, 1500);
    elapse();
    expect(c.call.hangUp).toHaveBeenCalled();
    const next = await ask(tutor.button);
    tutor.dispose();
    expect(next.call.hangUp).toHaveBeenCalled();
  });

  it('tucked away while it thinks, hangs up and gives up the answer, leaving nothing waiting', async () => {
    const deps = liveDeps();
    const tutor = tutorOn(deps);
    const c = await ask(tutor.button);
    expect(tutor.bubble.querySelector('.dots')).not.toBeNull();
    tutor.bubble.click();
    expect(c.call.hangUp).toHaveBeenCalled();
    expect(deps.holdAudio).toHaveBeenLastCalledWith(false);
    // An answer from the call hung up is not shown.
    c.events.onTranscript('ai', 'Papunta means on the way.', 1500, 2600);
    await hold(tutor.button, 100);
    expect(tutor.bubble.hidden).toBe(false);
    expect(tutor.bubble.querySelector('.dots')).toBeNull();
    expect(tutor.bubble.querySelector('.tutor-says')).toBeNull();
  });

  it('says so when the call ends under a question, rather than leaving it waiting', async () => {
    const deps = liveDeps();
    const tutor = tutorOn(deps);
    const c = await ask(tutor.button);
    c.events.onEnded();
    expect(tutor.bubble.querySelector('.dots')).toBeNull();
    expect(tutor.bubble.textContent).toContain('The call ended');
    // Ended with nothing asked, it says nothing.
    const quiet = tutorOn(liveDeps());
    const d = await ask(quiet.button);
    d.events.onTranscript('ai', 'Sure.', 1000, 1500);
    d.events.onEnded();
    expect(quiet.bubble.textContent).not.toContain('The call ended');
  });

  it("hangs up a question let go before the call could hear it, and one the press was taken from", async () => {
    const deps = liveDeps();
    const tutor = tutorOn(deps);
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    elapse();
    const c = calls[0];
    tutor.button.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1 }));
    expect(c.options.signal?.aborted).toBe(true);
    expect(tutor.bubble.textContent).toContain("until it says it's listening");
    // Connecting after all, it's hung up at once.
    await c.connect();
    expect(c.call.hangUp).toHaveBeenCalled();
    // The press taken away mid-question: GPT-Live heard it start, so the call ends rather than answer half of it.
    const other = tutorOn(liveDeps());
    other.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    elapse();
    const d = calls[0];
    await d.connect();
    d.events.onTranscript('you', 'What ab', 0, 400);
    other.button.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 }));
    expect(d.call.hangUp).toHaveBeenCalled();
    expect(other.bubble.querySelector('.dots')).toBeNull();
  });

  it('gives up a call still connecting when the card goes', async () => {
    const deps = liveDeps();
    const tutor = tutorOn(deps);
    tutor.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    const c = calls[0];
    tutor.dispose();
    expect(c.options.signal?.aborted).toBe(true);
    expect(deps.holdAudio).toHaveBeenLastCalledWith(false);
    await c.connect();
    expect(c.call.hangUp).toHaveBeenCalled();
  });

  it('is hung up from outside (leaving the screen, the app put away), one call at a time across cards', async () => {
    const deps = liveDeps();
    const tutor = tutorOn(deps);
    const c = await ask(tutor.button);
    hangUpTutor();
    expect(c.call.hangUp).toHaveBeenCalled();
    expect(tutor.bubble.textContent).toContain('The call ended');
    // Nothing going: nothing to do.
    hangUpTutor();
    expect(c.call.hangUp).toHaveBeenCalledTimes(1);
    // A second card's tutor calling hangs up the first's.
    const first = await ask(tutor.button);
    const second = tutorOn(deps);
    second.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    expect(first.call.hangUp).toHaveBeenCalled();
  });

  it("says why when the call can't be made, or drops", async () => {
    const deps = liveDeps();
    const tutor = tutorOn(deps);
    const c = await ask(tutor.button);
    c.events.onEnded(new AiError('network', 'The call dropped.'));
    expect(tutor.bubble.textContent).toContain('connection');
    const failing = liveDeps({ startCall: vi.fn(async () => Promise.reject(new AiError('key', 'bad'))) as unknown as TutorDeps['startCall'] });
    const other = tutorOn(failing);
    other.button.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1 }));
    await flush();
    expect(other.bubble.textContent).toContain('key');
  });
});

describe('the tutor on Study and Drills', () => {
  const saved = { ...browserTutorDeps };
  beforeEach(() => Object.assign(browserTutorDeps, fakeDeps()));
  afterEach(() => Object.assign(browserTutorDeps, saved));

  it("keeps the ? hidden until the card is answered in Study, and doesn't change the schedule", async () => {
    const app = fakeApp(['salamat']);
    const root = sessionScreen(app, [{ kind: 'review', cardId: 'salamat', format: 'remember' }]);
    document.body.append(root);
    expect(root.querySelector('.tutor-btn')).toBeNull();
    button(root, 'Show the meaning').click();
    // On the answer: beside the meaning it was turned over to.
    const ask = root.querySelector<HTMLElement>('.answer.has-tutor > .tutor-btn')!;
    expect(ask).not.toBeNull();
    const before = JSON.stringify(app.progress);
    await hold(ask);
    expect(root.querySelector('.tutor-says')?.textContent).toBe('Papunta means on the way.');
    expect(JSON.stringify(app.progress)).toBe(before);
    // Shown the hook, the conversation is still there.
    button(root, 'Show memory hook').click();
    expect(root.querySelector('.tutor-says')).not.toBeNull();
    expect(vi.mocked(browserTutorDeps.askTutor).mock.calls[0][1].instructions).toContain('turned it over to check the answer');
  });

  it('is gone with the mic or the sound off', () => {
    const app = fakeApp(['salamat']);
    app.progress.settings.sound = false;
    const root = sessionScreen(app, [{ kind: 'review', cardId: 'salamat', format: 'remember' }]);
    button(root, 'Show the meaning').click();
    expect(root.querySelector('.tutor-btn')).toBeNull();
  });

  it('shows on a drill once answered, and starts afresh on the next question', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const app = fakeApp(['salamat', 'maraming-salamat', 'magandang-umaga', 'bukas']);
    const root = practiceScreen(app, noMic, null);
    document.body.append(root);
    drillScope(root, ['read']);
    expect(root.querySelector('.tutor-btn')).toBeNull();
    root.querySelector<HTMLButtonElement>('.choice')!.click();
    // In the feedback, beside the answer it gives.
    await hold(root.querySelector<HTMLElement>('.feedback.has-tutor > .tutor-btn')!);
    // Laid over the panel, not in its column.
    expect(root.querySelector('.panel > .tutor-bubble .tutor-says')).not.toBeNull();
    button(root, 'Next').click();
    expect(root.querySelector('.tutor-says')).toBeNull();
    expect(root.querySelector('.tutor-btn')).toBeNull();
  });
});
