// Run: node tests/espeak-data.test.mjs — checks the split eSpeak data (ui/espeak-data.js, lib/piper/espeak-*).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dictName, assemble } from '../ui/espeak-data.js';

const table = JSON.parse(readFileSync(new URL('../lib/piper/espeak-data.json', import.meta.url)));
const core = readFileSync(new URL('../lib/piper/espeak-core.data', import.meta.url));

// The core and the dictionaries cover the package exactly once
const ranges = [...table.core, ...Object.values(table.dicts)].sort((a, b) => a[0] - b[0]);
ranges.forEach(([start], i) => assert.equal(start, i ? ranges[i - 1][1] : 0, `gap or overlap at ${start}`));
assert.equal(ranges.at(-1)[1], table.size);
assert.equal(table.core.reduce((n, [start, end]) => n + end - start, 0), core.length);

// The eSpeak voice of every catalog voice, from its .onnx.json; each needs its own dictionary (and
// often English, which the core has), traced by running the phonemizer on the full package
const VOICES = 'af ar bg bn ca cmn cs cy da de el en-gb-x-rp en-us es es-419 et eu fa fi fr gu he hi hu hy id is it ja ka kk kn ko ku lb lt lv ml mr nb ne nl pl pt pt-br ro ru si sk sl sq sr sv sw ta te th tr uk ur vi';
for (const voice of VOICES.split(' ')) {
  const name = dictName(voice);
  assert.ok(name === 'en_dict' || table.dicts[name], `${voice}: no ${name}`);
}
assert.equal(dictName('nb'), 'no_dict');
assert.equal(dictName('pt-br'), 'pt_dict');
assert.ok(!table.dicts.en_dict, 'English is bundled');

// Core bytes and dictionaries land at their offsets; the rest stays zeros
const out = new Uint8Array(assemble({ size: 10, core: [[0, 2], [6, 8]] }, Uint8Array.of(1, 2, 3, 4), [[3, Uint8Array.of(9, 9)]]));
assert.deepEqual([...out], [1, 2, 0, 9, 9, 0, 3, 4, 0, 0]);
console.log('espeak data ok');
