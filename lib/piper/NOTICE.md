# Bundled Piper runtime

| File | Source | License |
|------|--------|---------|
| `ort.wasm.min.mjs`, `ort-wasm-simd-threaded.*` | [onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) 1.22.0 | MIT |
| `piper_phonemize.js` | [@mintplex-labs/piper-tts-web](https://www.npmjs.com/package/@mintplex-labs/piper-tts-web) 1.0.5 (Emscripten glue) | MIT |
| `piper_phonemize.wasm`, `piper_phonemize.data` | [@diffusionstudio/piper-wasm](https://www.npmjs.com/package/@diffusionstudio/piper-wasm) 1.0.0, built from [piper-phonemize](https://github.com/rhasspy/piper-phonemize) and [eSpeak NG](https://github.com/espeak-ng/espeak-ng) | MIT; eSpeak NG is GPL-3.0 |

Voice models are not bundled: they download on request from [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices), each under the license in its model card.
