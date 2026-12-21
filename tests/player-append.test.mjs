// Run: node tests/player-append.test.mjs — checks reading text that is still loading (ui/offscreen.js).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
const spoken = [];
let utterance = null;
let state = null; // the player's last update
const win = {
  speechSynthesis: { getVoices: () => [{}], addEventListener: noop, cancel: noop, speak: (u) => spoken.push((utterance = u).text) },
  addEventListener: noop,
};
win.parent = win;
const piper = { setProgressHandler: noop, stop: noop, isNaturalVoice: () => false };
const chrome = { runtime: { onMessage: { addListener: noop }, sendMessage: (msg) => ((state = msg.state ?? state), Promise.resolve()) } };
const ctx = vm.createContext({ window: win, chrome, piper, DEFAULTS: {}, Intl, setTimeout, clearTimeout, console, SpeechSynthesisUtterance: function (text) { this.text = text; } });
vm.runInContext(readFileSync(new URL('../ui/offscreen.js', import.meta.url), 'utf8').replace(/^import .*$/gm, ''), ctx);
const { load, append } = ctx;
await new Promise(r => setTimeout(r)); // voices "loaded"
// As browsers do: onend gets the utterance's event
const finishSentence = () => utterance.onend({ type: 'end', charIndex: 0 });

// Plain reading moves sentence to sentence
load({ text: 'One. Two. Three.', tabId: 1, autoPlay: true });
finishSentence();
finishSentence();
assert.deepEqual(spoken, ['One.', 'Two.', 'Three.']);
finishSentence();
assert.ok(state.finished && !state.isPlaying);

// Speaks what's loaded, waits at its end, and goes on when more arrives
spoken.length = 0;
load({ text: 'A. B.', tabId: 1, loading: true, autoPlay: true });
finishSentence();
finishSentence();
assert.deepEqual(spoken, ['A.', 'B.']);
assert.ok(state.isPlaying && !state.finished, 'waits at the end while loading');
append({ text: 'C.', tabId: 2, loading: true }); // another tab's text: ignored
append({ text: 'C.', tabId: 1, loading: true });
assert.deepEqual(spoken, ['A.', 'B.', 'C.']);
assert.deepEqual([...state.appended.lineBreaks], [2]); // the appended text starts a paragraph
append({ text: 'D.', tabId: 1, loading: true }); // arrives while C. is spoken: no jump
assert.deepEqual(spoken, ['A.', 'B.', 'C.']);
finishSentence();
finishSentence();
assert.deepEqual(spoken, ['A.', 'B.', 'C.', 'D.']);
append({ text: '', tabId: 1, loading: false }); // the last of it: finished now
assert.ok(state.finished && !state.isPlaying);
assert.equal(spoken.length, 4);

// A resumed position past the loaded text waits for it
spoken.length = 0;
load({ text: 'A.', index: 3, tabId: 1, loading: true, autoPlay: true });
assert.deepEqual(spoken, []);
append({ text: 'B.\nC. D.', tabId: 1, loading: true });
assert.deepEqual(spoken, ['D.']);
assert.equal(state.currentIndex, 3);

// ... and one the whole text never reaches resumes at its last sentence
spoken.length = 0;
load({ text: 'A.', index: 9, tabId: 1, loading: true, autoPlay: true });
append({ text: 'B.', tabId: 1, loading: false });
assert.deepEqual(spoken, ['B.']);
console.log('player append ok');
