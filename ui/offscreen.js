// offscreen.js - Text-to-Speech engine.
// Chrome: runs in an offscreen document, where chrome.runtime is the only extension API
// (no chrome.storage), so persistence goes through the background via messages.
// Firefox: runs in a hidden iframe inside the background page (no offscreen API).
// Both receive commands from the background as runtime messages flagged _forwarded.
import * as piper from './piper.js';
import { DEFAULTS } from './utils.js';

const playerState = {
    sentences: [],
    lineBreaks: [],
    currentIndex: 0,
    isPlaying: false,
    isPaused: false,
    finished: false, // reached the end; the background continues on the next page
    loading: false,  // more text is coming (a PDF still being extracted): the end of the text is a wait, not the end
    tabId: null,
    tabUrl: null,  // stored at INIT so savePosition() doesn't need chrome.tabs
    settings: { ...DEFAULTS }, // the background sends the saved ones with INIT
    utterance: null,
    voiceStatus: '', // natural voice download progress / errors, shown by the popup and PDF viewer
};

let errorRetryCount = 0;
let speakTimer = null; // pending deferred speak (Firefox gaps, error retries); cleared by cancelSpeech()

// In Firefox this page is an iframe inside the background page; on Chrome it's standalone.
const isFirefox = (window.parent !== window);

// Firefox-specific timing constants (ms)
const FIREFOX_POST_CANCEL_DELAY = 50;     // delay after cancel() before speak()
const FIREFOX_INTER_UTTERANCE_DELAY = 80;  // gap between consecutive sentences
const FIREFOX_ERROR_RETRY_DELAY = 350;     // retry delay after TTS error

function setVoiceStatus(text, extra = {}) {
    playerState.voiceStatus = text;
    sendUpdate(null, extra);
}

const voiceLabel = (id) => piper.naturalVoice(id)?.label || id;

piper.setProgressHandler((id, pct) => {
    const label = voiceLabel(id);
    setVoiceStatus(pct < 0 ? `Downloading ${label} voice…` : pct < 100 ? `Downloading ${label} voice: ${pct}%` : `Preparing ${label} voice…`);
});

// Runs here, not in the popup, so closing the popup doesn't stop it
function downloadVoice(id) {
    setVoiceStatus(`Downloading ${voiceLabel(id)} voice…`);
    piper.download(id).then(
        () => setVoiceStatus('', { voiceReady: id, voiceReadyName: piper.naturalVoice(id).name }),
        (e) => setVoiceStatus(`Couldn't download the ${voiceLabel(id)} voice: ${e.message}. Check your connection and try again.`),
    );
}

// getVoices() is empty until the engine has loaded; wait once for voiceschanged
// (capped, since some engines never fire it) so the selected voice is applied.
let voicesLoaded = false;
const voicesReady = new Promise((resolve) => {
    if (window.speechSynthesis.getVoices().length > 0) return resolve();
    window.speechSynthesis.addEventListener('voiceschanged', resolve, { once: true });
    setTimeout(resolve, 3000);
}).then(() => { voicesLoaded = true; });

function speakLater(delay) {
    clearTimeout(speakTimer);
    speakTimer = setTimeout(speakCurrentSentence, delay);
}

/** Silences any speech and pending deferred speak; detached handlers keep cancel() from firing them. */
function cancelSpeech() {
    clearTimeout(speakTimer);
    if (playerState.utterance) Object.assign(playerState.utterance, { onstart: null, onend: null, onerror: null, onboundary: null });
    window.speechSynthesis.cancel();
    piper.stop();
}

// Commands from the background. A handler returning a promise is answered when it settles.
const handlers = {
    INIT: (msg) => load(msg),
    APPEND: (msg) => append(msg),
    JUMP: (msg) => playerState.sentences.length && load({ index: msg.index, autoPlay: true }),
    TOGGLE_PLAY: () => (isSpeaking() ? pause() : play()),
    PAUSE: () => (isSpeaking() ? pause() : playerState.isPaused && play()),
    STOP: () => {
        playerState.finished = false; // stopped: don't continue on the next page
        return stop();
    },
    NEXT: () => goTo(playerState.currentIndex + 1),
    PREV: () => goTo(playerState.currentIndex - 1),
    NEXT_PARA: () => goTo(paragraphStart(+1)),
    PREV_PARA: () => goTo(paragraphStart(-1)),
    UPDATE_SETTINGS: (msg) => updateSettings(msg.settings),
    DOWNLOAD_VOICE: (msg) => downloadVoice(msg.voice),
    TEST: (msg) => testVoice(msg),
    UNLOAD: async () => { // the tab being read closed or navigated away
        await stop();
        Object.assign(playerState, { tabId: null, tabUrl: null, sentences: [], lineBreaks: [], loading: false });
        sendUpdate(null, { fullPayload: true });
    },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // Only commands proxied by the background, not the popup's broadcasts
    if (!msg._forwarded) return;
    if (msg.type === 'GET_STATE') {
        sendUpdate(sendResponse);
        return true;
    }
    const handler = handlers[msg.type];
    if (!handler) return;
    Promise.resolve(handler(msg)).then(() => sendResponse({ status: 'ok' }));
    return true;
});

const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });

// Online voices (notably Google's in Chrome) cut off around 15s and never fire onend,
// which stalls playback, so long sentences are split at a clause boundary or space.
const MAX_CHUNK = 200;
function splitLong(s) {
    const out = [];
    while (s.length > MAX_CHUNK) {
        const head = s.slice(0, MAX_CHUNK);
        let cut = Math.max(head.lastIndexOf(', '), head.lastIndexOf('; '), head.lastIndexOf(': ')) + 1;
        if (cut < MAX_CHUNK / 2) cut = head.lastIndexOf(' ');
        if (cut <= 0) cut = MAX_CHUNK;
        out.push(s.slice(0, cut).trim());
        s = s.slice(cut).trim();
    }
    if (s) out.push(s);
    return out;
}

/**
 * Splits text into speakable sentences; lineBreaks holds the sentence index starting each paragraph.
 */
function tokenizeSentences(text) {
    const sentences = [];
    const lineBreaks = [];
    if (!text) return { sentences, lineBreaks };

    for (const line of text.split(/\n+/)) {
        const trimmedLine = line.trim();
        if (!trimmedLine) continue;
        if (sentences.length > 0) lineBreaks.push(sentences.length);
        for (const { segment } of segmenter.segment(trimmedLine)) {
            const s = segment.trim();
            if (s) sentences.push(...splitLong(s));
        }
    }
    return { sentences, lineBreaks };
}

const isSpeaking = () => playerState.isPlaying && !playerState.isPaused;

/** New text (with `text`), or a jump within the loaded one. */
function load({ text, index = 0, settings, autoPlay = false, tabId = null, tabUrl = null, loading = false }) {
    cancelSpeech();
    if (text) {
        Object.assign(playerState, { tabId, tabUrl, loading }, tokenizeSentences(text));
    }
    if (settings) Object.assign(playerState.settings, settings);
    // Still loading: a saved position past the text so far waits there for it (see append())
    playerState.currentIndex = Math.max(0, playerState.loading ? index : Math.min(index, playerState.sentences.length - 1));
    Object.assign(playerState, { isPlaying: autoPlay, isPaused: false, finished: false });
    // New text must reach the popup / PDF viewer even when playback starts right away
    sendUpdate(null, { fullPayload: !!text });
    if (autoPlay) speakCurrentSentence();
}

/** More of the text being read: whole paragraphs. loading: false once it's the last of it. */
function append({ text, tabId, loading }) {
    if (tabId !== playerState.tabId) return; // another tab took the player since
    const start = playerState.sentences.length;
    const waiting = isSpeaking() && playerState.currentIndex >= start; // spoke everything there was
    const added = tokenizeSentences(text);
    const lineBreaks = added.lineBreaks.map(b => b + start);
    if (start && added.sentences.length) lineBreaks.unshift(start); // the text continues with a new paragraph
    playerState.sentences.push(...added.sentences);
    playerState.lineBreaks.push(...lineBreaks);
    playerState.loading = loading;
    // A resumed position the whole text doesn't reach (the PDF changed): its last sentence, as load() does
    if (!loading && playerState.currentIndex > playerState.sentences.length) playerState.currentIndex = Math.max(0, playerState.sentences.length - 1);
    // Only the new part goes out: the UI pages add it to what they show
    sendUpdate(null, { appended: { sentences: added.sentences, lineBreaks } });
    if (waiting) speakNext();
}

// Only changed keys arrive. Speech can't change mid-utterance, so the sentence restarts with them.
function updateSettings(newSettings) {
    Object.assign(playerState.settings, newSettings);
    sendUpdate();
    if (isSpeaking()) speakCurrentSentence();
}

function play() {
    if (playerState.sentences.length === 0) return;
    Object.assign(playerState, { isPlaying: true, isPaused: false, finished: false });
    sendUpdate();
    speakCurrentSentence();
}

function pause() {
    savePosition();
    Object.assign(playerState, { isPlaying: false, isPaused: true });
    cancelSpeech();
    sendUpdate();
}

async function stop() {
    const saved = savePosition();
    Object.assign(playerState, { isPlaying: false, isPaused: false, currentIndex: 0 });
    cancelSpeech();
    sendUpdate();
    await saved;
}

/** The next / previous paragraph's first sentence; with one paragraph, the next / previous sentence. */
function paragraphStart(direction) {
    const { lineBreaks, currentIndex: i, sentences } = playerState;
    if (!lineBreaks.length) return i + direction;
    return direction > 0 ? lineBreaks.find(b => b > i) ?? sentences.length - 1 : lineBreaks.findLast(b => b < i) ?? 0;
}

/** Move to a sentence (kept within the text), speaking it if playing. */
function goTo(index) {
    index = Math.max(0, Math.min(index, playerState.sentences.length - 1));
    if (index === playerState.currentIndex) return;
    playerState.currentIndex = index;
    sendUpdate();
    if (playerState.isPlaying) speakCurrentSentence();
}

/** An utterance with the given settings, on the named voice if the browser has it. */
function makeUtterance(text, { voiceName, rate, pitch, volume }) {
    const utter = new SpeechSynthesisUtterance(text);
    Object.assign(utter, { rate, pitch, volume });
    const voice = window.speechSynthesis.getVoices().find(v => v.name === voiceName);
    if (voice) utter.voice = voice;
    playerState.utterance = utter;
    return utter;
}

// Firefox garbles audio when speak() follows cancel() at once. Through speakTimer, so a
// pause/stop/skip in the gap cancels it.
function speakUtterance(utter) {
    if (isFirefox) speakTimer = setTimeout(() => window.speechSynthesis.speak(utter), FIREFOX_POST_CANCEL_DELAY);
    else window.speechSynthesis.speak(utter);
}

function speakCurrentSentence() {
    cancelSpeech();
    if (!playerState.isPlaying) return;

    if (playerState.currentIndex >= playerState.sentences.length) {
        if (!playerState.loading) playerState.isPlaying = false; // loading: append() goes on from here
        sendUpdate();
        return;
    }

    const text = playerState.sentences[playerState.currentIndex];
    if (piper.isNaturalVoice(playerState.settings.voiceName)) return speakNatural(text);

    if (!voicesLoaded) return voicesReady.then(speakCurrentSentence);

    const utter = makeUtterance(text, playerState.settings);
    if (playerState.settings.highlightMode === 'word') {
        utter.onboundary = (event) => {
            if (event.name === 'word' || event.name === 'sentence') {
                sendUpdate(null, { wordBoundary: { charIndex: event.charIndex, sentenceIndex: playerState.currentIndex } });
            }
        };
    }

    utter.onstart = () => {
        errorRetryCount = 0;
        setVoiceStatus(''); // announces the sentence; also clears a natural voice's error after switching voices
    };

    utter.onend = onSentenceEnd;

    utter.onerror = (e) => {
        if (e.error !== 'interrupted' && e.error !== 'canceled') {
            console.error("TTS Error:", e.error);
            if (playerState.isPlaying) {
                errorRetryCount++;
                if (errorRetryCount > 3) {
                    playerState.currentIndex++;
                    errorRetryCount = 0;
                }
                // Firefox's speech engine needs longer recovery time
                speakLater(isFirefox ? FIREFOX_ERROR_RETRY_DELAY : 100);
            }
        }
    };

    speakUtterance(utter);
}

// No parameters: it's an utterance's onend, which passes its event
function onSentenceEnd() {
    if (!isSpeaking()) return;
    playerState.currentIndex++;
    speakNext();
}

/** Goes on at currentIndex: the next sentence, a wait for more text while loading, or the end. */
function speakNext() {
    if (isSpeaking()) {
        if (playerState.currentIndex < playerState.sentences.length) {
            savePosition();
            // Firefox needs a brief gap between utterances to avoid
            // clipped beginnings, audio pops, and skipped sentences
            if (isFirefox) {
                speakLater(FIREFOX_INTER_UTTERANCE_DELAY);
            } else {
                speakCurrentSentence();
            }
        } else if (playerState.loading) {
            sendUpdate(); // stays playing: append() carries on when the next part arrives
        } else {
            // Finished: save index 0 so the popup doesn't resume past the end
            playerState.currentIndex = 0;
            playerState.finished = true;
            stop();
        }
    }
}

// Natural voices have no word boundary events, so only sentences are highlighted.
// The next few sentences are synthesized while this one plays, so there's no gap between them.
const NATURAL_LOOKAHEAD = 5; // ≤ 1,000 characters, about a minute of audio
function speakNatural(text) {
    const settings = playerState.settings;
    piper.speak(text, settings, {
        onstart: () => {
            errorRetryCount = 0;
            setVoiceStatus(''); // announces the sentence
            const i = playerState.currentIndex + 1;
            piper.prefetch(playerState.sentences.slice(i, i + NATURAL_LOOKAHEAD), settings);
        },
        onend: onSentenceEnd,
        // Usually the voice download failed: retrying every sentence would only skip through the page
        onerror: (e) => {
            console.error('Natural voice error:', e);
            playerState.isPlaying = false;
            setVoiceStatus(`Natural voice failed: ${e.message}. Check your connection and press Play.`);
        },
    });
}

function sendUpdate(sendResponse = null, { fullPayload, ...extra } = {}) {
    const state = {
        isPlaying: playerState.isPlaying,
        isPaused: playerState.isPaused,
        finished: playerState.finished,
        currentIndex: playerState.currentIndex,
        totalSentences: playerState.sentences.length,
        loading: playerState.loading,
        tabId: playerState.tabId,
        tabUrl: playerState.tabUrl,
        voiceStatus: playerState.voiceStatus,
        settings: {
            rate: playerState.settings.rate,
            pitch: playerState.settings.pitch,
            volume: playerState.settings.volume
        },
        ...extra
    };

    // The text only goes out when it changed or was asked for: every other update is a
    // sentence tick, broadcast to the popup and relayed to the page's mini-player.
    if (sendResponse || fullPayload) {
        state.sentences = playerState.sentences;
        state.lineBreaks = playerState.lineBreaks;
    }

    if (sendResponse) {
        sendResponse({ type: 'UPDATE_UI', state });
    } else {
        chrome.runtime.sendMessage({ type: 'UPDATE_UI', state }).catch(() => {});
    }
}


// Persisted by the background: chrome.storage doesn't exist in Chrome offscreen documents.
function savePosition() {
    if (!playerState.tabUrl || playerState.sentences.length === 0) return Promise.resolve();
    return chrome.runtime.sendMessage({
        type: 'SAVE_POSITION',
        url: playerState.tabUrl,
        index: playerState.currentIndex
    }).catch((e) => console.warn("Offscreen: savePosition failed:", e.message));
}

const TEST_TEXT = 'This is a test of your selected voice.';

/** msg: the settings to test, from the settings panel, before they're saved. */
function testVoice(msg) {
    const s = playerState.settings;
    const settings = { voiceName: msg.voiceName || s.voiceName, rate: msg.rate ?? s.rate, pitch: msg.pitch ?? s.pitch, volume: msg.volume ?? s.volume };
    const natural = piper.isNaturalVoice(settings.voiceName);
    if (!natural && !voicesLoaded) return voicesReady.then(() => testVoice(msg));

    const wasPlaying = isSpeaking();
    cancelSpeech();
    const after = () => (wasPlaying ? speakCurrentSentence() : sendUpdate());

    if (natural) {
        piper.speak(TEST_TEXT, settings, {
            onstart: () => setVoiceStatus(''),
            onend: after,
            onerror: (e) => {
                after();
                setVoiceStatus(`Natural voice failed: ${e.message}`);
            },
        });
        return;
    }
    // Any pause/skip/stop during the test calls cancelSpeech(), which detaches these handlers
    const utter = makeUtterance(TEST_TEXT, settings);
    utter.onend = utter.onerror = after;
    speakUtterance(utter);
}
