// piper.js - Natural (Piper) voices: the catalog, which ones are downloaded, and playback.
// Synthesis runs in piper-worker.js; audio plays with Web Audio. Works in any browser,
// including ones with no voices of their own (e.g. Brave on Linux).

const PREFIX = 'piper:';
const CACHE = 'piper-voices';
const VOICES_URL = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';

// [voice id, model size in MB]: six English voices, then one per language.
// From https://huggingface.co/rhasspy/piper-voices/blob/main/voices.json
const CATALOG = [
    ['en_US-lessac-medium', 63],
    ['en_US-ryan-medium', 63],
    ['en_US-hfc_female-medium', 63],
    ['en_US-hfc_male-medium', 63],
    ['en_GB-alba-medium', 63],
    ['en_GB-northern_english_male-medium', 63],
    ['af_ZA-google-medium', 77],
    ['ar_JO-clartts-medium', 63],
    ['bg_BG-dimitar-medium', 63],
    ['bn_BD-google-medium', 77],
    ['ca_ES-upc_ona-medium', 63],
    ['cs_CZ-jirka-medium', 63],
    ['cy_GB-bu_tts-medium', 77],
    ['da_DK-talesyntese-medium', 63],
    ['de_DE-kerstin-medium', 63],
    ['el_GR-joy-medium', 64],
    ['es_AR-daniela-high', 114],
    ['es_ES-davefx-medium', 63],
    ['es_MX-ald-medium', 63],
    ['et_EE-news-medium', 77],
    ['eu_ES-antton-medium', 63],
    ['fa_IR-amir-medium', 63],
    ['fi_FI-harri-medium', 63],
    ['fr_FR-mls-medium', 77],
    ['gu_IN-google-medium', 77],
    ['he_IL-saspeech-medium', 63],
    ['hi_IN-pratham-medium', 64],
    ['hu_HU-anna-medium', 63],
    ['hy_AM-gor-medium', 64],
    ['id_ID-news_tts-medium', 63],
    ['is_IS-bui-medium', 76],
    ['it_IT-paola-medium', 63],
    ['ja_JP-hi_fi_captain-medium', 77],
    ['ka_GE-natia-medium', 63],
    ['kk_KZ-iseke-x_low', 28],
    ['kn_IN-google-medium', 77],
    ['ko_KR-kss-medium', 63],
    ['ku_TR-berfin_renas-medium', 77],
    ['lb_LU-marylux-medium', 63],
    ['lt_LT-ingute-medium', 64],
    ['lv_LV-aivars-medium', 64],
    ['ml_IN-arjun-medium', 63],
    ['mr_IN-google-medium', 77],
    ['ne_NP-chitwan-medium', 63],
    ['nl_BE-flemishguy-medium', 63],
    ['nl_NL-alex-medium', 63],
    ['no_NO-nvcc-medium', 77],
    ['pl_PL-darkman-medium', 63],
    ['pt_BR-cadu-medium', 63],
    ['pt_PT-tugão-medium', 63],
    ['ro_RO-mihai-medium', 63],
    ['ru_RU-denis-medium', 63],
    ['si_LK-google-medium', 77],
    ['sk_SK-lili-medium', 63],
    ['sl_SI-artur-medium', 63],
    ['sq_AL-edon-medium', 63],
    ['sr_RS-serbski_institut-medium', 77],
    ['sv_SE-alma-medium', 63],
    ['sw_CD-lanfrica-medium', 63],
    ['ta_IN-google-medium', 77],
    ['te_IN-google-medium', 77],
    ['th_TH-tsync2-medium', 63],
    ['tr_TR-dfki-medium', 63],
    ['uk_UA-lada-medium', 63],
    ['ur_PK-aegis_female-medium', 64],
    ['uz_UZ-cv30fd02-medium', 63],
    ['vi_VN-vais1000-medium', 63],
    ['zh_CN-chaowen-medium', 63],
];

// 'en_US-lessac-medium' -> model at 'en/en_US/lessac/medium/en_US-lessac-medium.onnx', label 'Lessac'
export const NATURAL_VOICES = CATALOG.map(([id, mb]) => {
    const [code, ...rest] = id.split('-');
    const quality = rest.pop();
    const name = rest.join(' ').replace(/_/g, ' ');
    return {
        id, mb, name: PREFIX + id, lang: code.replace('_', '-'),
        label: name.charAt(0).toUpperCase() + name.slice(1),
        url: `${VOICES_URL}${code.split('_')[0]}/${code}/${rest.join('-')}/${quality}/${id}.onnx`,
    };
});

export const isNaturalVoice = (name) => !!name?.startsWith(PREFIX);
export const naturalVoice = (id) => NATURAL_VOICES.find(v => v.id === id);

/** The voice to offer first: one for the browser's language, else US English. */
export function recommendedVoice(lang = navigator.language) {
    const code = lang.replace('_', '-').toLowerCase();
    return NATURAL_VOICES.find(v => v.lang.toLowerCase() === code)
        || NATURAL_VOICES.find(v => v.lang.toLowerCase().split('-')[0] === code.split('-')[0])
        || NATURAL_VOICES[0];
}

/** Ids of the voices whose model is in the cache. */
export async function downloadedVoiceIds() {
    const keys = await (await caches.open(CACHE)).keys();
    // decode: request URLs are stored percent-encoded ('pt_PT-tug%C3%A3o-medium')
    return new Set(keys.map(r => r.url).filter(u => u.endsWith('.onnx')).map(u => decodeURIComponent(u.split('/').pop().slice(0, -5))));
}

// --- Worker ---

let worker = null;
let nextId = 0;
const jobs = new Map();  // id -> { resolve, reject }
const cache = new Map(); // `${voice}|${rate}|${text}` -> Promise<{ audio, sampleRate }>
const CACHE_SIZE = 32;   // clauses: the current sentence's, the prefetched ones ahead, a few back for rewind
let onProgress = () => {};

/** fn(voiceId, pct): download progress; pct is -1 when the size is unknown. */
export function setProgressHandler(fn) {
    onProgress = fn;
}

function createWorker() {
    const w = new Worker(new URL('piper-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }) => {
        if (data.type === 'progress') return onProgress(data.voice, data.pct);
        const job = jobs.get(data.id);
        jobs.delete(data.id);
        if (data.error) job?.reject(new Error(data.error));
        else job?.resolve(data);
    };
    w.onerror = (e) => {
        for (const job of jobs.values()) job.reject(new Error(e.message || 'voice engine failed to load'));
        jobs.clear();
        worker = null;
    };
    return w;
}

function request(msg) {
    worker ??= createWorker();
    const id = ++nextId;
    const result = new Promise((resolve, reject) => jobs.set(id, { resolve, reject }));
    worker.postMessage({ id, ...msg });
    return result;
}

export function download(voiceId) {
    return request({ type: 'download', voice: voiceId, url: naturalVoice(voiceId).url });
}

function synth(text, voiceName, rate) {
    const voice = voiceName.slice(PREFIX.length);
    const key = `${voice}|${rate}|${text}`;
    if (!cache.has(key)) {
        const result = request({ type: 'speak', text, voice, url: naturalVoice(voice).url, rate });
        cache.set(key, result);
        result.catch(() => cache.delete(key));
        if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
    }
    return cache.get(key);
}

// Synthesis runs at about real time on one thread, so a sentence is synthesized clause by
// clause: playback starts when the first clause is ready, not the whole sentence.
const MIN_CLAUSE = 40;

export function clauses(text) {
    const out = [];
    for (const part of text.split(/(?<=[,;:])\s+/)) {
        if (out.length && (out.at(-1).length < MIN_CLAUSE || part.length < MIN_CLAUSE)) out[out.length - 1] += ' ' + part;
        else out.push(part);
    }
    return out;
}

// --- Playback (Web Audio) ---

let ctx = null;
let gain = null;    // one volume node for every sentence
let current = null; // { cancelled, sources }

export function stop() {
    ahead = null;
    if (!current) return;
    current.cancelled = true;
    for (const source of current.sources) source.stop();
    current = null;
}

// One sentence of lookahead isn't enough either: "Introduction." ends long before a
// 200-character sentence after it is ready. Keeping the worker busy on the next few builds a
// buffer. One job at a time, so a skip waits for at most one stale clause in the worker's queue.
let ahead = null;   // { texts: clauses still to synthesize, voiceName, rate }
let pumping = false;

export function prefetch(texts, { voiceName, rate = 1 }) {
    ahead = { texts: texts.flatMap(clauses), voiceName, rate };
    if (pumping) return;
    pumping = true;
    (async () => {
        while (ahead?.texts.length) {
            const { texts, voiceName, rate } = ahead;
            await synth(texts.shift(), voiceName, rate).catch(() => {});
        }
        pumping = false;
    })();
}

/**
 * Speaks text with the same callback shape as SpeechSynthesisUtterance.
 * After stop(), none of the callbacks fire.
 */
export async function speak(text, { voiceName, rate = 1, volume = 1 }, { onstart, onend, onerror }) {
    stop();
    const me = (current = { cancelled: false, sources: [] });
    try {
        const parts = clauses(text).map(t => synth(t, voiceName, rate));
        if (!ctx) {
            ctx = new AudioContext();
            gain = ctx.createGain();
            gain.connect(ctx.destination);
        }
        if (ctx.state === 'suspended') await ctx.resume();
        gain.gain.value = volume;

        let at = 0; // clauses are scheduled back to back, so there's no gap at the joins
        for (const [i, part] of parts.entries()) {
            const { audio, sampleRate } = await part;
            if (me.cancelled) return;
            const buffer = ctx.createBuffer(1, audio.length, sampleRate);
            buffer.copyToChannel(audio, 0);
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.connect(gain);
            at = Math.max(at, ctx.currentTime);
            source.start(at);
            at += buffer.duration;
            me.sources.push(source);
            if (i === parts.length - 1) {
                source.onended = () => {
                    if (me.cancelled) return;
                    current = null;
                    onend();
                };
            }
            if (i === 0) onstart();
        }
    } catch (e) {
        if (me.cancelled) return;
        stop(); // a later clause failed: silence the ones already scheduled
        onerror(e);
    }
}
