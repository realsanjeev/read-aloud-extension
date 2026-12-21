// piper-worker.js - Piper neural voices: downloads voice models and synthesizes speech
// off the player's main thread. Voices are kept in the Cache API ('piper-voices'), which
// the extension's pages share, so the settings UI can tell which ones are downloaded.
import * as ort from '../lib/piper/ort.wasm.min.mjs';
import { createPiperPhonemize } from '../lib/piper/piper_phonemize.js';
import { dictName, assemble } from './espeak-data.js';

const LIB = new URL('../lib/piper/', import.meta.url).href;
const CACHE = 'piper-voices';

// Bundled runtime: extensions may not load code from a CDN.
// Threads: ort uses half the cores (up to 4) when the page is cross-origin isolated, which the
// manifest's cross_origin_* keys turn on in Chrome: about 1.7x faster than the one thread it
// uses otherwise (the Firefox build drops those keys).
ort.env.wasm.wasmPaths = LIB;

// --- Downloads ---

const inflight = new Map(); // url or cache key -> its download, so a download and a speak request share one fetch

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

// url: the voice's .onnx model. Config and pronunciation data first: the model's presence in the
// cache marks a voice as downloaded, and it then works offline.
async function download(url, onProgress) {
    const config = await fetchCached(url + '.json');
    await fetchDict(JSON.parse(await config.text()).espeak.voice);
    return fetchCached(url, onProgress);
}

// --- Pronunciation data: bundled core, one downloaded dictionary per language (see espeak-data.js) ---

let espeakCore = null; // [table, core bytes]
const loadCore = () => (espeakCore ??= Promise.all([
    fetch(LIB + 'espeak-data.json').then(r => r.json()),
    fetch(LIB + 'espeak-core.data').then(r => r.arrayBuffer()).then(b => new Uint8Array(b)),
]));

const hex = (buffer) => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');

/** The dictionary an eSpeak voice needs, as [start, bytes], kept in the cache; null when it's in the core. */
async function fetchDict(espeakVoice) {
    const [table] = await loadCore();
    const name = dictName(espeakVoice);
    if (!table.dicts[name]) return null; // English, bundled
    const [start, , sha256] = table.dicts[name];
    const key = table.urls[0] + name; // the cache entry, whichever mirror it came from
    if (!inflight.has(key)) {
        const p = (async () => {
            const cache = await caches.open(CACHE);
            const hit = await cache.match(key);
            if (hit) return new Uint8Array(await hit.arrayBuffer());
            let error;
            for (const url of table.urls) { // the CDN, then GitHub itself
                try {
                    const res = await fetch(url + name);
                    if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
                    const bytes = new Uint8Array(await res.arrayBuffer());
                    // Fed to eSpeak's C code: only the exact bytes the extension was built with
                    if (hex(await crypto.subtle.digest('SHA-256', bytes)) !== sha256) throw new Error('pronunciation data failed its integrity check');
                    await cache.put(key, new Response(bytes));
                    return bytes;
                } catch (e) {
                    error = e;
                }
            }
            throw error;
        })();
        inflight.set(key, p);
        p.finally(() => inflight.delete(key));
    }
    return [start, await inflight.get(key)];
}

// The package as eSpeak reads it, for one language at a time (18 MB)
let packaged = { voice: null, data: null };

function espeakData(espeakVoice) {
    if (packaged.voice !== espeakVoice) {
        const data = (async () => {
            const [[table, core], dict] = await Promise.all([loadCore(), fetchDict(espeakVoice)]);
            return assemble(table, core, dict ? [dict] : []);
        })();
        data.catch(() => { if (packaged.data === data) packaged = { voice: null, data: null }; });
        packaged = { voice: espeakVoice, data };
    }
    return packaged.data;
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
// once and the data package is mapped into each instance's file system without a copy.
let phonemizerWasm = null;

async function phonemize(text, espeakVoice) {
    phonemizerWasm ??= fetch(LIB + 'piper_phonemize.wasm').then(r => r.arrayBuffer()).then(b => WebAssembly.compile(b));
    const [wasm, data] = await Promise.all([phonemizerWasm, espeakData(espeakVoice)]);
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
