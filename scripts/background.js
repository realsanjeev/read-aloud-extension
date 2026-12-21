// background.js - Orchestrator: page extraction, settings, and routing commands to the TTS player.
// Chrome: the player is an offscreen document. Firefox: an iframe in this background page.
// Both are reached with chrome.runtime.sendMessage, flagged _forwarded.
import { DEFAULTS, sitePattern, getSavedPosition, pdfViewerUrl } from '../ui/utils.js';

const PLAYER_URL = chrome.runtime.getURL('ui/offscreen.html');
const isFirefox = !chrome.offscreen;

// Commands from UI / content scripts that are proxied to the player
const PLAYER_COMMANDS = new Set([
    'PAUSE', 'STOP', 'TOGGLE_PLAY', 'NEXT', 'PREV', 'NEXT_PARA', 'PREV_PARA', 'JUMP', 'TEST', 'GET_STATE', 'DOWNLOAD_VOICE'
]);
const PLAYER_SETTINGS = ['voiceName', 'rate', 'pitch', 'volume', 'highlightMode'];
// The player's settings, defaults filled in for keys never saved
const playerSettings = () => chrome.storage.sync.get(Object.fromEntries(PLAYER_SETTINGS.map(k => [k, DEFAULTS[k]])));

const STORE_URL = /^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|addons\.mozilla\.org|microsoftedge\.microsoft\.com\/addons)(\/|$)/i;
const isRestrictedUrl = (url) => !url || !/^(https?|file):/i.test(url) || STORE_URL.test(url);

chrome.action.setBadgeBackgroundColor({ color: '#4CAF50' });

// --- Player lifecycle ---

let playerCreating = null;

async function hasPlayer() {
    if (isFirefox) return !!document.getElementById('player');
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return contexts.length > 0;
}

/**
 * Creates the player if needed. A fresh player (Chrome closed the offscreen document, or
 * Firefox unloaded the background page) is re-loaded from the session, paused at the last index.
 * The in-flight promise covers the existence check, so concurrent callers can't create two.
 */
function ensurePlayer(restore = true) {
    return (playerCreating ??= (async () => {
        if (await hasPlayer()) return;
        if (isFirefox) {
            const iframe = document.createElement('iframe');
            iframe.id = 'player';
            iframe.src = PLAYER_URL;
            const loaded = new Promise(r => (iframe.onload = r));
            document.body.appendChild(iframe);
            await loaded;
        } else {
            await chrome.offscreen.createDocument({
                url: PLAYER_URL,
                // WORKERS: Chrome closes AUDIO_PLAYBACK-only documents after 30 s of silence,
                // which would cut off a natural voice download
                reasons: ['AUDIO_PLAYBACK', 'WORKERS'],
                justification: 'Text-to-Speech playback; the natural voice is synthesized in a worker',
            });
        }
        const { session, sessionIndex = 0 } = await chrome.storage.session.get(['session', 'sessionIndex']);
        if (restore && session) await toPlayer({ type: 'INIT', ...session, index: sessionIndex, settings: await playerSettings() });
    })().finally(() => {
        playerCreating = null;
    }));
}

function toPlayer(msg) {
    return chrome.runtime.sendMessage({ ...msg, _forwarded: true });
}

async function sendPlayerCommand(msg) {
    await ensurePlayer();
    return toPlayer(msg);
}

async function startReading({ text, index = 0, tabId = null, tabUrl = null, autoPlay = false, loading = false }) {
    const { session: prev } = await chrome.storage.session.get('session');
    if (prev?.tabId && prev.tabId !== tabId) chrome.tabs.sendMessage(prev.tabId, { type: 'TOGGLE_MINI_PLAYER', visible: false }).catch(() => {});
    // Kept so a fresh player can pick up where this one left off
    await chrome.storage.session.set({ session: { text, tabId, tabUrl, loading }, sessionIndex: index }).catch(() => {});
    await ensurePlayer(false); // a new player gets this text, not the saved session first
    return toPlayer({ type: 'INIT', text, index, tabId, tabUrl, autoPlay, loading, settings: await playerSettings() });
}

/** More of the text being read (a PDF still being extracted), also kept in the session for a fresh player. */
async function appendText({ text, tabId, loading }) {
    const { session } = await chrome.storage.session.get('session');
    if (session?.tabId !== tabId) return; // another tab is being read now
    await chrome.storage.session.set({ session: { ...session, text: text ? `${session.text}\n${text}` : session.text, loading } }).catch(() => {});
    // Without a player (Chrome closed it), a new one loads the session, this text included
    if (await hasPlayer()) return toPlayer({ type: 'APPEND', text, tabId, loading });
    return ensurePlayer();
}

async function stopIfReading(tabId) {
    const { session } = await chrome.storage.session.get('session');
    if (!tabId || session?.tabId !== tabId) return;
    await chrome.storage.session.remove(['session', 'sessionIndex']);
    if (await hasPlayer()) toPlayer({ type: 'UNLOAD' }).catch(() => {});
}

function onPlayerUpdate(state) {
    if (state.wordBoundary) return; // word ticks only matter to the popup / PDF viewer
    // Here, not in the UI pages: the download continues after the popup closes
    if (state.voiceReady) chrome.storage.sync.set({ voiceName: state.voiceReadyName });
    const active = state.totalSentences > 0 && (state.isPlaying || state.isPaused);
    chrome.action.setBadgeText({ text: active ? `${Math.round(((state.currentIndex + 1) / state.totalSentences) * 100)}%` : '' });
    if (active) chrome.storage.session.set({ sessionIndex: state.currentIndex });
    // Mini-player sync
    if (state.tabId) chrome.tabs.sendMessage(state.tabId, { type: 'UPDATE_UI', state }).catch(() => {});
}

// --- Settings: UI pages write chrome.storage.sync; the player follows it from here.
// Unset keys keep the player's own defaults. ---

chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'sync') return;
    const settings = Object.fromEntries(PLAYER_SETTINGS.filter(k => changes[k]?.newValue !== undefined).map(k => [k, changes[k].newValue]));
    if (Object.keys(settings).length && await hasPlayer()) {
        toPlayer({ type: 'UPDATE_SETTINGS', settings }).catch(() => {});
    }
});

// --- Extraction ---

function openPdfViewer(url) {
    chrome.tabs.create({ url: pdfViewerUrl(url) });
    return { pdf: true };
}

/**
 * Resolves { text } or { pdf: true } (handed to the PDF viewer).
 * Throws with err.restricted for pages extensions can't touch, or err.pdfFallback when the page couldn't be scripted but may be a PDF
 * (Firefox's built-in PDF viewer can't be injected into).
 */
async function extractText(tab) {
    if (isRestrictedUrl(tab?.url)) {
        throw Object.assign(new Error("Browser security blocks extensions on internal pages and extension stores. Open any regular webpage to use Read Aloud."), { restricted: true });
    }
    if (new URL(tab.url).pathname.toLowerCase().endsWith('.pdf')) return openPdfViewer(tab.url);

    let result;
    try {
        // Leading '/': Firefox resolves paths from the extension root only with it
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['/lib/Readability.js', '/scripts/content.js'] });
        [{ result }] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () => document.contentType === 'application/pdf' ? { pdf: true } : { text: window.__readAloudExtract() }
        });
    } catch (e) {
        console.warn('Background: injection failed:', e.message);
        if (tab.url.startsWith('file:')) {
            throw new Error('To read local files, enable "Allow access to file URLs" for this extension in your browser\'s extension settings.');
        }
        const err = new Error("This page can't be read directly. If it's a PDF, open it in the PDF reader.");
        err.pdfFallback = true;
        throw err;
    }
    // PDFs served without a .pdf extension (e.g. https://arxiv.org/pdf/2301.00018)
    return result?.pdf ? openPdfViewer(tab.url) : { text: result?.text || null };
}

// Context menu / keyboard shortcut: read a tab from the start without the popup
// selection: text the context menu already gave us (needed in PDFs, where the page can't be scripted)
async function readTab(tab, index = 0, selection = '') {
    const text = selection.trim() || (await extractText(tab)).text;
    if (!text) throw new Error('No readable text on this page');
    await startReading({ text, index, tabId: tab.id, tabUrl: tab.url, autoPlay: true });
    const { miniPlayer } = await chrome.storage.sync.get('miniPlayer');
    if (miniPlayer !== false) {
        chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_MINI_PLAYER', visible: true }).catch(() => {});
    }
}

// --- Keep reading across pages ---

// The tab being read is navigating away. Carry on with the next page if it was playing or had
// finished; whether this site allows it is checked once the new page has loaded.
// In memory: checked and cleared synchronously, so the two paths below can't both continue.
// The background stays alive for the few seconds a page load takes.
let continueTabId = null;
let leftPageSaved = Promise.resolve(); // the STOP below, which saves the left page's position

async function onPageLeft(tabId) {
    const { session } = await chrome.storage.session.get('session');
    if (!tabId || session?.tabId !== tabId) return;
    const { state } = (await hasPlayer() && await toPlayer({ type: 'GET_STATE' })) || {};
    if (!((state?.isPlaying && !state.isPaused) || state?.finished)) return stopIfReading(tabId);
    continueTabId = tabId;
    leftPageSaved = toPlayer({ type: 'STOP' }).catch(() => {}); // saves the old page's position
    // A fast page may have finished loading before we got here
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.status === 'complete') continueReading(tab);
}

chrome.tabs.onUpdated.addListener((tabId, { status }, tab) => {
    if (status === 'complete') continueReading(tab);
});

async function continueReading(tab) {
    if (tab.id !== continueTabId) return;
    continueTabId = null;
    // Only with the per-site permission from the popup (tab.url is hidden without access)
    if (!/^https?:/.test(tab.url || '')) return stopIfReading(tab.id);
    if (!(await chrome.permissions.contains({ origins: [sitePattern(tab.url)] }))) return stopIfReading(tab.id);
    await leftPageSaved; // a reload reads the position the STOP saves
    const index = (await getSavedPosition(tab.url))?.index || 0;
    await readTab(tab, index).catch(() => stopIfReading(tab.id));
}

// --- Saved positions ---

async function prunePositions() {
    const all = await chrome.storage.local.get(null);
    const old = Object.keys(all)
        .filter(k => k.startsWith('pos_'))
        .sort((a, b) => all[b].timestamp - all[a].timestamp)
        .slice(200);
    if (old.length) await chrome.storage.local.remove(old);
}

// --- Events ---

chrome.runtime.onInstalled.addListener(async () => {
    await chrome.contextMenus.removeAll(); // an update re-runs this, and the item persists
    chrome.contextMenus.create({
        id: 'read-aloud',
        title: 'Read Aloud',
        contexts: ['page', 'selection']
    });
    prunePositions();
});
chrome.runtime.onStartup.addListener(prunePositions);

chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'read-aloud') readTab(tab, 0, info.selectionText || '').catch(e => console.warn('Context menu Read Aloud failed:', e.message));
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    let reply;
    switch (msg.type) {
        case 'UPDATE_UI':
            if (msg.state) onPlayerUpdate(msg.state);
            return;
        case 'PAGE_LEFT':
            onPageLeft(sender.tab?.id);
            return;
        case 'SAVE_POSITION':
            reply = chrome.storage.local.set({ ['pos_' + msg.url]: { url: msg.url, index: msg.index, timestamp: Date.now() } });
            break;
        case 'EXTRACT_TAB':
            reply = extractText(msg.tab).catch(e => ({ error: e.message, restricted: !!e.restricted, pdfFallback: !!e.pdfFallback }));
            break;
        case 'INIT':
            reply = startReading(msg);
            break;
        case 'APPEND':
            reply = appendText(msg);
            break;
        default:
            if (!PLAYER_COMMANDS.has(msg.type)) return;
            reply = sendPlayerCommand(msg);
    }
    reply.then(sendResponse, (e) => sendResponse({ status: 'error', message: e.message }));
    return true;
});

const COMMANDS = {
    play_stop: 'TOGGLE_PLAY',
    pause_resume: 'PAUSE',
    forward: 'NEXT',
    rewind: 'PREV',
    next_paragraph: 'NEXT_PARA',
    prev_paragraph: 'PREV_PARA'
};

chrome.commands.onCommand.addListener(async (command, tab) => {
    if (!COMMANDS[command]) return;
    try {
        if (command === 'play_stop') {
            // Nothing playing and this tab isn't the loaded one: start reading it
            const { state } = (await sendPlayerCommand({ type: 'GET_STATE' })) || {};
            if (!state?.isPlaying && !state?.isPaused && state?.tabId !== tab?.id) return await readTab(tab);
        }
        await sendPlayerCommand({ type: COMMANDS[command] });
    } catch (e) {
        console.warn('Keyboard command failed:', e.message);
    }
});

chrome.tabs.onRemoved.addListener(stopIfReading);
