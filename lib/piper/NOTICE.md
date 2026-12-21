# Bundled Piper runtime

| File | Source | License |
|------|--------|---------|
| `ort.wasm.min.mjs`, `ort-wasm-simd-threaded.*` | [onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) 1.22.0 | MIT |
| `piper_phonemize.js` | [@mintplex-labs/piper-tts-web](https://www.npmjs.com/package/@mintplex-labs/piper-tts-web) 1.0.5 (Emscripten glue) | MIT |
| `piper_phonemize.wasm`, `espeak-core.data` | [@diffusionstudio/piper-wasm](https://www.npmjs.com/package/@diffusionstudio/piper-wasm) 1.0.0, built from [piper-phonemize](https://github.com/rhasspy/piper-phonemize) and [eSpeak NG](https://github.com/espeak-ng/espeak-ng) | MIT; eSpeak NG is GPL-3.0 |

`espeak-core.data` is that package's `piper_phonemize.data` without the language dictionaries except English; the others are in the repository's `espeak-dicts/` and download with a voice. `tools/split-espeak-data.mjs` made the split.

Voice models are not bundled: they download on request from [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices), each under the license in its model card.
