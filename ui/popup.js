// popup.js - UI Controller for Speak Aloud Extension
import { getSavedPosition, sitePattern, pdfViewerUrl } from './utils.js';
import * as shared from './ui-shared.js';
import { naturalVoice, isNaturalVoice } from './piper.js';

const elements = shared.getElements();
const uiState = shared.createBaseState();

let voices = [];
// The popup belongs to the tab it was opened on; updates about other tabs' reading are ignored
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const isWebPage = /^(https?|file):/.test(tab.url || ''); // not the PDF viewer, an extension page

// --- Voice Auto-Selection ---
function voiceLang(name) {
  const lang = isNaturalVoice(name) ? naturalVoice(name.slice(name.indexOf(':') + 1))?.lang : voices.find(v => v.name === name)?.lang;
  return lang?.toLowerCase();
}

/** keepMatching: leave the selected voice alone if it already speaks the text's language. */
async function autoSelectVoice(text, keepMatching = false) {
  if (voices.length === 0) return;
  try {
    const result = await chrome.i18n.detectLanguage(text.slice(0, 5000));
    const langCode = result?.languages?.[0]?.language;
    if (!langCode) return;
    if (keepMatching && voiceLang(uiState.settings.voiceName)?.startsWith(langCode.toLowerCase())) return;
    const matchingVoice = voices.find(v => v.lang.toLowerCase().startsWith(langCode.toLowerCase()));
    if (matchingVoice) {
      uiState.settings.voiceName = matchingVoice.name;
      elements.voiceSelect.value = matchingVoice.name;
      await chrome.storage.sync.set({ voiceName: matchingVoice.name }); // background forwards it to the player
    }
  } catch (e) {
    console.warn("Auto voice selection failed:", e);
  }
}

// The background injects the content script during extraction, so it's already there
function updateMiniPlayer(show) {
  chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_MINI_PLAYER', visible: show }).catch(() => {});
}

// --- Export Functions ---

// Paragraphs (lineBreaks: the sentence index starting each one) separated by blank lines
function buildText() {
  const { sentences, lineBreaks = [] } = uiState;
  const bounds = [0, ...lineBreaks, sentences.length];
  return bounds.slice(1).map((end, i) => sentences.slice(bounds[i], end).join(' ')).join('\n\n');
}

async function copyText() {
  const text = buildText();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    elements.btnCopy.classList.add('success');
    setTimeout(() => elements.btnCopy.classList.remove('success'), 2000);
  } catch (err) {
    console.error('Failed to copy text:', err);
    elements.btnCopy.classList.add('copy-error');
    setTimeout(() => elements.btnCopy.classList.remove('copy-error'), 2000);
  }
}

function downloadText() {
  const text = buildText();
  if (!text) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = `${(tab.title || 'extracted-text').replace(/[^a-z0-9]/gi, '_').toLowerCase()}.txt`;
  a.click();
  // Revoking synchronously can cancel the download in Firefox
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// --- Initialization ---
await shared.loadSharedSettings(uiState, elements);
const hadSavedVoice = !!uiState.settings.voiceName;
shared.applyTheme(uiState.settings.theme);
voices = shared.setupVoiceSelection(uiState, elements, (v) => (voices = v));

elements.btnCopy.onclick = copyText;
elements.btnDownload.onclick = downloadText;
shared.wireSettingsListeners(uiState, elements, {
  onMiniPlayerChange: updateMiniPlayer,
  onHighlightModeChange: () => shared.rerender(uiState, elements),
});
shared.wirePlayerControls(uiState, elements);

// The page changed under the loaded text, e.g. it was translated after reading started:
// stop, read it again, and carry on from the same sentence.
elements.btnReload.onclick = async () => {
  const index = uiState.sentences.length ? uiState.currentIndex : 0;
  await shared.sendCommand('STOP');
  loadPage({ index, reload: true });
};

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'UPDATE_UI' && msg.state?.tabId === tab.id) shared.handleUpdateUI(uiState, msg.state, elements);
});

setupKeepReading();
const state = (await chrome.runtime.sendMessage({ type: 'GET_STATE' }).catch(() => null))?.state;
// The PDF viewer tab's URL differs from the PDF's, so for extension pages the tab id decides
if (state?.sentences?.length > 0 && state.tabId === tab.id && (state.tabUrl === tab.url || !isWebPage)) {
  shared.handleUpdateUI(uiState, state, elements);
  // Not on the PDF viewer: an extension page can't be read again, and the viewer has its own text
  elements.btnReload.classList.toggle('hidden', !isWebPage);
  if (uiState.settings.miniPlayer) updateMiniPlayer(true);
} else {
  // Clicking the icon on a new page means "read this page", even if another tab is playing
  loadPage({ hadSavedVoice });
}

// Per-site permission lets the background keep reading after this tab navigates.
// Firefox may close the popup while asking; the grant still applies.
async function setupKeepReading() {
  if (!/^https?:/.test(tab.url || '')) return;
  const origins = [sitePattern(tab.url)];
  elements.keepReadingSite.textContent = new URL(tab.url).hostname;
  elements.chkKeepReading.checked = await chrome.permissions.contains({ origins });
  elements.keepReadingItem.classList.remove('hidden');
  elements.chkKeepReading.onchange = async (e) => {
    if (e.target.checked) e.target.checked = await chrome.permissions.request({ origins });
    else await chrome.permissions.remove({ origins });
  };
}

/** index: where to start; the page's saved position when omitted. */
async function loadPage({ hadSavedVoice, index, reload = false }) {
  elements.btnReload.classList.add('hidden');
  uiState.sentences = []; // the text area is cleared below: redraw whatever text comes back
  shared.setControlsEnabled(elements, false);
  elements.textArea.innerHTML = '<div class="loading-state"><div class="spinner"></div><p>Extracting content…</p></div>';
  const res = await chrome.runtime.sendMessage({ type: 'EXTRACT_TAB', tab: { id: tab.id, url: tab.url } })
    .catch(e => ({ error: e.message }));

  if (res?.pdf) {
    elements.textArea.innerHTML = '<p class="placeholder-text">Opened in the PDF reader.</p>';
    return;
  }
  if (res?.error) return showError(res);

  const text = res?.text;
  if (!text) {
    elements.textArea.innerHTML = '<p class="placeholder-text">No readable text found on this page.</p>';
    return;
  }

  elements.btnReload.classList.remove('hidden');
  // A reloaded page may be in another language now (translated): switch voice only if needed
  if (reload || !hadSavedVoice) await autoSelectVoice(text, reload);
  const resumed = index === undefined;
  if (resumed) index = (await getSavedPosition(tab.url))?.index || 0;
  await shared.sendCommand('INIT', { text, index, tabId: tab.id, tabUrl: tab.url, autoPlay: true });
  if (resumed && index > 0) showResumedNotice();
  if (uiState.settings.miniPlayer) updateMiniPlayer(true);
}

function showError({ error, restricted: isRestricted, pdfFallback }) {
  elements.textArea.innerHTML = `
      <div class="error-state">
        <svg class="error-icon" viewBox="0 0 24 24" width="36" height="36" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
        <p><span class="error-title"></span><br><small class="error-detail"></small></p>
        <button class="retry-btn">Open in PDF reader</button>
        <button class="retry-btn">Try Again</button>
      </div>`;
  elements.textArea.querySelector('.error-title').textContent = isRestricted ? 'Cannot read this page.' : 'Could not extract content.';
  elements.textArea.querySelector('.error-detail').textContent = error || 'Extraction failed';
  const [openPdf, retry] = elements.textArea.querySelectorAll('button');
  openPdf.hidden = !pdfFallback;
  retry.hidden = isRestricted;
  openPdf.onclick = () => chrome.tabs.create({ url: pdfViewerUrl(tab.url) });
  retry.onclick = () => location.reload();
}

function showResumedNotice() {
  const hide = () => elements.resumePrompt.classList.add('hidden');
  const timer = setTimeout(hide, 8000);
  elements.resumePrompt.classList.remove('hidden');
  elements.btnStartOver.onclick = () => {
    clearTimeout(timer);
    hide();
    shared.sendCommand('JUMP', { index: 0 });
  };
}
