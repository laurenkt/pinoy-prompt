// Screenshots of the app on phone-sized screens, for checking a layout change
// against REVIEW.md the same way every time (docs/ARCHITECTURE.md).
//
//   npm run screenshots -- <out-dir> [--size=<name> ...] [--seasoned] [screen ...]
//
// Screens: the keys of SCREENS below (all of them by default). Each is taken at
// every size (or only those named by --size), on a learner who knows a dozen
// words (or, for the first-* ones, none yet; with --seasoned, a learner four
// months in, as the About page shows), with randomness seeded so before and
// after match.
// Prints Home's scroll height at each size, how far any other screen scrolls,
// and any screen wider than the phone.

import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';

/**
 * 360 and 390 wide (CLAUDE.md), and the shortest and tallest phones the app should suit. The iPhones
 * carry their safe-area insets as installed (status bar, home bar), which the app's padding adds to.
 */
const SIZES = [
  { name: '360x640', width: 360, height: 640, top: 0, bottom: 0 },
  { name: '390x844', width: 390, height: 844, top: 47, bottom: 34 },
  { name: 'se-375x667', width: 375, height: 667, top: 20, bottom: 0 },
  { name: 'max-430x932', width: 430, height: 932, top: 59, bottom: 34 },
];

/** Where drills-speak keeps the speech model between runs. */
const MODEL_FILE = 'node_modules/.cache/pinoy-prompt/model.int8.onnx';
/** The speech model, read once. */
let model;

/** The Library, opened from Settings. */
async function openLibrary(page) {
  await page.click('[aria-label="Settings"]');
  await page.click('button:has-text("Open the Library")');
}

/** Answer what's asked (a choice, from a typed question's Show choices, or a flashcard rated Good) and move on, until the way back shows, then take it. */
async function lookBack(page) {
  for (let i = 0; i < 8 && !(await page.$('.prev-btn')); i++) {
    const next =
      (await page.$('.choice:not(:disabled)')) ??
      (await page.$('.rate-good')) ??
      (await page.$('.meaning-form .btn.secondary')) ??
      (await page.$('.panel .btn.big'));
    if (!next) throw new Error('Nothing to answer or move on with on the way to Previous card');
    await next.click();
  }
  if (!(await page.$('.prev-btn'))) throw new Error('Previous card never showed');
  await page.click('.prev-btn');
}

/**
 * Move on (past introductions, flashcards rated Good, typed questions answered from their choices) until a question
 * shows its Tagalog and asks for its meaning from choices, then pick one that's wrong.
 */
async function answerWrong(page) {
  for (let i = 0; i < 20; i++) {
    if (await page.$('.meaning-input')) await page.click('text=Show choices');
    const wrong = await page.evaluate(async () => {
      const { ASKED_VOCAB } = await import('/src/deck.ts');
      const tl = document.querySelector('.prompt .tl')?.textContent;
      const card = ASKED_VOCAB.find((c) => c.tl === tl);
      const choices = [...document.querySelectorAll('.choice:not(:disabled)')];
      return card ? choices.findIndex((b) => !b.textContent.endsWith(card.en)) : -1;
    });
    if (wrong >= 0) return page.locator('.choice').nth(wrong).click();
    const next =
      (await page.$('.choice:not(:disabled)')) ??
      (await page.$('.rate-good')) ??
      (await page.$('.panel .btn.big')) ??
      (await page.$('button:has-text("Next")'));
    if (!next) break;
    await next.click();
  }
  throw new Error('No question with choices to get wrong');
}

/** Turn the mic and the sound off from Home's split button. */
async function quiet(page) {
  await page.click('.split-toggle [aria-label="Mic off"]');
  await page.click('.split-toggle [aria-label="Sound off"]');
}

/**
 * A spoken attempt's results (see 'speak-result'): heard with a vowel and a consonant off, or exactly right. With
 * `stress`, heard right but leaning on one of the last two vowels (the last, then the one before, by turns).
 */
async function speakResult(page, mistakes, stress = false) {
  await page.evaluate(async ([mistakes, stress]) => {
    const { defaultDeps } = await import('/src/screens/speak.ts');
    const { toPhones } = await import('/src/phonetics.ts');
    const { NUM_MEL_BINS } = await import('/src/fbank.ts');
    const swap = { a: 'ɛ', i: 'ɛ', u: 'o', o: 'u', ɛ: 'i', s: 'ʃ', ŋ: 'n', ɾ: 'd', k: 'g', t: 'd', p: 'b', l: 'ɾ', m: 'n', n: 'm', b: 'p', d: 't', g: 'k', h: 'k', w: 'b', j: 'dʒ' };
    const vowels = new Set(['a', 'i', 'u', 'o', 'ɛ']);
    // Hiss, with no pitch, so stress isn't judged; with `stress`, each take gets a voice leaning one way (below).
    let seed = 1;
    const samples = new Float32Array(16000 * 2).map((_, i) => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.3 * Math.sin((i / 32000) * Math.PI));
    Object.assign(defaultDeps, {
      recordingSupported: () => true,
      modelDownloaded: async () => true,
      modelKnownDownloaded: () => true,
      microphoneAllowed: () => true,
      askMicrophone: async () => true,
      warmRecorder: () => null,
      record: () => ({ audio: Promise.resolve({ samples, speech: true }), stop() {}, cancel() {} }),
      loadPhoneModel: async () => ({
        async recognise(heardSamples) {
          const sounds = toPhones(document.querySelector('.prompt .tl').textContent).filter((p) => !p.optional).map((p) => p.ipa);
          const vowel = sounds.findIndex((s) => vowels.has(s));
          const consonant = sounds.findLastIndex((s) => !vowels.has(s) && swap[s]);
          if (mistakes && vowel >= 0) sounds[vowel] = swap[sounds[vowel]];
          if (mistakes && consonant >= 0) sounds[consonant] = swap[sounds[consonant]];
          const frames = 200;
          const timing = sounds.map((_, i) => ({ start: 0.3 + i * 0.12, end: 0.38 + i * 0.12 }));
          if (stress) {
            // A voice in each vowel's slot, the leaned-on one higher and louder.
            const lastVowels = sounds.flatMap((s, i) => (vowels.has(s) ? [i] : [])).slice(-2);
            const leanOn = lastVowels[(window.leans = (window.leans ?? 0) + 1) % 2];
            heardSamples.fill(0);
            for (const i of lastVowels) {
              const [hz, gain] = i === leanOn ? [270, 0.3] : [190, 0.1];
              for (let n = 0; n < 0.12 * 16000; n++) heardSamples[Math.round(timing[i].start * 16000) + n] = gain * Math.sin((2 * Math.PI * hz * n) / 16000);
            }
          }
          return {
            sounds,
            timing,
            features: { data: new Float32Array(frames * NUM_MEL_BINS).map((_, i) => Math.sin(i / 9) * 3 - 4), frames },
          };
        },
      }),
    });
  }, [mistakes, stress]);
  await drillOnlySpeak(page);
  await page.click('.speak .btn.mic');
  await page.waitForSelector('.sound-results');
  // Only single words with a judged stress fail on it: move on until one does.
  for (let tries = 0; stress && !(await page.$('.stress-line.detail-off')) && tries < 40; tries++) {
    await page.click('.result-actions .btn');
    await page.waitForSelector('.speak .btn.mic');
    await page.click('.speak .btn.mic');
    await page.waitForSelector('.sound-results');
  }
  // Heard exactly right, the ring is full and holds a check.
  if (!mistakes) await page.waitForSelector('.dial .icon', { timeout: 1000 });
}

/**
 * Ask the tutor on the answered card on screen (see 'study-tutor'), with stand-ins for the key, the microphone and
 * OpenAI: the "?" held, a question heard, and a short answer about the card.
 */
async function askTutor(page, answer) {
  await page.evaluate(async () => {
    const { browserTutorDeps } = await import('/src/screens/tutor.ts');
    const samples = new Float32Array(16000);
    Object.assign(browserTutorDeps, {
      key: () => 'sk-screenshot-0000000000000000000000',
      recordingSupported: () => true,
      microphoneAllowed: () => true,
      // One question at a time, which looks the same as talking live and needs no call.
      liveTutor: () => false,
      record: ({ onListening }) => {
        setTimeout(() => onListening?.(), 50);
        let done;
        const audio = new Promise((resolve) => (done = resolve));
        return { audio, stop: () => done({ samples, speech: true }), cancel: () => done({ samples, speech: false }) };
      },
      transcribe: async () => 'How is this different from papunta?',
      askTutor: async (_key, { instructions }) => {
        const [, tl, en] = instructions.match(/The card: (.+?) = (.+?)(?: \(said|\.)/) ?? [, 'pumunta', 'to go'];
        return {
          said: `"${tl}" is the word itself, ${en}. "Papunta" is the on-my-way version: "Papunta na ako", I'm heading there now.`,
          messages: [],
        };
      },
      speakTutor: async () => [],
      listeningSound: () => {},
      playAudio: async () => {},
    });
  });
  // Answered once the stand-ins are in, as the card reads them as it's drawn.
  await answer(page);
  const box = await page.locator('.tutor-btn').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(600);
  await page.mouse.up();
  await page.waitForSelector('.tutor-says');
  // Laid over the card once it's measured.
  await page.waitForTimeout(300);
}

/** How to reach each screen from Home. */
const SCREENS = {
  home: async () => {},
  // The memory chart tapped where the past meets the forecast: the marker on today.
  'home-chart': async (page) => {
    const frame = await page.locator('.growth-frame').boundingBox();
    const past = await page.locator('.growth-axis-past').boundingBox();
    await page.touchscreen.tap(past.x + past.width, frame.y + frame.height * 0.8);
  },
  // Nothing due and today's new cards in: the Study button says when there's more.
  'home-caught-up': (page) => caughtUp(page, 3),
  // Quiet mode with the mic and the sound both off: both halves of the split button pressed.
  'home-quiet': (page) => quiet(page),
  drills: (page) => page.click('.drills-btn'),
  // A round with the mic and the sound off: only questions seen and answered by tapping or typing.
  'drills-quiet': async (page) => {
    await quiet(page);
    await page.click('.drills-btn');
  },
  // With the speech model on the device (a stand-in for it), Drills asks for the microphone as it opens,
  // here a question never answered, so the holding screen stays up.
  'drills-mic': async (page) => {
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => new Promise(() => {});
    });
    await page.evaluate(async () => {
      const { CACHE, MODEL_URL } = await import('/src/model-cache.ts');
      await (await caches.open(CACHE)).put(MODEL_URL, new Response('stand-in'));
    });
    await page.reload();
    await page.waitForSelector('.home');
    await page.click('.drills-btn');
  },
  // A round of Speak only, with the real speech model (about 70 MB, downloaded once into node_modules/.cache) and a
  // stand-in microphone: ready to listen, getting the mic ready (a microphone that never gives sound), then listening.
  'drills-speak': (page) => speakOnly(page),
  'drills-speak-starting': async (page) => {
    await speakOnly(page);
    await page.evaluate(async () => {
      const { defaultDeps } = await import('/src/screens/speak.ts');
      defaultDeps.record = () => ({ audio: new Promise(() => {}), stop() {}, cancel() {} });
    });
    await page.click('.btn.mic');
    await page.waitForSelector('.speak.phase-starting');
  },
  'drills-speaking': async (page) => {
    await speakOnly(page);
    await page.click('.btn.mic');
    await page.waitForSelector('.speak.live');
  },
  'drills-answered': async (page) => {
    await page.click('.drills-btn');
    await page.click('.choice');
  },
  // A choice picked wrong: the answer and its memory hook show, and Next has to stay in reach.
  'drills-wrong': async (page) => {
    await page.click('.drills-btn');
    await onlyAsk(page, 'read');
    await answerWrong(page);
  },
  // How well the card is known, on the back of the card, turned over with a tap.
  'drills-memory': async (page) => {
    await page.click('.drills-btn');
    await page.click('.prompt .eyebrow');
  },
  'drills-gap-memory': async (page) => {
    await drillGuide(page, 'read');
    await page.click('.prompt .eyebrow');
  },
  // A pattern in a drill round, asked as Study asks it: a gap to fill under Read, a sentence to build under Recall.
  'drills-gap': (page) => drillGuide(page, 'read'),
  // Recall asked from a word's picture instead of its English, then answered right.
  'drills-picture': (page) => pictureRecall(page),
  'drills-picture-answered': (page) => pictureRecall(page, true),
  'drills-build': (page) => drillGuide(page, 'recall'),
  study: (page) => page.click('.hub-btn.big:not(.chat-btn)'),
  // Back after days away, with 150 words due (400 or so cards, with their ways), so Study works on a set of 99: its
  // burn-down after 16 answers, a few of them forgotten.
  'study-backlog': async (page) => {
    await backlog(page);
    await page.click('.hub-btn.big:not(.chat-btn)');
    if (!(await page.$('.burn-down'))) throw new Error('Study opened without its burn-down: fewer cards due than it needs');
    for (let i = 0; i < 40 && Number(await page.textContent('.burn-done strong')) < 16; i++) {
      // Now and then forgotten, so the count goes back up as well as down.
      const next =
        (i % 5 === 3 ? await page.$('.rate-again') : null) ??
        (await page.$('.choice:not(:disabled)')) ??
        (await page.$('.meaning-form .btn.secondary')) ??
        (await page.$('.rate-good')) ??
        (await page.$('.panel .btn.big'));
      if (!next) throw new Error('Nothing to answer in Study');
      await next.click();
    }
  },
  // The same backlog, with the set's count tapped open into the full breakdown.
  'study-set-breakdown': async (page) => {
    await backlog(page);
    await page.click('.hub-btn.big:not(.chat-btn)');
    await page.click('button.session-count');
  },
  // The day's set done with more due: Study offers the next set. Home says the set is done.
  'study-set-done': async (page) => {
    await backlog(page, true);
    await page.click('.hub-btn.big:not(.chat-btn)');
  },
  // A word due to be recalled in Study, asked from its picture and turned over to rate.
  'study-picture': async (page) => {
    await page.evaluate(async () => {
      const { load, recordAnswer, save } = await import('/src/store.ts');
      const { cardKey } = await import('/src/deck.ts');
      const progress = load(Date.now());
      for (const state of Object.values(progress.cards)) state.due = Date.now() + 86_400_000;
      progress.today.newCount = progress.settings.dailyNew;
      // Remembered a few days apart, so recall is self-rated, and due now.
      for (const id of ['kape', 'tubig', 'isda', 'saging', 'pula', 'bahay']) {
        for (const key of [id, cardKey(id, 'recall')]) {
          recordAnswer(progress, key, 'good', Date.now() - 6 * 86_400_000);
          recordAnswer(progress, key, 'good', Date.now() - 4 * 86_400_000);
          progress.cards[key].due = key.includes(':') ? Date.now() - 1 : Date.now() + 86_400_000;
        }
      }
      save(progress, { replace: true });
    });
    await page.reload();
    await page.waitForSelector('.home');
    await page.click('.hub-btn.big:not(.chat-btn)');
    for (let i = 0; i < 12 && !(await page.locator('.prompt-picture').count()); i++) {
      await page.click('text=Show the Tagalog');
      await page.click('.rate-good');
    }
    if (!(await page.locator('.prompt-picture').count())) throw new Error('Study asked nothing from a picture');
    await page.click('text=Show the Tagalog');
  },
  // Nothing due and today's new cards in: Study says so and points to Drills.
  'study-caught-up': async (page) => {
    await caughtUp(page, 24);
    await page.click('.hub-btn.big:not(.chat-btn)');
  },
  'study-next': async (page) => {
    await page.click('.hub-btn.big:not(.chat-btn)');
    await page.click('.panel .btn.big');
  },
  // A card in Study rated Again: the answer and its memory hook, with Next still in reach.
  'study-wrong': async (page) => {
    await page.click('.hub-btn.big:not(.chat-btn)');
    // Past any new card's introduction and quiz, to a review's back.
    for (let i = 0; i < 12 && !(await page.$('.rate-again')); i++) {
      await ((await page.$('.choice:not(:disabled)')) ?? (await page.$('.panel .btn.big')) ?? (await page.$('.btn.continue')))?.click();
    }
    await page.click('.rate-again');
  },
  // The tutor asked about a card rated Again in Study, and about a wrong pick in Drills.
  'study-tutor': async (page) => {
    await askTutor(page, SCREENS['study-wrong']);
  },
  'drills-tutor': async (page) => {
    await askTutor(page, SCREENS['drills-wrong']);
  },
  // A spoken attempt's results, from a drill round asking only to speak, with stand-ins for the microphone and
  // the speech model that hear the word with a vowel and a consonant off.
  'speak-result': (page) => speakResult(page, true),
  // The same, heard exactly right: a full ring.
  'speak-result-perfect': (page) => speakResult(page, false),
  // The same, heard right but leaning on the other syllable than the card's hint: failed, with the stress page open.
  'speak-result-stress': (page) => speakResult(page, false, true),
  // The same, with a finger held on the slider three quarters of the way from the middle to the right: the target, fairly loud.
  'speak-result-held': async (page) => {
    await SCREENS['speak-result'](page);
    const rail = await page.locator('.detail-page.open .sound-slider .slider-rail').boundingBox();
    const y = rail.y + rail.height / 2;
    // The thumb's middle travels from 20px in at either end.
    await page.mouse.move(rail.x + 20 + (rail.width - 40) * 0.875, y);
    await page.mouse.down();
  },
  // The same, after dragging along the word from its first letter to its last: the last sound open.
  'speak-result-scrubbed': (page) => scrubAlong(page, 'speak-result-scrubbed', '.word-scrub'),
  // The same, dragging along the recording instead.
  'speak-result-ribbon': (page) => scrubAlong(page, 'speak-result-ribbon', '.ribbon'),
  // Listen only, on settled words, with a key for OpenAI: the meaning said into the box, as a wave of levels from a
  // stand-in microphone, then being heard (OpenAI never answers here). Before that, the microphone getting ready.
  'drills-saying': (page) => sayMeaning(page),
  'drills-saying-starting': async (page) => {
    await typedOnly(page, 'listen', false);
    await page.click('.meaning-mic');
  },
  // Recall only, on settled words, with a key for OpenAI: the Tagalog to type (or say), then typed right.
  'drills-recall': (page) => typedOnly(page, 'recall'),
  'drills-recall-answered': async (page) => {
    await typedOnly(page, 'recall');
    const tl = await page.evaluate(recallAnswer);
    await page.fill('.meaning-input', tl);
    await page.press('.meaning-input', 'Enter');
    await page.waitForSelector('.feedback');
  },
  // The same, typed with a letter missing: wrong, with a note to check the spelling.
  'drills-recall-misspelt': async (page) => {
    await typedOnly(page, 'recall');
    const tl = await page.evaluate(recallAnswer);
    // A letter dropped from its longest word, still near enough to tell what was meant.
    const word = tl.split(' ').reduce((a, b) => (b.length > a.length ? b : a));
    const at = Math.min(2, word.length - 1);
    await page.fill('.meaning-input', tl.replace(word, word.slice(0, at) + word.slice(at + 1)));
    await page.press('.meaning-input', 'Enter');
    await page.waitForSelector('.feedback');
  },
  'drills-hearing': async (page) => {
    await sayMeaning(page);
    await page.click('.meaning-mic');
    await page.waitForSelector('.meaning-wave.thinking');
  },
  // A question answered and moved on from with Next, then looked back at from the next one.
  'drills-previous': async (page) => {
    await page.click('.drills-btn');
    await lookBack(page);
  },
  'study-previous': async (page) => {
    await page.click('.hub-btn.big:not(.chat-btn)');
    await lookBack(page);
  },
  library: (page) => openLibrary(page),
  // A topic opened, so its heading shows in its open colours.
  'library-open': async (page) => {
    await openLibrary(page);
    await page.click('.unit-list summary');
  },
  // The filter chips, open on All, then open again with another filter chosen.
  'library-filters': async (page) => {
    await openLibrary(page);
    await page.click('.filter-toggle');
  },
  'library-filtered': async (page) => {
    await openLibrary(page);
    await page.click('.filter-toggle');
    await page.click('#library-filters .chip:nth-child(3)');
    await page.click('.filter-toggle');
  },
  // The kinds of question, open on the mix, then with one kind left out.
  'drills-scope': async (page) => {
    await page.click('.drills-btn');
    await page.click('.filter-toggle');
  },
  'drills-scoped': async (page) => {
    await page.click('.drills-btn');
    await page.click('.filter-toggle');
    await page.click('#drill-scope .chip:not(:disabled)');
  },
  settings: (page) => page.click('[aria-label="Settings"]'),
  // With a key saved and some spend on it, so the Chat card shows the estimate.
  'settings-key': async (page) => {
    await page.evaluate(async () => {
      const { addSpend, setApiKey } = await import('/src/openai.ts');
      setApiKey('sk-screenshot-0000000000000000000000');
      addSpend(3.1, Date.now() - 62 * 86_400_000);
      addSpend(1.27);
    });
    await page.click('[aria-label="Settings"]');
  },
  // Opened from the Home Screen, so Settings offers the number on the app's icon.
  'settings-installed': async (page) => {
    await page.addInitScript(() => {
      const real = window.matchMedia.bind(window);
      window.matchMedia = (q) => {
        const list = real(q);
        if (q === '(display-mode: standalone)') Object.defineProperty(list, 'matches', { value: true });
        return list;
      };
      // Headless Chromium refuses notifications outright; a phone that hasn't been asked yet.
      Object.defineProperty(Notification, 'permission', { get: () => 'default' });
    });
    await page.reload();
    await page.waitForSelector('.home');
    await page.click('[aria-label="Settings"]');
  },
  chat: (page) => page.click('.chat-btn'),
  // Walk and talk, from Home, before a round starts.
  walk: async (page) => {
    await page.evaluate(async () => (await import('/src/openai.ts')).setApiKey('sk-screenshot-0000000000000000000000'));
    await page.click('.walk-btn');
  },
  // A round going: its tally and Stop, with a call that never finishes connecting.
  'walk-running': async (page) => {
    await page.evaluate(async () => {
      (await import('/src/openai.ts')).setApiKey('sk-screenshot-0000000000000000000000');
      const { defaultWalkDeps } = await import('/src/screens/walk.ts');
      defaultWalkDeps.call = {
        ...defaultWalkDeps.call,
        getMicrophone: async () => new AudioContext().createMediaStreamDestination().stream,
        fetch: () => new Promise(() => {}),
      };
    });
    await page.click('.walk-btn');
    await page.click('button:text-is("Start")');
  },
  // A round stopped after a call whose connection patched over some of the voice, saying so.
  'walk-rough': async (page) => {
    await page.evaluate(async () => {
      (await import('/src/openai.ts')).setApiKey('sk-screenshot-0000000000000000000000');
      const { defaultWalkDeps } = await import('/src/screens/walk.ts');
      let channel;
      const peer = {
        connectionState: 'connected',
        addTrack() {},
        getStats: async () => new Map([['in', { type: 'inbound-rtp', kind: 'audio', totalSamplesReceived: 100000, concealedSamples: 4000, packetsReceived: 97, packetsLost: 3 }]]),
        createDataChannel: () => (channel = { readyState: 'open', send() {}, onmessage: null }),
        createOffer: async () => ({ type: 'offer', sdp: 'offer' }),
        setLocalDescription: async () => {},
        setRemoteDescription: async () => setTimeout(() => channel.onmessage({ data: JSON.stringify({ type: 'session.started' }) }), 50),
        close() {},
      };
      defaultWalkDeps.call = {
        ...defaultWalkDeps.call,
        getMicrophone: async () => new AudioContext().createMediaStreamDestination().stream,
        createPeer: () => peer,
        fetch: async () => new Response(JSON.stringify({ transport: { sdp: 'answer' } }), { status: 201 }),
      };
    });
    await page.click('.walk-btn');
    await page.click('button:text-is("Start")');
    await page.waitForTimeout(3000);
    await page.click('.walk-stop');
    await page.waitForSelector('.walk-connection');
  },
  // A call going, with stand-ins for OpenAI and WebRTC: a hum for each voice, so the backdrop moves, and a few lines said.
  'chat-call': async (page) => {
    await page.evaluate(async () => {
      (await import('/src/openai.ts')).setApiKey('sk-proj-screenshotsonly0123456789');
      const { defaultTalkDeps } = await import('/src/screens/talk.ts');
      const context = new AudioContext();
      const voice = (hz) => {
        const hum = new OscillatorNode(context, { type: 'sawtooth', frequency: hz });
        const swell = new OscillatorNode(context, { frequency: 3 });
        const depth = new GainNode(context, { gain: 0.3 });
        const level = new GainNode(context, { gain: 0.3 });
        const out = context.createMediaStreamDestination();
        swell.connect(depth).connect(level.gain);
        hum.connect(level).connect(out);
        hum.start();
        swell.start();
        return out.stream;
      };
      let channel;
      const peer = {
        connectionState: 'connected',
        addTrack() {},
        createDataChannel: () => (channel = { readyState: 'open', send() {}, onmessage: null }),
        createOffer: async () => ({ type: 'offer', sdp: 'offer' }),
        setLocalDescription: async () => {},
        setRemoteDescription: async () => {
          setTimeout(() => {
            const ai = voice(190);
            peer.ontrack?.({ streams: [ai], track: ai.getAudioTracks()[0] });
            const send = (event) => channel.onmessage({ data: JSON.stringify(event) });
            send({ type: 'session.started' });
            const lines = [
              ['ai', 'Kumusta! Did you have a good weekend?'],
              ['you', 'Oo! I went to the palengke with my kaibigan.'],
              ['ai', 'Ang saya! What did you buy? Masarap ba ang food there?'],
              ['you', 'Masarap! Magkano ang mangga… mura lang.'],
            ];
            for (const [who, text] of lines) send({ type: who === 'ai' ? 'session.output_transcript.delta' : 'session.input_transcript.delta', delta: `${text} ` });
            send({ type: 'session.usage.updated', usage: { seconds: 94 } });
          }, 50);
        },
        close() {},
      };
      defaultTalkDeps.callSupported = () => true;
      defaultTalkDeps.call = {
        fetch: async () => new Response(JSON.stringify({ session: { id: 'live_1' }, transport: { type: 'webrtc', sdp: 'answer' } }), { status: 201 }),
        getMicrophone: async () => voice(140),
        createPeer: () => peer,
        createSpeaker: () => ({ srcObject: null, play: async () => {} }),
      };
    });
    await page.click('.chat-btn');
    await page.waitForSelector('.bubble');
    await page.waitForTimeout(600);
  },
  // The About page (about.html), at /about as GitHub Pages serves it: the whole page, with reduced motion so its
  // drill card rests on its front.
  about: async (page) => {
    await page.goto(new URL('about', url).href);
    await page.waitForSelector('.about-say-list .audio-btn');
    await page.evaluate(() => Promise.all([...document.images].map((i) => ((i.loading = 'eager'), i.decode().catch(() => {})))));
  },
  // Speak judging a recording of "Walang anuman" rather than the microphone, with the real speech model: the About
  // page's coach, on it said the English way and on the app's own clip (scripts/about-shots.mjs).
  'coach-wrong': (page) => coachTake(page, 'Walang anuman', 'src/about/walang-anuman-english.mp3'),
  'coach-right': (page) => coachTake(page, 'Walang anuman', 'public/audio/walang-anuman-24546d53.mp3'),
  // A new learner's first Study: the topic's introduction, then the first word's.
  'first-study': (page) => page.click('.hub-btn.big:not(.chat-btn)'),
  // A new word's quiz answered wrong: the answer and its memory hook, with Next still in reach.
  'first-study-wrong': async (page) => {
    await page.click('.hub-btn.big:not(.chat-btn)');
    await answerWrong(page);
  },
  'first-study-next': async (page) => {
    await page.click('.hub-btn.big:not(.chat-btn)');
    await page.click('.panel .btn.big');
  },
  // Drills and Chat before there are words for them: a message in the middle, as Study's are.
  'first-drills': (page) => page.click('.drills-btn'),
  'first-chat': async (page) => {
    await page.evaluate(async () => (await import('/src/openai.ts')).setApiKey('sk-proj-screenshotsonly0123456789'));
    await page.click('.chat-btn');
  },
};

const args = process.argv.slice(2);
const options = args.filter((a) => a.startsWith('--'));
const [outDir, ...wanted] = args.filter((a) => !a.startsWith('--'));
const sizes = options.filter((o) => o.startsWith('--size=')).map((o) => o.slice('--size='.length));
for (const size of sizes) if (!SIZES.some((s) => s.name === size)) throw new Error(`No size called "${size}"`);
const seasoned = options.includes('--seasoned');
for (const option of options) if (option !== '--seasoned' && !option.startsWith('--size=')) throw new Error(`No option called "${option}"`);
if (!outDir) {
  console.error(`Usage: npm run screenshots -- <out-dir> [--size=<${SIZES.map((s) => s.name).join(' | ')}> ...] [--seasoned] [${Object.keys(SCREENS).join(' | ')} ...]`);
  process.exit(1);
}
// Home always, for REVIEW.md's check that it fits one screen.
const names = wanted.length ? [...new Set(['home', ...wanted])] : Object.keys(SCREENS);
for (const name of names) if (!SCREENS[name]) throw new Error(`No screen called "${name}"`);
await mkdir(outDir, { recursive: true });

const server = await createServer({ logLevel: 'error', server: { port: 0 } });
await server.listen();
const url = server.resolvedUrls.local[0];
// Playwright's own Chromium: `npx playwright install chromium` once, if it isn't installed.
const browser = await chromium.launch();

try {
  for (const size of SIZES.filter((s) => !sizes.length || sizes.includes(s.name))) {
    const context = await browser.newContext({
      viewport: { width: size.width, height: size.height },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      reducedMotion: 'reduce',
    });
    // Seeded, so the same questions come up before and after a change.
    await context.addInitScript(() => {
      let seed = 42;
      Math.random = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
    });
    for (const name of names) {
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: size.top, bottom: size.bottom, left: 0, right: 0 } });
      await seed(page, name.startsWith('first-') ? 0 : seasoned ? 'seasoned' : 12);
      try {
        await SCREENS[name](page);
      } catch (e) {
        // One screen out of reach (a flow written for another learner) leaves the rest to be taken.
        console.log(`COULDN'T REACH: ${name} at ${size.name}: ${e.message.split('\n')[0]}`);
        process.exitCode = 1;
        await page.close();
        await context.clearPermissions();
        continue;
      }
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(outDir, `${name}-${size.name}.png`), fullPage: true });
      const { scroll, wide } = await page.evaluate(() => ({
        scroll: document.documentElement.scrollHeight,
        wide: document.documentElement.scrollWidth > innerWidth,
      }));
      if (name === 'home') console.log(`Home at ${size.name}: scroll height ${scroll} (screen ${size.height})`);
      // A few pixels over means a screen that should fit but can be dragged.
      else if (scroll > size.height) console.log(`${name} at ${size.name} scrolls by ${scroll - size.height}px`);
      if (wide) console.log(`SIDEWAYS SCROLL: ${name} at ${size.name}`);
      await page.close();
      // The microphone allowed for the speaking screens is theirs only.
      await context.clearPermissions();
    }
    await context.close();
  }
} finally {
  await browser.close();
  await server.close();
}

/** Drills with a pattern still being learned, asking only `mode`, moved on until the pattern comes up. */
async function drillGuide(page, mode) {
  await page.evaluate(async () => {
    const { load, recordAnswer, save } = await import('/src/store.ts');
    const progress = load(Date.now());
    // The words held for months, so the pattern stands out.
    for (const state of Object.values(progress.cards)) Object.assign(state, { interval: 90, reps: 5, reviewed: Date.now() });
    recordAnswer(progress, 'p-gusto', 'again', Date.now());
    save(progress, { replace: true });
  });
  await page.reload();
  await page.waitForSelector('.home');
  await page.click('.drills-btn');
  await onlyAsk(page, mode);
  for (let i = 0; i < 40 && !(await page.locator('.drill-q').count()); i++) {
    if (!(await page.locator('.feedback').count())) {
      // A settled word is typed, so ask for its choices.
      if (await page.locator('.meaning-input').count()) await page.click('text=Show choices');
      await page.locator('.choice').first().click();
    }
    await page.click('button:has-text("Next")');
  }
}

/** In a drill round, ask only `mode` from the next question on. */
async function onlyAsk(page, mode) {
  await page.click('.filter-toggle');
  for (const other of ['listen', 'read', 'recall', 'speak']) {
    const chip = page.locator(`#drill-scope [data-mode="${other}"]`);
    if (other !== mode && (await chip.getAttribute('aria-pressed')) === 'true' && (await chip.isEnabled())) await chip.click();
  }
  await page.click('.filter-toggle');
}

/**
 * Drills asking only Recall, with a few words that have pictures met, moved on until one is asked from its picture.
 * With `answered`, its Tagalog then picked.
 */
async function pictureRecall(page, answered = false) {
  await page.evaluate(async () => {
    const { load, recordAnswer, save } = await import('/src/store.ts');
    const progress = load(Date.now());
    for (const id of ['kape', 'tubig', 'isda', 'saging', 'pula', 'bahay']) recordAnswer(progress, id, 'good', Date.now() - 3 * 86_400_000);
    save(progress, { replace: true });
  });
  await page.reload();
  await page.waitForSelector('.home');
  await page.click('.drills-btn');
  await onlyAsk(page, 'recall');
  for (let i = 0; i < 60 && !(await page.locator('.prompt-picture').count()); i++) {
    // A settled word is typed, so ask for its choices.
    if (await page.locator('.meaning-input').count()) await page.click('text=Show choices');
    // Answered right, as a missed card comes straight back (noteDrillRepeat) and would hold the others off.
    await pickRecallAnswer(page);
    // A right answer moves on by itself, perhaps before Next is pressed.
    await page.click('button:has-text("Next")', { timeout: 1000 }).catch(() => {});
  }
  if (!(await page.locator('.prompt-picture').count())) throw new Error('No question was asked from a picture');
  if (answered) await pickRecallAnswer(page);
}

/** Pick the right Tagalog for the recall question on screen (not one it only starts, as "Salamat" does "Salamat po"). */
async function pickRecallAnswer(page) {
  const tl = await page.evaluate(recallAnswer);
  const choices = page.locator('.choice');
  const at = (await choices.allInnerTexts()).findIndex((t) => t.trim() === tl);
  if (at < 0) throw new Error(`"${tl}" isn't one of the choices`);
  await choices.nth(at).click();
}

/** In the page: the Tagalog a recall question on screen asks for, from its English or its picture. */
async function recallAnswer() {
  const { VOCAB } = await import('/src/deck.ts');
  const en = document.querySelector('.prompt-en')?.textContent ?? document.querySelector('.prompt-picture').getAttribute('aria-label');
  return VOCAB.find((c) => c.en === en).tl;
}

/** Nothing due for `hours`, and today's new cards in. */
async function caughtUp(page, hours) {
  await page.evaluate(async (hours) => {
    const { load, save } = await import('/src/store.ts');
    const progress = load(Date.now());
    for (const state of Object.values(progress.cards)) state.due = Date.now() + hours * 3_600_000;
    progress.today.newCount = progress.settings.dailyNew;
    save(progress, { replace: true });
  }, hours);
  await page.reload();
  await page.waitForSelector('.home');
}

/** Drills, asking only Speak. */
async function drillOnlySpeak(page) {
  await page.click('.drills-btn');
  await page.click('.filter-toggle');
  for (const mode of ['listen', 'read', 'recall']) await page.click(`#drill-scope [data-mode="${mode}"]`);
  await page.click('.filter-toggle');
}

/**
 * A spoken attempt's results, dragged along `selector` from end to end. Says if anything on the screen moved on the
 * way, as each sound's panel should take the same room, and how many of the sounds the drag opened.
 */
async function scrubAlong(page, name, selector) {
  await SCREENS['speak-result'](page);
  const box = await page.locator(selector).boundingBox();
  const y = box.y + box.height / 2;
  const where = () =>
    page.evaluate(() => ({
      open: [...document.querySelectorAll('.ribbon-mark')].findIndex((m) => m.classList.contains('selected')),
      at: Object.fromEntries(
        ['.word-scrub', '.ribbon', '.sound-detail', '.detail-page.open .sound-chart', '.word-actions', '.result-actions'].map((sel) => {
          const r = document.querySelector(sel)?.getBoundingClientRect();
          return [sel, r ? `${Math.round(r.top)}+${Math.round(r.height)}` : 'none'];
        }),
      ),
    }));
  const first = await where();
  const moved = new Set();
  const opened = new Set();
  let left = false;
  await page.mouse.move(box.x + 4, y);
  await page.mouse.down();
  for (let i = 1; i <= 20; i++) {
    await page.mouse.move(box.x + 4 + ((box.width - 8) * i) / 20, y);
    const now = await where();
    if (now.open !== first.open) left = true;
    if (left) opened.add(now.open);
    for (const [sel, at] of Object.entries(now.at)) if (at !== first.at[sel]) moved.add(sel);
  }
  await page.mouse.up();
  const width = page.viewportSize().width;
  const marks = await page.locator('.ribbon-mark').count();
  // Counting the sound open before the drag only if the drag came back to it.
  console.log(`${name} at ${width} wide: opened ${opened.size} of ${marks} sounds`);
  if (moved.size) console.log(`${name} at ${width} wide: ${[...moved].join(', ')} moved between sounds`);
}

/** Drills, asking only Listen on words settled in Study, saying the meaning into the box. */
async function sayMeaning(page) {
  await typedOnly(page, 'listen');
  await page.click('.meaning-mic');
  await page.waitForTimeout(3200);
}

/**
 * Drills, asking only `mode` (Listen or Recall) on words settled in Study, so the answer is typed, with a key for
 * OpenAI (which never answers here) and a stand-in microphone, so the box offers to hear it said. The microphone
 * gives sound a moment after it's tapped, unless `live` is false.
 */
async function typedOnly(page, mode, live = true) {
  await page.route('https://api.openai.com/**', () => {});
  await page.evaluate(async () => {
    const { load, recordAnswer, save } = await import('/src/store.ts');
    const { cardKey } = await import('/src/deck.ts');
    const progress = load(Date.now());
    // Two good answers a day apart settle each word, each way it's typed (settled in session.ts).
    for (const id of Object.keys(progress.cards)) {
      for (const way of ['listen', 'recall']) recordAnswer(progress, cardKey(id, way), 'good', Date.now() - 3 * 86_400_000);
      for (const key of [id, cardKey(id, 'listen'), cardKey(id, 'recall')]) recordAnswer(progress, key, 'good', Date.now() - 2 * 86_400_000);
    }
    save(progress, { replace: true });
    (await import('/src/openai.ts')).setApiKey('sk-proj-screenshotsonly0123456789');
  });
  await page.reload();
  await page.waitForSelector('.home');
  await page.evaluate(async (live) => {
    const { defaultDeps } = await import('/src/screens/speak.ts');
    // A voice that rises and falls, a dozen blocks a second as the recorder gives them, until it's stopped.
    defaultDeps.recordingSupported = () => true;
    defaultDeps.microphoneAllowed = () => true;
    defaultDeps.record = ({ onLevel, onListening } = {}) => {
      if (!live) return { audio: new Promise(() => {}), stop() {}, cancel() {} };
      let finish = () => {};
      const audio = new Promise((resolve) => (finish = () => resolve({ samples: new Float32Array(16000), speech: true })));
      let n = 0;
      const timer = setInterval(() => {
        n++;
        if (n === 2) onListening?.();
        // Four parts to each block, as the recorder gives them; the block counts as speech at its speech level (0.02
        // RMS, as onLevel reports it), so the room and the pauses draw nothing.
        const parts = [0, 1, 2, 3].map((p) => {
          const t = n + p / 4;
          return n < 6 ? 0.02 : Math.abs(Math.sin(t / 2.3)) * (0.35 + 0.6 * Math.abs(Math.sin(t / 7))) * (0.8 + 0.2 * Math.sin(t * 7));
        });
        const level = Math.sqrt(parts.reduce((a, v) => a + v * v, 0) / 4);
        onLevel?.(level, level > 0.16, parts);
      }, 85);
      const end = () => {
        clearInterval(timer);
        finish();
      };
      return { audio, stop: end, cancel: end };
    };
  }, live);
  await page.click('.drills-btn');
  await onlyAsk(page, mode);
}

/**
 * Speak, with the real speech model, hearing `file` (an MP3) said for `word`. Any other card Speak asks first is said
 * with its own clip, so it passes and moves on rather than coming straight back.
 */
async function coachTake(page, word, file) {
  await speakOnly(page);
  const mp3 = (await readFile(file)).toString('base64');
  await page.evaluate(async ([mp3, word]) => {
    const { clipUrl } = await import('/src/speech.ts');
    const { VOCAB } = await import('/src/deck.ts');
    const decoder = new AudioContext();
    /** An MP3 as the recorder gives a take: mono at 16 kHz. */
    const samplesOf = async (bytes) => {
      const decoded = await decoder.decodeAudioData(bytes);
      const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
      const source = new AudioBufferSourceNode(offline, { buffer: decoded });
      source.connect(offline.destination);
      source.start();
      return (await offline.startRendering()).getChannelData(0);
    };
    const take = Uint8Array.from(atob(mp3), (c) => c.charCodeAt(0)).buffer;
    const { defaultDeps } = await import('/src/screens/speak.ts');
    defaultDeps.warmRecorder = () => null;
    defaultDeps.record = ({ onListening } = {}) => {
      setTimeout(() => onListening?.());
      const tl = document.querySelector('.prompt .tl').textContent.trim();
      // Found in the deck, as a clip is filed under what the card says (its `say`), which can differ from what it shows.
      const card = VOCAB.find((c) => c.tl === tl);
      const url = card && clipUrl(card);
      if (tl !== word && !url) throw new Error(`No clip to say "${tl}" with`);
      const bytes = tl === word ? Promise.resolve(take.slice(0)) : fetch(url).then((r) => r.arrayBuffer());
      return { audio: bytes.then(samplesOf).then((samples) => ({ samples, speech: true })), stop() {}, cancel() {} };
    };
  }, [mp3, word]);
  for (let tries = 0; (await page.locator('.prompt .tl').first().innerText()).trim() !== word; tries++) {
    if (tries === 30) throw new Error(`Speak never asked for "${word}"`);
    await page.click('.speak .btn.mic');
    await page.waitForSelector('.sound-results');
    await page.click('.result-actions .btn');
    await page.waitForSelector('.speak.ready');
  }
  await page.click('.speak .btn.mic');
  await page.waitForSelector('.sound-results');
}

/** Drills, asking only Speak, ready to listen. */
async function speakOnly(page) {
  const { MODEL_URL } = await page.evaluate(() => import('/src/model-cache.ts'));
  if (!model) {
    if (!existsSync(MODEL_FILE)) {
      console.log('Downloading the speech model once…');
      const response = await fetch(MODEL_URL);
      if (!response.ok) throw new Error(`Couldn't download the speech model: ${response.status}`);
      await mkdir(dirname(MODEL_FILE), { recursive: true });
      // Kept only once it's all here, so a download cut short is tried again next time.
      await writeFile(`${MODEL_FILE}.part`, Buffer.from(await response.arrayBuffer()));
      await rename(`${MODEL_FILE}.part`, MODEL_FILE);
    }
    model = await readFile(MODEL_FILE);
  }
  await page.route(MODEL_URL, (route) => route.fulfill({ body: model, contentType: 'application/octet-stream' }));
  await page.context().grantPermissions(['microphone']);
  // Headless Chromium has no microphone: a quiet hum stands in for the room.
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      const hum = new OscillatorNode(context, { frequency: 120 });
      const level = new GainNode(context, { gain: 0.01 });
      const out = context.createMediaStreamDestination();
      hum.connect(level).connect(out);
      hum.start();
      return out.stream;
    };
  });
  await drillOnlySpeak(page);
  await page.click('.speak .btn.primary');
  await page.waitForSelector('.speak.ready', { timeout: 60_000 });
}

/**
 * Back after days away: 150 more words met nine days ago and every card due, then Home. With `setDone`, the day's
 * set is already done (its cards answered and no longer due), and the rest wait for the next.
 */
async function backlog(page, setDone = false) {
  await page.evaluate(async (setDone) => {
    const { load, recordAnswer, save } = await import('/src/store.ts');
    const { LEARN_ORDER } = await import('/src/deck.ts');
    const progress = load(Date.now());
    for (const id of LEARN_ORDER.slice(0, 150)) recordAnswer(progress, id, 'good', Date.now() - 9 * 86_400_000);
    for (const state of Object.values(progress.cards)) state.due = Date.now() - 86_400_000;
    progress.today.newCount = progress.settings.dailyNew;
    if (setDone) {
      const set = Object.keys(progress.cards).slice(0, 99);
      for (const key of set) progress.cards[key].due = Date.now() + 86_400_000;
      progress.today.set = set;
    }
    save(progress, { replace: true });
  }, setDone);
  await page.reload();
}

/**
 * A learner who has met `words` words, built and saved by the app's own code, then Home. A `seasoned` learner started
 * four months ago and has kept up since: 160 cards met a few a day, each reviewed whenever it came due, now and then
 * forgotten, so their memory spans just met to long-term.
 */
async function seed(page, words) {
  await page.goto(url);
  await page.evaluate(async (words) => {
    // Nothing left by an earlier screen at this size (a key saved by settings-key).
    localStorage.clear();
    // Only drills-mic has the speech model; the others are drawn without it.
    const { CACHE } = await import('/src/model-cache.ts');
    await caches.delete(CACHE);
    const { emptyProgress, recordAnswer, save } = await import('/src/store.ts');
    const { LEARN_ORDER } = await import('/src/deck.ts');
    const now = Date.now();
    const progress = emptyProgress(now - (words === 'seasoned' ? 120 : 3) * 86_400_000);
    Object.assign(progress.settings, { autoplay: false });
    if (words === 'seasoned') {
      const { ALL_CARDS, cardKey, studyWays } = await import('/src/deck.ts');
      const day = 86_400_000;
      let seed = 7;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      LEARN_ORDER.slice(0, 160).forEach((id, i) => {
        const card = ALL_CARDS.find((c) => c.id === id);
        studyWays(card).forEach((way, w) => {
          const key = cardKey(id, way);
          // Met in learning order a few a day; its other ways start once its reading has settled.
          for (let at = now - (115 - i * 0.7 - w * 2) * day; at < now; ) {
            recordAnswer(progress, key, random() < 0.12 ? 'again' : 'good', at);
            at = Math.max(progress.cards[key].due, at + 600_000) + random() * day * 0.4;
          }
        });
      });
    } else {
      for (const id of LEARN_ORDER.slice(0, words)) recordAnswer(progress, id, 'good', now - 3 * 86_400_000);
    }
    save(progress, { replace: true });
  }, words);
  await page.reload();
  await page.waitForSelector('.home');
}
