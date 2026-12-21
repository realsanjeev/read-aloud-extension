// Run: node tests/content.test.mjs — checks markdown cleanup and mini-player speed steps in scripts/content.js.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
const win = { addEventListener: noop };
const ctx = vm.createContext({ window: win, chrome: { runtime: { onMessage: { addListener: noop } } }, console });
// The script's functions sit inside its run-once guard: lift them out to the context
const src = readFileSync(new URL('../scripts/content.js', import.meta.url), 'utf8');
vm.runInContext(src + '\n;globalThis.stripMarkdown = stripMarkdown; globalThis.cycleSpeed = cycleSpeed;', ctx);
const { stripMarkdown, cycleSpeed } = ctx;

assert.equal(stripMarkdown('# Title\n\nSee ![logo](a.png) the [docs](https://x.y) now.'), 'Title\n\nSee  the docs now.');
assert.equal(stripMarkdown('Use `npm install` and my_var_name, if x > 5.'), 'Use npm install and my_var_name, if x > 5.');
assert.equal(stripMarkdown('Some **bold**, *italic* and __under__ text.'), 'Some bold, italic and under text.');
// Paragraph breaks are any run of newlines to the player
assert.equal(stripMarkdown('> quoted\n\n* * *\n\n```js\ncode();\n```\nEnd.').replace(/\n+/g, '\n'), 'quoted\nEnd.');
assert.equal(stripMarkdown('- item one\n* item two'), '- item one\n* item two');   // list markers stay

assert.equal(cycleSpeed(0.9, -1), 0.75);  // slider value between presets: steps the right way
assert.equal(cycleSpeed(2.2, 1), 2.5);
assert.equal(cycleSpeed(1, 1), 1.25);
assert.equal(cycleSpeed(3, 1), 3);        // clamped at the ends
assert.equal(cycleSpeed(0.5, -1), 0.5);
console.log('content ok');
