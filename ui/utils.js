// utils.js — Shared by the background, the player, the popup and the PDF viewer

// Every setting kept in chrome.storage.sync, with its default
export const DEFAULTS = {
    voiceName: null,
    rate: 1,
    pitch: 1,
    volume: 1,
    highlightMode: 'sentence',
    autoScroll: true,
    theme: 'auto',
    miniPlayer: true,
};

export function debounce(fn, delay) {
    let timer = null;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), delay);
    };
}

// No port: Firefox never matches ported patterns; without one, every port is covered.
export function sitePattern(url) {
    const { protocol, hostname } = new URL(url);
    return `${protocol}//${hostname}/*`;
}

export const pdfViewerUrl = (url) => chrome.runtime.getURL('ui/pdf-viewer.html') + '?url=' + encodeURIComponent(url);

/** The saved playback position for a URL: { url, index, timestamp } or null. */
export async function getSavedPosition(url) {
    if (!url) return null;
    const key = 'pos_' + url;
    return (await chrome.storage.local.get(key))[key] || null;
}
