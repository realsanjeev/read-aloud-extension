// Run: node tools/split-espeak-data.mjs path/to/piper_phonemize.data
// Splits eSpeak's data package into what the extension bundles and what it downloads per voice.
// The package (@diffusionstudio/piper-wasm 1.0.0, see lib/piper/NOTICE.md) is 18 MB, almost all of it
// one dictionary per language. Writes:
//   lib/piper/espeak-core.data  every file but the dictionaries, plus English, which many languages
//                               switch to for Latin-script words: the bytes of `core` ranges, in order
//   lib/piper/espeak-data.json  { size, urls, core: [[start, end]], dicts: { name: [start, end, sha256] } }
//   espeak-dicts/<name>         each other dictionary, served from this repository at TAG (not bundled)
// Re-run it when updating piper_phonemize.js / .wasm, with the .data file of the same release, and
// bump TAG: the extension checks every download against the hashes written here.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

const TAG = 'espeak-dicts-v1';
const REPO = 'realsanjeev/read-aloud-extension';
// Tried in order: jsDelivr's CDN, then GitHub itself. Both send CORS headers.
const URLS = [`https://cdn.jsdelivr.net/gh/${REPO}@${TAG}/espeak-dicts/`, `https://raw.githubusercontent.com/${REPO}/${TAG}/espeak-dicts/`];
const ROOT = new URL('../', import.meta.url);
const BUNDLED = new Set(['en_dict']);

const data = readFileSync(process.argv[2]);
// The package's file table, as the Emscripten glue lists it
const files = [...readFileSync(new URL('lib/piper/piper_phonemize.js', ROOT), 'utf8')
  .matchAll(/"filename": *"([^"]+)", *"start": *(\d+), *"end": *(\d+)/g)]
  .map(([, path, start, end]) => ({ name: path.split('/').pop(), start: +start, end: +end }));
if (files.at(-1).end !== data.length) throw new Error('this .data file does not match piper_phonemize.js');

const isDownloaded = (f) => f.name.endsWith('_dict') && !BUNDLED.has(f.name);
const core = [];
for (const f of files.filter(f => !isDownloaded(f))) {
  if (core.at(-1)?.[1] === f.start) core.at(-1)[1] = f.end; // adjacent files: one range
  else core.push([f.start, f.end]);
}

mkdirSync(new URL('espeak-dicts/', ROOT), { recursive: true });
const dicts = {};
for (const f of files.filter(isDownloaded)) {
  const bytes = data.subarray(f.start, f.end);
  writeFileSync(new URL(`espeak-dicts/${f.name}`, ROOT), bytes);
  dicts[f.name] = [f.start, f.end, createHash('sha256').update(bytes).digest('hex')];
}

const coreBytes = Buffer.concat(core.map(([start, end]) => data.subarray(start, end)));
writeFileSync(new URL('lib/piper/espeak-core.data', ROOT), coreBytes);
writeFileSync(new URL('lib/piper/espeak-data.json', ROOT), JSON.stringify({ size: data.length, urls: URLS, core, dicts }) + '\n');
console.log(`espeak-core.data: ${(coreBytes.length / 1e6).toFixed(2)} MB in ${core.length} ranges; ${Object.keys(dicts).length} dictionaries in espeak-dicts/`);
