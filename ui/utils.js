// utils.js — Shared utilities for the background, popup and PDF viewer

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

/**
 * Retrieves a saved playback position from chrome.storage.local for the given URL.
 * @param {string} url
 * @returns {Promise<{url: string, index: number, timestamp: number}|null>}
 */
export async function getSavedPosition(url) {
    if (!url) return null;
    const key = 'pos_' + url;
    const data = await chrome.storage.local.get(key);
    return data[key] || null;
}
