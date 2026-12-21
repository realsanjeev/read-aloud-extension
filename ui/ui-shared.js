// ui-shared.js - Shared UI logic for popup and pdf-viewer
import { DEFAULTS, debounce } from './utils.js';
import * as piper from './piper.js';

const MAX_VOICE_RETRIES = 20;

/** Every element with an id, keyed by it. Module scripts run after parsing, so the page is complete. */
export const getElements = () => Object.fromEntries([...document.querySelectorAll('[id]')].map(el => [el.id, el]));

export function createBaseState() {
  return {
    sentences: [],
    lineBreaks: [],
    currentIndex: 0,
    isPlaying: false,
    isPaused: false,
    settings: { ...DEFAULTS },
  };
}

function isElementInViewport(el, parent) {
  const rect = el.getBoundingClientRect();
  const parentRect = parent.getBoundingClientRect();
  return (
    rect.top >= parentRect.top &&
    rect.bottom <= parentRect.bottom
  );
}

export function applyTheme(theme) {
  const t = ['light', 'dark'].includes(theme) ? theme : 'auto';
  document.documentElement.dataset.theme = t;
  localStorage.setItem('theme', t); // read by theme-init.js before the next first paint
}

const RATE_PRESETS = [0.75, 1, 1.25, 1.5, 2];

const formatValue = {
  rate: (v) => `${parseFloat(v.toFixed(2))}×`,
  pitch: (v) => v.toFixed(1),
  volume: (v) => `${Math.round(v * 100)}%`,
};

/** Mark the button whose data-value matches as the pressed one. */
function markSegment(group, value) {
  group?.querySelectorAll('button[data-value]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.value === String(value))));
}

/** Show uiState.settings in every settings control the page has. */
export function syncControls(uiState, elements) {
  const s = uiState.settings;
  for (const key of ['rate', 'pitch', 'volume']) {
    const range = elements[`${key}Range`];
    if (range) {
      range.value = s[key];
      range.style.setProperty('--fill', `${(s[key] - range.min) / (range.max - range.min) * 100}%`);
    }
    if (elements[`${key}Value`]) elements[`${key}Value`].textContent = formatValue[key](s[key]);
  }
  markSegment(elements.ratePresets, s.rate);
  if (elements.btnSpeed) elements.btnSpeed.textContent = formatValue.rate(s.rate);
  markSegment(elements.themeSeg, s.theme);
  markSegment(elements.highlightSeg, s.highlightMode);
  if (elements.chkAutoScroll) elements.chkAutoScroll.checked = s.autoScroll;
  if (elements.chkMiniPlayer) elements.chkMiniPlayer.checked = !!s.miniPlayer;
}

export async function loadSharedSettings(uiState, elements) {
  // get() with an object fills in the defaults for keys never saved
  Object.assign(uiState.settings, await chrome.storage.sync.get(DEFAULTS));
  syncControls(uiState, elements);
}

const langNames = new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' });

/** 'en-GB' (or 'en_GB') -> 'British English'; the code itself if Intl doesn't know it. */
function langName(code) {
  try {
    return langNames.of(code.replace('_', '-')) || code;
  } catch (e) {
    return code;
  }
}

/** 'en-GB' -> 'English': the voice list groups by language, not region. */
function langLabel(lang) {
  if (!lang) return 'Unknown';
  const name = langName(lang.split(/[-_]/)[0]);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function optgroup(label, options) {
  const group = document.createElement('optgroup');
  group.label = label;
  options.forEach(o => group.appendChild(o));
  return group;
}

/** Options grouped by language label, groups sorted. */
function groupedOptions(items, lang, makeOption) {
  const byLang = {};
  items.forEach(item => (byLang[langLabel(lang(item))] ??= []).push(makeOption(item)));
  return Object.keys(byLang).sort().map(label => optgroup(label, byLang[label]));
}

/**
 * The "Natural voices" block under the voice list: pick a voice, download it.
 * Downloads run in the player, so they continue when the popup closes.
 */
function createNaturalVoicesPanel(anchor, onDownload) {
  const panel = document.createElement('div');
  panel.className = 'natural-voices';
  panel.innerHTML = `
    <details>
      <summary>Get natural voices</summary>
      <p class="setting-hint">Human-sounding voices that run on your device. Each downloads once, then works offline.</p>
      <div class="natural-row">
        <select id="naturalVoiceSelect" class="form-select" aria-label="Natural voice"></select>
        <button type="button" class="btn natural-download">Download</button>
      </div>
    </details>
    <div class="natural-status hidden" role="status"></div>`;
  anchor.after(panel);

  const details = panel.querySelector('details');

  const select = panel.querySelector('select');
  const button = panel.querySelector('button');
  const status = panel.querySelector('.natural-status');
  const sizeLabel = () => {
    const v = piper.naturalVoice(select.value);
    button.textContent = v ? `Download (${v.mb} MB)` : 'Download';
  };
  select.onchange = sizeLabel;
  button.onclick = () => onDownload(select.value);

  return {
    render(downloaded) {
      const offered = piper.NATURAL_VOICES.filter(v => !downloaded.has(v.id));
      const keep = select.value;
      select.replaceChildren(...groupedOptions(offered, v => v.lang, v => new Option(`${v.label} (${langName(v.lang)})`, v.id)));
      const recommended = piper.recommendedVoice();
      select.value = offered.some(v => v.id === keep) ? keep : (downloaded.has(recommended.id) ? offered[0]?.id : recommended.id) ?? '';
      details.classList.toggle('hidden', offered.length === 0);
      sizeLabel();
    },
    expand() {
      details.open = true;
    },
    setStatus(text, busy) {
      status.textContent = text;
      status.classList.toggle('hidden', !text);
      button.disabled = busy;
    },
  };
}

export function setupVoiceSelection(uiState, elements, onVoicesChanged = null) {
  let retries = 0;
  let downloaded = new Set(); // natural voices on this device, read from the cache below
  let status = '';            // download progress / errors from the player
  const busy = () => /^(Downloading|Preparing)/.test(status);
  const banner = document.getElementById('voiceStatus'); // popup and PDF viewer only

  const download = (id) => {
    status = 'Downloading…'; // until the player's first progress message
    sendCommand('DOWNLOAD_VOICE', { voice: id });
    updateVoices();
  };
  const panel = elements.voiceSelect && createNaturalVoicesPanel(elements.voiceError || elements.voiceSelect, download);

  // With no voices at all, the banner offers one download in a click; otherwise it shows the player's status
  const updateBanner = (needsVoice) => {
    if (!banner) return;
    banner.replaceChildren();
    if (status) {
      banner.textContent = status;
    } else if (needsVoice) {
      const v = piper.recommendedVoice();
      const text = document.createElement('span');
      text.textContent = 'Your browser has no voices of its own. Download a natural voice to start reading.';
      const btn = document.createElement('button');
      btn.className = 'text-btn';
      btn.textContent = `Download (${v.mb} MB)`;
      btn.title = `${v.label} (${langName(v.lang)}). Downloads once, then works offline.`;
      btn.onclick = () => download(v.id);
      banner.append(text, btn);
    }
    banner.classList.toggle('hidden', !status && !needsVoice);
  };

  const updateVoices = () => {
    const all = window.speechSynthesis.getVoices();
    // eSpeak-NG on Linux lists ~100 "Name+Variant" copies of each language (~15k voices), and a
    // <select> that size takes seconds to open. Show only the base voices, plus the saved one.
    const base = all.filter(v => !v.name.includes('+') || v.name === uiState.settings.voiceName);
    const voices = base.length ? base : all;
    // Some engines load voices late without firing voiceschanged
    const stillLoading = voices.length === 0 && retries < MAX_VOICE_RETRIES;
    if (stillLoading) {
      retries++;
      setTimeout(updateVoices, 200);
      // Rebuilding the list on every retry would close it under the user's pointer
      if (retries > 1) {
        if (onVoicesChanged) onVoicesChanged(voices);
        return voices;
      }
    }
    const mine = piper.NATURAL_VOICES.filter(v => downloaded.has(v.id));
    const noVoices = !stillLoading && voices.length === 0 && mine.length === 0;
    if (elements.voiceError) elements.voiceError.classList.toggle('hidden', !noVoices);
    updateBanner(noVoices && !busy());
    if (noVoices) panel?.expand();
    panel?.render(downloaded);
    panel?.setStatus(status, busy());

    if (elements.voiceSelect) {
      const groups = groupedOptions(voices, v => v.lang, v => {
        const opt = new Option(v.localService ? v.name : `${v.name} (online)`, v.name);
        opt.title = v.localService ? 'Local voice (works offline)' : 'Online voice (requires internet)';
        return opt;
      });
      if (mine.length) {
        groups.unshift(optgroup('Natural voices', mine.map(v => new Option(`${v.label} (${langName(v.lang)})`, v.name))));
      }
      elements.voiceSelect.replaceChildren(...groups);
      if (!voices.length && !mine.length) elements.voiceSelect.add(new Option('No voices yet: download one below', ''));

      const saved = uiState.settings.voiceName;
      if (saved && [...elements.voiceSelect.options].some(o => o.value === saved)) {
        elements.voiceSelect.value = saved;
      } else if (!stillLoading) {
        uiState.settings.voiceName = elements.voiceSelect.value;
        // Natural voices are the only ones: save it, or the player would have no voice to speak with
        if (!voices.length && piper.isNaturalVoice(uiState.settings.voiceName)) {
          chrome.storage.sync.set({ voiceName: uiState.settings.voiceName });
        }
      }
    }
    if (onVoicesChanged) onVoicesChanged(voices);
    return voices;
  };

  chrome.runtime.onMessage.addListener((msg) => {
    const state = msg.type === 'UPDATE_UI' && msg.state;
    if (!state) return;
    const changed = state.voiceStatus !== undefined && state.voiceStatus !== status;
    if (changed) status = state.voiceStatus;
    if (state.voiceReady) {
      // Just downloaded: switch to it (the background saves the choice)
      downloaded.add(state.voiceReady);
      uiState.settings.voiceName = state.voiceReadyName;
      updateVoices();
    } else if (changed) {
      // Only the status: rebuilding the lists on every progress tick would close them under the pointer
      updateBanner(false);
      panel?.setStatus(status, busy());
    }
  });

  piper.downloadedVoiceIds().then(ids => {
    downloaded = ids;
    updateVoices();
  });

  speechSynthesis.onvoiceschanged = updateVoices;
  return updateVoices();
}

export function handleUpdateUI(uiState, state, elements) {
  const { sentences, settings, appended, ...rest } = state;
  const needsRerender = sentences?.length > 0 &&
    (uiState.sentences.length !== sentences.length || uiState.sentences[0] !== sentences[0]);
  if (sentences?.length) uiState.sentences = sentences;
  Object.assign(uiState, rest);
  if (settings) Object.assign(uiState.settings, settings);

  if (needsRerender) renderSentences(uiState, elements.textArea);
  if (appended) appendSentences(uiState, elements, appended);
  if (state.wordBoundary) highlightWord(uiState, elements.textArea, state.wordBoundary);
  else highlightCurrentSentence(uiState, elements.textArea);

  const playing = uiState.isPlaying && !uiState.isPaused;
  elements.iconPlay.classList.toggle('hidden', playing);
  elements.iconPause.classList.toggle('hidden', !playing);
  elements.textArea.classList.toggle('is-playing', playing);
  updateProgress(uiState, elements);
  setControlsEnabled(elements, uiState.sentences.length > 0);
}

// The highlighted elements, so moving the highlight doesn't search the whole document
let highlighted = null;
let highlightedWord = null;

function renderSentences(uiState, container) {
  highlighted = highlightedWord = null;
  container.onclick = (e) => {
    const sentenceEl = e.target.closest('[data-index]');
    if (sentenceEl) sendCommand('JUMP', { index: Number(sentenceEl.dataset.index) });
  };
  container.replaceChildren(sentenceSpans(uiState.sentences, 0, uiState.lineBreaks));
}

/** More text arrived (a PDF still being extracted): add it after what is shown. */
function appendSentences(uiState, elements, { sentences, lineBreaks }) {
  const start = uiState.sentences.length;
  // Shown text out of step (this page opened mid-update): fetch the whole of it instead
  if (start + sentences.length !== uiState.totalSentences) {
    return sendCommand('GET_STATE').then(r => r?.state && handleUpdateUI(uiState, r.state, elements));
  }
  uiState.sentences = uiState.sentences.concat(sentences);
  uiState.lineBreaks = (uiState.lineBreaks || []).concat(lineBreaks);
  // A block of its own: the browser lays out only it, not the whole text again. Inline, every
  // batch of a long PDF relaid the book on the main thread the player shares, stalling speech.
  const block = document.createElement('div');
  block.append(sentenceSpans(sentences, start, lineBreaks));
  if (block.firstChild?.nodeName === 'BR') block.firstChild.remove(); // the block starts a line: one <br> left is the blank line
  elements.textArea.append(block);
}

/** One span per sentence, numbered from `start`; a blank line before each paragraph in `lineBreaks`. */
function sentenceSpans(sentences, start, lineBreaks) {
  const breaks = new Set(lineBreaks);
  const frag = document.createDocumentFragment(); // one DOM insertion for the whole text
  sentences.forEach((sentence, i) => {
    const index = start + i;
    if (breaks.has(index)) frag.append(document.createElement('br'), document.createElement('br'));
    const span = document.createElement('span');
    span.textContent = sentence + " "; // word mode splits a sentence into words when it's spoken
    span.id = `sentence-${index}`;
    span.dataset.index = index;
    frag.append(span);
  });
  return frag;
}

function updateProgress(uiState, { progressBar, progressText }) {
  const total = uiState.sentences.length;
  if (!total) return;
  const current = Math.min(uiState.currentIndex + 1, total);
  progressBar.style.width = `${(current / total) * 100}%`;
  // loading: the total still grows (a PDF still being extracted)
  progressText.textContent = `${current} / ${total}${uiState.loading ? '+' : ''}`;
  progressText.title = uiState.loading ? 'More text is still loading' : '';
}

/** Re-draw the text, e.g. after the highlight mode changed. */
export function rerender(uiState, elements) {
  renderSentences(uiState, elements.textArea);
  highlightCurrentSentence(uiState, elements.textArea);
}

/** The player buttons, and the popup's copy / download: they need text to act on. */
export function setControlsEnabled(elements, enabled) {
  for (const key of ['btnPlay', 'btnPrev', 'btnNext', 'btnPrevPara', 'btnNextPara', 'btnCopy', 'btnDownload']) {
    if (elements[key]) elements[key].disabled = !enabled;
  }
}

function setHighlight(el) {
  if (el === highlighted) return false;
  highlighted?.classList.remove('highlight');
  highlightedWord?.classList.remove('word-highlight');
  highlighted = el;
  highlightedWord = null;
  el?.classList.add('highlight');
  return true;
}

function highlightCurrentSentence(uiState, textContent) {
  const el = document.getElementById(`sentence-${uiState.currentIndex}`);
  // Only on a change: updates also arrive for play/pause, and a repeat scroll would fight the user's
  if (setHighlight(el) && el && uiState.settings.autoScroll && !isElementInViewport(el, textContent)) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

/** Word highlight mode: the word being spoken, inside its sentence. */
function highlightWord(uiState, textContent, boundary) {
  const sentenceEl = document.getElementById(`sentence-${boundary.sentenceIndex}`);
  if (!sentenceEl) return;
  setHighlight(sentenceEl);
  highlightedWord?.classList.remove('word-highlight');
  highlightedWord = null;

  // Split on first use, not in renderSentences(): a book has ~200k words, seconds to build up front.
  // Words and the whitespace between them: the loop below counts characters through all of them.
  if (!sentenceEl.firstElementChild) {
    const words = sentenceEl.textContent.slice(0, -1).split(/(\s+)/); // minus the space between sentences
    sentenceEl.replaceChildren(...words.map(w => Object.assign(document.createElement('span'), { textContent: w, className: 'word' })), ' ');
  }
  let charCount = 0;
  for (const wspan of sentenceEl.children) {
    const wordLen = wspan.textContent.length;
    if (charCount + wordLen > boundary.charIndex) {
      wspan.classList.add('word-highlight');
      highlightedWord = wspan;
      if (uiState.settings.autoScroll && !isElementInViewport(wspan, textContent)) {
        wspan.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      break;
    }
    charCount += wordLen;
  }
}

export function sendCommand(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload }).catch((e) => console.warn(`${type} failed:`, e.message));
}

// The background forwards the player's settings from chrome.storage.sync to it
function saveSettings(uiState) {
  return chrome.storage.sync.set(uiState.settings);
}

/** onHighlightModeChange: re-draw the text, on pages that show it. onMiniPlayerChange(checked): popup only. */
export function wireSettingsListeners(uiState, elements, extraHandlers = {}) {
  const debouncedSave = debounce(() => saveSettings(uiState), 300);

  const set = (key, value) => {
    uiState.settings[key] = value;
    syncControls(uiState, elements);
  };

  for (const key of ['rate', 'pitch', 'volume']) {
    const range = elements[`${key}Range`];
    if (!range) continue;
    range.oninput = () => {
      set(key, parseFloat(range.value));
      debouncedSave(); // applies mid-drag once the slider rests, and after release
    };
  }

  const onPick = (group, key, parse, after) => {
    if (!group) return;
    group.onclick = (e) => {
      const btn = e.target.closest('button[data-value]');
      if (!btn) return;
      set(key, parse(btn.dataset.value));
      saveSettings(uiState);
      after?.(uiState.settings[key]);
    };
  };
  onPick(elements.ratePresets, 'rate', parseFloat);
  if (elements.btnSpeed) {
    // Next preset up, wrapping to the slowest
    elements.btnSpeed.onclick = () => {
      set('rate', RATE_PRESETS.find(r => r > uiState.settings.rate + 0.001) ?? RATE_PRESETS[0]);
      saveSettings(uiState);
    };
  }
  onPick(elements.themeSeg, 'theme', String, applyTheme);
  onPick(elements.highlightSeg, 'highlightMode', String, extraHandlers.onHighlightModeChange);

  const onChange = (el, key, prop, after) => {
    if (!el) return;
    el.onchange = (e) => {
      uiState.settings[key] = e.target[prop];
      saveSettings(uiState);
      after?.(e.target[prop]);
    };
  };
  onChange(elements.voiceSelect, 'voiceName', 'value');
  onChange(elements.chkAutoScroll, 'autoScroll', 'checked');
  onChange(elements.chkMiniPlayer, 'miniPlayer', 'checked', extraHandlers.onMiniPlayerChange);

  if (elements.settingsPanel) {
    elements.btnSettings.onclick = () => elements.settingsPanel.classList.toggle('closed');
    elements.btnCloseSettings.onclick = () => elements.settingsPanel.classList.add('closed');
  }

  // The settings the player would use, before they're saved
  elements.btnTestVoice.onclick = () => {
    const { voiceName, rate, pitch, volume } = uiState.settings;
    sendCommand('TEST', { voiceName, rate, pitch, volume });
  };

  elements.btnReset.onclick = async () => {
    if (!confirm('Reset all settings to defaults? This cannot be undone.')) return;
    // The voice stays: the default (none) would leave a browser without voices unable to speak
    uiState.settings = { ...DEFAULTS, voiceName: uiState.settings.voiceName };
    await saveSettings(uiState);
    syncControls(uiState, elements);
    applyTheme(uiState.settings.theme);
    extraHandlers.onHighlightModeChange?.(uiState.settings.highlightMode);
    extraHandlers.onMiniPlayerChange?.(uiState.settings.miniPlayer);
  };
}

/** beforePlay(): returns true to keep Play from toggling playback (it acted instead). */
export function wirePlayerControls(uiState, elements, beforePlay = () => false) {
  elements.btnPlay.onclick = () => beforePlay() || sendCommand('TOGGLE_PLAY');
  const commands = { btnNext: 'NEXT', btnPrev: 'PREV', btnNextPara: 'NEXT_PARA', btnPrevPara: 'PREV_PARA' };
  for (const [id, type] of Object.entries(commands)) elements[id].onclick = () => sendCommand(type);

  // Seekable progress bar; the player keeps the index within the text
  elements.progressContainer.onclick = (e) => {
    if (uiState.sentences.length === 0) return;
    const rect = elements.progressContainer.getBoundingClientRect();
    sendCommand('JUMP', { index: Math.round((e.clientX - rect.left) / rect.width * (uiState.sentences.length - 1)) });
  };
}
