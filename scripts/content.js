// content.js - Optimized Content Extraction + Floating Mini-Player for Read Aloud Extension

// Guard against duplicate injection (e.g. popup reopened, extension reloaded)
if (window.__readAloudContentScriptLoaded) {
    console.log("[ReadAloud] Content script already loaded, skipping re-injection.");
} else {
window.__readAloudContentScriptLoaded = true;

console.log("[ReadAloud] Content script loaded.");

let shadowHost = null;
let shadowRoot = null;
let miniPlayer = null;
let playerSentences = [];
let playerLineBreaks = [];
let currentSentenceText = "";
let lastKnownIndex = 0;
let wasEverActive = false;
let closedByUser = false;
let playerEnabled = false;
let currentSettings = { rate: 1.0, pitch: 1.0, volume: 1.0 };

const SPEEDS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];

/**
 * Safely send a message to the extension runtime.
 * Catches "Extension context invalidated" errors that occur after extension reload.
 */
function safeSendMessage(message) {
    try {
        return chrome.runtime.sendMessage(message).catch((e) => console.warn("[ReadAloud] Runtime error:", e.message));
    } catch (e) {
        console.warn("[ReadAloud] Extension context invalidated. Please reload the page.");
        return Promise.resolve();
    }
}

// Called by the background via scripting.executeScript after injection
window.__readAloudExtract = extractContentFromPage;

// Reading this tab stops when it navigates away or reloads
window.addEventListener('pagehide', () => safeSendMessage({ type: 'PAGE_LEFT' }));

// Listen for messages from the popup / background
chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'UPDATE_UI') {
        const state = msg.state;
        if (state) {
            updateMiniPlayer(state);
        }
        return;
    }

    if (msg.type === 'TOGGLE_MINI_PLAYER') {
        if (msg.visible) {
            closedByUser = false;
            playerEnabled = true;
            ensureMiniPlayer();
        } else {
            playerEnabled = false;
            hideMiniPlayer();
        }
        safeSendMessage({ type: 'GET_STATE' }).then((r) => r?.state && updateMiniPlayer(r.state));
        return;
    }
});

function extractContentFromPage() {
    // 1. Check for user selection first (highest priority)
    const selection = window.getSelection().toString().trim();
    if (selection.length > 0) return selection;

    // Plain text / markdown files render as text; no article to find
    if (/^text\/(plain|markdown|x-markdown)/.test(document.contentType)) {
        const text = document.body.innerText.trim();
        if (!/\.md$/i.test(location.pathname) && !/markdown/.test(document.contentType)) return text;
        return text
            .replace(/#+\s+/g, '')
            .replace(/\*\*|__/g, '')
            .replace(/\*|_/g, '')
            .replace(/`{1,3}[^`]*`{1,3}/g, '')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
            .replace(/>\s+/g, '')
            .replace(/-{3,}/g, '')
            .trim();
    }

    // 2. Use Readability.js if available
    if (typeof Readability !== 'undefined') {
        try {
            const documentClone = document.cloneNode(true);
            const reader = new Readability(documentClone);
            const article = reader.parse();
            
            if (article && article.content) {
                const doc = new DOMParser().parseFromString(article.content, 'text/html');
                // textContent ignores layout: minified "<h3>A</h3><p>B</p>" or "<a>A</a><a>B</a>" reads "AB"
                const block = /^(P|LI|H[1-6]|DIV|BR|TR|TD|TH|UL|OL|TABLE|BLOCKQUOTE|PRE|DT|DD|FIGCAPTION|SECTION|ARTICLE|HEADER|FOOTER)$/;
                for (const el of doc.body.querySelectorAll('*')) {
                    if (block.test(el.tagName)) { el.before('\n'); el.after('\n'); }
                    else if (el.nextSibling?.nodeType === Node.ELEMENT_NODE) el.after(' ');
                }
                const text = (doc.body.textContent || doc.body.innerText || '').trim();
                if (text.length > 100) return text;
            }
        } catch (e) {
            console.error("[ReadAloud] Readability parsing failed:", e);
        }
    }
    
    // 3. Fallback to basic innerText but try to be smart about common content areas
    const contentAreas = [
        'article', 'main', '.content', '.post', '#content', '#main',
        '.txtnav', '.mybox', '.container',
        '.chapter-content', '#chaptercontent', '.read-content', '.book-content'
    ];
    for (const selector of contentAreas) {
        const el = document.querySelector(selector);
        if (el) {
            const text = el.innerText.trim();
            if (text.length > 200) return text;
        }
    }

    return document.body.innerText.trim();
}

// --- Floating Mini-Player ---

function cycleSpeed(current, direction) {
    const idx = SPEEDS.indexOf(current);
    if (idx === -1) return SPEEDS[Math.floor(SPEEDS.length / 2)];
    const next = idx + direction;
    if (next < 0) return SPEEDS[0];
    if (next >= SPEEDS.length) return SPEEDS[SPEEDS.length - 1];
    return SPEEDS[next];
}

function updateSpeedDisplay() {
    if (!miniPlayer) return;
    const display = miniPlayer.querySelector('.mini-speed-display');
    if (display) display.textContent = `${parseFloat(currentSettings.rate.toFixed(2))}×`;
}

function ensureMiniPlayer() {
    if (miniPlayer) {
        if (closedByUser) return;
        miniPlayer.classList.remove('is-hidden');
        return;
    }

    // 1. Create Shadow Host
    shadowHost = document.createElement('div');
    shadowHost.id = 'read-aloud-mini-player-host';
    shadowHost.style.cssText = 'all: initial; position: fixed; bottom: 0; right: 0; z-index: 2147483647;';
    
    // 2. Attach Shadow Root
    shadowRoot = shadowHost.attachShadow({ mode: 'open' });

    // 3. Create Container inside Shadow DOM
    const container = document.createElement('div');
    container.className = 'read-aloud-mini-player';
    container.setAttribute('role', 'region');
    container.setAttribute('aria-label', 'Read aloud mini player');

    container.innerHTML = `
        <div class="mini-top">
            <div class="mini-sentence" aria-live="polite" aria-atomic="true"></div>
            <button class="mini-btn mini-close" aria-label="Close mini player">
                <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
            </button>
        </div>
        <div class="mini-progress-container">
            <div class="mini-progress-bar"></div>
            <span class="mini-progress-text"></span>
        </div>
        <div class="mini-body">
            <div class="mini-controls">
                <button class="mini-btn mini-prev" aria-label="Previous sentence">
                    <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="currentColor" stroke-linecap="round" stroke-linejoin="round">
                        <polygon points="19 20 9 12 19 4 19 20"></polygon>
                        <line x1="5" y1="19" x2="5" y2="5"></line>
                    </svg>
                </button>
                <button class="mini-btn mini-toggle" aria-label="Play or pause">
                    <svg class="mini-icon-play" viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="2" fill="currentColor" stroke-linecap="round" stroke-linejoin="round">
                        <polygon points="5 3 19 12 5 21 5 3"></polygon>
                    </svg>
                    <svg class="mini-icon-pause hidden" viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="2" fill="currentColor" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="6" y="4" width="4" height="16"></rect>
                        <rect x="14" y="4" width="4" height="16"></rect>
                    </svg>
                </button>
                <button class="mini-btn mini-next" aria-label="Next sentence">
                    <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="currentColor" stroke-linecap="round" stroke-linejoin="round">
                        <polygon points="5 4 15 12 5 20 5 4"></polygon>
                        <line x1="19" y1="5" x2="19" y2="19"></line>
                    </svg>
                </button>
                <button class="mini-btn mini-stop" aria-label="Stop">
                    <svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="4" y="4" width="16" height="16" rx="2" ry="2"></rect>
                    </svg>
                </button>
            </div>
            <div class="mini-speed">
                <button class="mini-btn mini-speed-down" aria-label="Decrease speed">−</button>
                <span class="mini-speed-display">1×</span>
                <button class="mini-btn mini-speed-up" aria-label="Increase speed">+</button>
            </div>
        </div>
    `;

    // 4. Inject Isolated Styles
    const style = document.createElement('style');
    style.textContent = `
        :host {
            all: initial;
            pointer-events: none;
        }
        .read-aloud-mini-player {
            pointer-events: auto;
            position: fixed;
            bottom: 32px;
            right: 32px;
            background: rgba(30, 41, 59, 0.95);
            backdrop-filter: blur(16px);
            -webkit-backdrop-filter: blur(16px);
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 16px;
            padding: 12px 14px 10px;
            box-shadow: 0 12px 40px rgba(0, 0, 0, 0.3);
            font-family: system-ui, -apple-system, sans-serif;
            font-size: 14px;
            color: #f1f5f9;
            transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.3s ease;
            width: 320px;
            line-height: 1.4;
            box-sizing: border-box;
            z-index: 2147483647;
            touch-action: none;
        }
        .read-aloud-mini-player * {
            box-sizing: border-box;
        }
        .read-aloud-mini-player.is-hidden {
            transform: translateY(30px) scale(0.95);
            opacity: 0;
            pointer-events: none;
        }
        .mini-progress-container {
            display: flex;
            align-items: center;
            gap: 6px;
            margin-bottom: 8px;
        }
        .mini-progress-bar {
            flex: 1;
            height: 3px;
            background: rgba(255, 255, 255, 0.1);
            border-radius: 100px;
            overflow: hidden;
        }
        .mini-progress-bar::after {
            content: '';
            display: block;
            height: 100%;
            width: var(--mini-progress, 0%);
            background: linear-gradient(135deg, #10b981, #0891b2);
            border-radius: 100px;
            transition: width 0.3s ease;
        }
        .mini-progress-text {
            font-size: 10px;
            color: #94a3b8;
            min-width: 32px;
            text-align: right;
            font-variant-numeric: tabular-nums;
        }
        .mini-top {
            display: flex;
            align-items: flex-start;
            gap: 8px;
            margin-bottom: 8px;
        }
        .mini-body {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
        }
        .mini-controls {
            display: flex;
            align-items: center;
            gap: 2px;
        }
        .mini-sentence {
            flex: 1;
            display: -webkit-box;
            -webkit-line-clamp: 2;
            -webkit-box-orient: vertical;
            overflow: hidden;
            font-weight: 500;
            color: #f1f5f9;
            font-size: 13px;
            line-height: 1.4;
            min-height: 2.8em;
        }
        .mini-speed {
            display: flex;
            align-items: center;
            gap: 2px;
            flex-shrink: 0;
        }
        .mini-speed-display {
            font-size: 11px;
            color: #94a3b8;
            font-variant-numeric: tabular-nums;
            min-width: 32px;
            text-align: center;
        }
        .mini-btn {
            background: none;
            border: none;
            cursor: pointer;
            color: #10b981;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 5px;
            border-radius: 8px;
            transition: all 0.2s;
            opacity: 0.85;
            flex-shrink: 0;
        }
        .mini-btn:hover:not(:disabled) {
            background: rgba(16, 185, 129, 0.15);
            color: #34d399;
            opacity: 1;
        }
        .mini-btn:disabled {
            color: #64748b;
            cursor: not-allowed;
            opacity: 0.4;
        }
        .mini-btn.active {
            color: #34d399;
            filter: drop-shadow(0 0 4px rgba(16, 185, 129, 0.4));
        }
        .mini-speed-down, .mini-speed-up {
            width: 26px;
            height: 26px;
            font-size: 16px;
            font-weight: 600;
            color: #94a3b8;
            line-height: 1;
        }
        .mini-speed-down:hover:not(:disabled), .mini-speed-up:hover:not(:disabled) {
            color: #10b981;
            background: rgba(16, 185, 129, 0.15);
        }
        .mini-stop, .mini-close {
            color: #94a3b8;
        }
        .mini-close {
            padding: 3px;
            margin: -3px -4px 0 0;
        }
        .mini-close:hover {
            color: #f87171 !important;
            background: rgba(239, 68, 68, 0.15) !important;
        }
        .hidden {
            display: none !important;
        }
        @media (prefers-reduced-motion: reduce) {
            .read-aloud-mini-player {
                transition: none;
            }
            .mini-progress-bar::after {
                transition: none;
            }
        }
    `;

    shadowRoot.appendChild(style);
    shadowRoot.appendChild(container);
    document.body.appendChild(shadowHost);
    
    miniPlayer = container;

    // --- Dragging Logic ---
    // Restore position if saved
    chrome.storage.local.get('miniPlayerPos').then(({ miniPlayerPos }) => {
        if (miniPlayerPos) {
            container.style.bottom = 'auto';
            container.style.right = 'auto';
            container.style.left = miniPlayerPos.left;
            container.style.top = miniPlayerPos.top;
        }
    });

    // Pointer capture keeps move events on the player, so no page-wide listeners are needed
    container.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button, .mini-progress-container')) return;
        const rect = container.getBoundingClientRect();
        const offsetX = e.clientX - rect.left;
        const offsetY = e.clientY - rect.top;
        const move = (ev) => {
            container.style.left = `${Math.max(0, Math.min(ev.clientX - offsetX, window.innerWidth - rect.width))}px`;
            container.style.top = `${Math.max(0, Math.min(ev.clientY - offsetY, window.innerHeight - rect.height))}px`;
        };
        container.style.bottom = 'auto';
        container.style.right = 'auto';
        container.style.transition = 'none'; // instant drag
        move(e);
        container.setPointerCapture(e.pointerId);
        container.addEventListener('pointermove', move);
        container.addEventListener('lostpointercapture', () => {
            container.removeEventListener('pointermove', move);
            container.style.transition = '';
            chrome.storage.local.set({ miniPlayerPos: { left: container.style.left, top: container.style.top } });
        }, { once: true });
    });
    // --- End Dragging Logic ---

    // Request current state
    safeSendMessage({ type: 'GET_STATE' }).then((r) => r?.state && updateMiniPlayer(r.state));

    // Event listeners inside Shadow Root
    container.querySelector('.mini-toggle').addEventListener('click', (e) => {
        e.stopPropagation();
        safeSendMessage({ type: 'TOGGLE_PLAY' });
    });
    container.querySelector('.mini-prev').addEventListener('click', (e) => {
        e.stopPropagation();
        safeSendMessage({ type: 'PREV' });
    });
    container.querySelector('.mini-next').addEventListener('click', (e) => {
        e.stopPropagation();
        safeSendMessage({ type: 'NEXT' });
    });
    container.querySelector('.mini-stop').addEventListener('click', (e) => {
        e.stopPropagation();
        safeSendMessage({ type: 'STOP' });
    });
    container.querySelector('.mini-close').addEventListener('click', (e) => {
        e.stopPropagation();
        closedByUser = true;
        safeSendMessage({ type: 'STOP' });
        hideMiniPlayer();
    });
    container.querySelector('.mini-speed-down').addEventListener('click', (e) => {
        e.stopPropagation();
        const newRate = cycleSpeed(currentSettings.rate, -1);
        if (newRate !== currentSettings.rate) {
            currentSettings.rate = newRate;
            updateSpeedDisplay();
            chrome.storage.sync.set({ rate: newRate });
        }
    });
    container.querySelector('.mini-speed-up').addEventListener('click', (e) => {
        e.stopPropagation();
        const newRate = cycleSpeed(currentSettings.rate, 1);
        if (newRate !== currentSettings.rate) {
            currentSettings.rate = newRate;
            updateSpeedDisplay();
            chrome.storage.sync.set({ rate: newRate });
        }
    });
}

function hideMiniPlayer() {
    if (miniPlayer && !miniPlayer.classList.contains('is-hidden')) {
        miniPlayer.classList.add('is-hidden');
    }
}

function updateMiniPlayer(state) {
    if (!state) return;

    if (state.sentences && state.sentences.length > 0) {
        playerSentences = state.sentences;
    }
    if (state.lineBreaks) {
        playerLineBreaks = state.lineBreaks;
    }
    if (state.settings) {
        currentSettings = { ...currentSettings, ...state.settings };
        updateSpeedDisplay();
    }

    const hasContent = playerSentences.length > 0;
    const isActive = state.isPlaying || state.isPaused;

    if (!hasContent) return;
    if (closedByUser) return;
    if (!playerEnabled) return;

    if (isActive) {
        wasEverActive = true;
        lastKnownIndex = state.currentIndex;
    }

    ensureMiniPlayer();

    const displayIndex = isActive ? state.currentIndex : (wasEverActive ? lastKnownIndex : state.currentIndex);
    const sentence = playerSentences[displayIndex] || '';
    const totalSentences = state.totalSentences || playerSentences.length;

    // Update sentence text
    const sentenceEl = miniPlayer.querySelector('.mini-sentence');
    if (sentenceEl && sentence !== currentSentenceText) {
        sentenceEl.textContent = sentence;
        sentenceEl.title = sentence;
        currentSentenceText = sentence;
    }

    // Update progress bar
    const progressBar = miniPlayer.querySelector('.mini-progress-bar');
    const progressText = miniPlayer.querySelector('.mini-progress-text');
    if (progressBar && totalSentences > 0) {
        const pct = Math.min(((displayIndex + 1) / totalSentences) * 100, 100);
        progressBar.style.setProperty('--mini-progress', pct + '%');
    }
    if (progressText && totalSentences > 0) {
        progressText.textContent = `${displayIndex + 1}/${totalSentences}`;
    }

    // Update play/pause icon
    const toggleBtn = miniPlayer.querySelector('.mini-toggle');
    const playIcon = miniPlayer.querySelector('.mini-icon-play');
    const pauseIcon = miniPlayer.querySelector('.mini-icon-pause');

    if (state.isPlaying && !state.isPaused) {
        playIcon.classList.add('hidden');
        pauseIcon.classList.remove('hidden');
        toggleBtn.classList.add('active');
    } else {
        playIcon.classList.remove('hidden');
        pauseIcon.classList.add('hidden');
        toggleBtn.classList.remove('active');
    }

    // Update prev/next buttons
    const prevBtn = miniPlayer.querySelector('.mini-prev');
    const nextBtn = miniPlayer.querySelector('.mini-next');
    if (prevBtn) prevBtn.disabled = displayIndex <= 0;
    if (nextBtn) nextBtn.disabled = displayIndex >= (playerSentences.length - 1);

    // Update speed display
    updateSpeedDisplay();
}

} // end guard: window.__readAloudContentScriptLoaded

// Explicit undefined return so Firefox scripting.executeScript can
// serialize the result (non-structured-clonable values cause an error).
void 0;