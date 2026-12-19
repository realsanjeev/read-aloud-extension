// piper-worker.js - Piper neural voices: downloads voice models and synthesizes speech
// off the player's main thread. Voices are kept in the Cache API ('piper-voices'), which
// the extension's pages share, so the settings UI can tell which ones are downloaded.
import * as ort from '../lib/piper/ort.wasm.min.mjs';
import { createPiperPhonemize } from '../lib/piper/piper_phonemize.js';

const LIB = new URL('../lib/piper/', import.meta.url).href;
const CACHE = 'piper-voices';

// Bundled runtime: extensions may not load code from a CDN.
// Threads: ort uses half the cores (up to 4) when the page is cross-origin isolated, which the
// manifest's cross_origin_* keys turn on in Chrome: about 1.7x faster than the one thread it
// uses otherwise (the Firefox build drops those keys).
ort.env.wasm.wasmPaths = LIB;

// --- Downloads ---

const inflight = new Map(); // url -> Promise<Blob>, so a download and a speak request share one fetch

function fetchCached(url, onProgress) {
    if (!inflight.has(url)) {
        const p = (async () => {
            const cache = await caches.open(CACHE);
            const hit = await cache.match(url);
            if (hit) return hit.blob();
            const res = await fetch(url);
            if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
            const total = Number(res.headers.get('Content-Length')) || 0;
            const reader = res.body.getReader();
            const chunks = [];
            let loaded = 0, last = -1;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value);
                loaded += value.length;
                const pct = total ? Math.floor((loaded * 100) / total) : -1;
                if (onProgress && pct !== last) onProgress((last = pct));
            }
            const blob = new Blob(chunks);
            await cache.put(url, new Response(blob));
            return blob;
        })();
        inflight.set(url, p);
        p.finally(() => inflight.delete(url));
    }
    return inflight.get(url);
}

// url: the voice's .onnx model. Config first: the model's presence in the cache marks a voice as downloaded.
async function download(url, onProgress) {
    await fetchCached(url + '.json');
    return fetchCached(url, onProgress);
}

// --- Synthesis ---

let loaded = { url: null, voice: null }; // one voice in memory at a time (~60 MB each)

function loadVoice(url, onProgress) {
    if (loaded.url !== url) {
        loaded.voice?.then(v => v.session.release()).catch(() => {});
        const voice = (async () => {
            const model = await download(url, onProgress);
            const config = await (await fetchCached(url + '.json')).text();
            return { config: JSON.parse(config), session: await ort.InferenceSession.create(await model.arrayBuffer()) };
        })();
        voice.catch(() => { if (loaded.voice === voice) loaded = { url: null, voice: null }; });
        loaded = { url, voice };
    }
    return loaded.voice;
}

// eSpeak runs as a command-line program: a fresh instance per sentence. The wasm is compiled
// once and the 18 MB data file is mapped into each instance's file system without a copy.
let phonemizerFiles = null;

async function phonemize(text, espeakVoice) {
    phonemizerFiles ??= Promise.all([
        fetch(LIB + 'piper_phonemize.wasm').then(r => r.arrayBuffer()).then(b => WebAssembly.compile(b)),
        fetch(LIB + 'piper_phonemize.data').then(r => r.arrayBuffer()),
    ]);
    const [wasm, data] = await phonemizerFiles;
    let ids = [];
    const module = await createPiperPhonemize({
        // Synchronous instantiation is allowed in workers; its errors reject the module promise
        instantiateWasm: (imports, receive) => receive(new WebAssembly.Instance(wasm, imports)),
        getPreloadedPackage: () => data,
        locateFile: (f) => LIB + f,
        print: (line) => { ids = ids.concat(JSON.parse(line).phoneme_ids); },
        printErr: (msg) => console.warn('piper_phonemize:', msg),
    });
    module.callMain(['-l', espeakVoice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
    if (!ids.length) throw new Error('could not read this text');
    return ids;
}

async function synthesize(text, url, rate, onProgress) {
    const { config, session } = await loadVoice(url, onProgress);
    const ids = await phonemize(text, config.espeak.voice);
    const { noise_scale, length_scale, noise_w } = config.inference;
    const feeds = {
        input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
        input_lengths: new ort.Tensor('int64', BigInt64Array.of(BigInt(ids.length)), [1]),
        // length_scale is the time per phoneme: dividing it speeds speech up without changing pitch
        scales: new ort.Tensor('float32', Float32Array.of(noise_scale, length_scale / rate, noise_w), [3]),
    };
    if (config.num_speakers > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.of(0n), [1]);
    const { output } = await session.run(feeds);
    return { audio: new Float32Array(output.data), sampleRate: config.audio.sample_rate };
}

// --- Messages ---

let queue = Promise.resolve(); // one inference at a time; downloads run alongside

async function handle({ id, type, voice, url, text, rate }) {
    const onProgress = (pct) => postMessage({ type: 'progress', voice, pct });
    try {
        if (type === 'download') {
            await download(url, onProgress);
            postMessage({ id });
        } else {
            const { audio, sampleRate } = await synthesize(text, url, rate, onProgress);
            postMessage({ id, audio, sampleRate }, [audio.buffer]);
        }
    } catch (e) {
        postMessage({ id, error: e.message });
    }
}

self.onmessage = ({ data }) => {
    if (data.type === 'download') handle(data);
    else queue = queue.then(() => handle(data));
};
