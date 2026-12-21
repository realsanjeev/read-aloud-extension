// espeak-data.js - eSpeak's pronunciation data, one language at a time.
// The phonemizer's data package is 18 MB, almost all of it one dictionary per language. The
// extension bundles the rest (lib/piper/espeak-core.data, English included) and downloads the
// dictionary a voice needs; tools/split-espeak-data.mjs made the split and its table.

/** eSpeak voice ('en-us', 'pt-br', 'nb') -> its dictionary file. Checked against every catalog voice. */
export const dictName = (voice) => `${voice === 'nb' ? 'no' : voice.split('-')[0]}_dict`;

/**
 * The whole package as piper_phonemize expects it: the core files and the given dictionaries
 * ([start, bytes] pairs) in place. Other dictionaries stay zeros; eSpeak only opens the voice's own
 * and English.
 */
export function assemble({ size, core }, coreBytes, dicts = []) {
  const out = new Uint8Array(size);
  let pos = 0;
  for (const [start, end] of core) {
    out.set(coreBytes.subarray(pos, pos + end - start), start);
    pos += end - start;
  }
  for (const [start, bytes] of dicts) out.set(bytes, start);
  return out.buffer;
}
