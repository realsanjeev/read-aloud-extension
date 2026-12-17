// ui-shared.js - Shared UI logic for popup and pdf-viewer
import { debounce } from './utils.js';
import * as piper from './piper.js';

const MAX_VOICE_RETRIES = 20;

export function createBaseState() {
  return {
    sentences: [],
    lineBreaks: [],
    currentIndex: 0,
    isPlaying: false,
    isPaused: false,
    settings: {
      voiceName: null,
      rate: 1.0,
      pitch: 1.0,
      volume: 1.0,
      highlightMode: 'sentence',
      autoScroll: true,
      theme: 'auto'
    }
  };
}

export function isElementInViewport(el, parent) {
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
  const data = await chrome.storage.sync.get([
    'voiceName', 'rate', 'pitch', 'volume', 'highlightMode', 'autoScroll', 'theme', 'miniPlayer'
  ]);
  
  Object.assign(uiState.settings, {
    voiceName: data.voiceName || null,
    rate: parseFloat(data.rate) || 1.0,
    pitch: parseFloat(data.pitch) || 1.0,
    volume: parseFloat(data.volume) || 1.0,
    highlightMode: data.highlightMode || 'sentence',
    autoScroll: data.autoScroll !== undefined ? data.autoScroll : true,
    theme: data.theme || 'auto'
  });

  if (data.miniPlayer !== undefined) uiState.settings.miniPlayer = data.miniPlayer;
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
      // Just downloaded: switch to it
      downloaded.add(state.voiceReady);
      uiState.settings.voiceName = piper.naturalVoice(state.voiceReady).name;
      chrome.storage.sync.set({ voiceName: uiState.settings.voiceName });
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

  if (speechSynthesis.onvoiceschanged !== undefined) {
    speechSynthesis.onvoiceschanged = updateVoices;
  }
  return updateVoices();
}

export function handleUpdateUI(uiState, state, callbacks) {
  const hasSentences = state.sentences && state.sentences.length > 0;
  const needsRerender = hasSentences && (
    uiState.sentences.length !== state.sentences.length ||
    uiState.sentences[0] !== state.sentences[0]
  );

  if (hasSentences) {
    uiState.sentences = state.sentences;
  }

  const { sentences, settings: stateSettings, ...rest } = state;
  Object.assign(uiState, rest);
  if (stateSettings) {
    Object.assign(uiState.settings, stateSettings);
  }

  if (needsRerender && callbacks.renderSentences) {
    callbacks.renderSentences();
  }

  if (state.wordBoundary) {
    if (callbacks.highlightWord) callbacks.highlightWord(state.wordBoundary);
  } else {
    if (callbacks.highlightCurrentSentence) callbacks.highlightCurrentSentence();
  }

  if (callbacks.togglePlayIcon) callbacks.togglePlayIcon(uiState.isPlaying && !uiState.isPaused);
  if (callbacks.updatePlayingClass) callbacks.updatePlayingClass();
  if (callbacks.updateProgress) callbacks.updateProgress();
  if (callbacks.updatePlayButtonState) callbacks.updatePlayButtonState();
}

export function renderSentences(uiState, container, sendJumpCommand) {
  container.innerHTML = "";
  const breaks = new Set(uiState.lineBreaks);
  container.onclick = (e) => {
    const sentenceEl = e.target.closest('[data-index]');
    if (sentenceEl) sendJumpCommand(Number(sentenceEl.dataset.index));
  };
  uiState.sentences.forEach((sentence, index) => {
    if (breaks.has(index)) {
      container.appendChild(document.createElement('br'));
      container.appendChild(document.createElement('br'));
    }

    const span = document.createElement('span');
    if (uiState.settings.highlightMode === 'word') {
      const words = sentence.split(/(\s+)/);
      words.forEach((word, widx) => {
        const wspan = document.createElement('span');
        wspan.textContent = word;
        wspan.className = 'word';
        wspan.dataset.sentenceIndex = index;
        wspan.dataset.wordIndex = widx;
        span.appendChild(wspan);
      });
    } else {
      span.textContent = sentence + " ";
    }
    span.id = `sentence-${index}`;
    span.dataset.index = index;
    container.appendChild(span);
  });
}

export function updateProgress(uiState, progressBar, progressText) {
  const total = uiState.sentences?.length;
  if (!total) return;
  const current = Math.min(uiState.currentIndex + 1, total);
  progressBar.style.width = `${(current / total) * 100}%`;
  if (progressText) progressText.textContent = `${current} / ${total}`;
}

export function togglePlayIcon(active, iconPlay, iconPause) {
  if (active) {
    iconPlay.classList.add('hidden');
    iconPause.classList.remove('hidden');
  } else {
    iconPlay.classList.remove('hidden');
    iconPause.classList.add('hidden');
  }
}

// --- Shared controller functions (eliminates popup/pdf-viewer duplication) ---

/**
 * Enable or disable all player control buttons.
 */
export function setControlsEnabled(elements, enabled) {
  if (elements.btnPlay) elements.btnPlay.disabled = !enabled;
  if (elements.btnPrev) elements.btnPrev.disabled = !enabled;
  if (elements.btnNext) elements.btnNext.disabled = !enabled;
  if (elements.btnPrevPara) elements.btnPrevPara.disabled = !enabled;
  if (elements.btnNextPara) elements.btnNextPara.disabled = !enabled;
}

/**
 * Highlight the current sentence in the text area and optionally auto-scroll.
 */
export function highlightCurrentSentence(uiState, textContent) {
  document.querySelectorAll('.highlight').forEach(el => el.classList.remove('highlight'));
  document.querySelectorAll('.word-highlight').forEach(el => el.classList.remove('word-highlight'));
  const el = document.getElementById(`sentence-${uiState.currentIndex}`);
  if (el) {
    el.classList.add('highlight');
    if (uiState.settings.autoScroll && !isElementInViewport(el, textContent)) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

/**
 * Highlight a specific word within a sentence (word-level highlight mode).
 */
export function highlightWord(uiState, textContent, boundary) {
  document.querySelectorAll('.word-highlight').forEach(el => el.classList.remove('word-highlight'));
  const sentenceEl = document.getElementById(`sentence-${boundary.sentenceIndex}`);
  if (!sentenceEl) return;

  sentenceEl.classList.add('highlight');

  let charCount = 0;
  const words = sentenceEl.querySelectorAll('.word');
  for (const wspan of words) {
    const wordLen = wspan.textContent.length;
    if (charCount + wordLen > boundary.charIndex) {
      wspan.classList.add('word-highlight');
      if (uiState.settings.autoScroll && !isElementInViewport(wspan, textContent)) {
        wspan.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      break;
    }
    charCount += wordLen;
  }
}

/**
 * Send a command message to the background.
 */
export function sendCommand(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload }).catch((e) => console.warn(`${type} failed:`, e.message));
}

/**
 * Persist current settings to chrome.storage.sync. The background forwards
 * player-relevant changes (voice, rate, pitch, volume, highlight mode) to the player.
 */
export function saveSettings(uiState) {
  return chrome.storage.sync.set(uiState.settings);
}

/**
 * Wire up all settings panel event listeners (sliders, selects, checkboxes, buttons).
 * `extraHandlers` can include:
 *   - onMiniPlayerChange(checked): called when the mini-player checkbox toggles
 *   - onHighlightModeChange(): called after highlight mode changes (to re-render)
 */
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
      debouncedSave(); // applies mid-drag once the slider rests
    };
    range.onchange = () => saveSettings(uiState);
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

  if (elements.voiceSelect) {
    elements.voiceSelect.onchange = (e) => {
      uiState.settings.voiceName = e.target.value;
      saveSettings(uiState);
    };
  }

  if (elements.chkAutoScroll) {
    elements.chkAutoScroll.onchange = (e) => {
      uiState.settings.autoScroll = e.target.checked;
      saveSettings(uiState);
    };
  }

  if (elements.chkMiniPlayer) {
    elements.chkMiniPlayer.onchange = (e) => {
      uiState.settings.miniPlayer = e.target.checked;
      saveSettings(uiState);
      if (extraHandlers.onMiniPlayerChange) extraHandlers.onMiniPlayerChange(e.target.checked);
    };
  }

  if (elements.btnSettings && elements.settingsPanel) {
    elements.btnSettings.onclick = () => {
      elements.settingsPanel.classList.toggle('hidden');
    };
  }
  if (elements.btnCloseSettings && elements.settingsPanel) {
    elements.btnCloseSettings.onclick = () => elements.settingsPanel.classList.add('hidden');
  }

  if (elements.btnTestVoice) {
    elements.btnTestVoice.onclick = () => {
      sendCommand('TEST', {
        voiceName: uiState.settings.voiceName,
        rate: uiState.settings.rate,
        pitch: uiState.settings.pitch,
        volume: uiState.settings.volume
      });
    };
  }

  if (elements.btnReset) {
    elements.btnReset.onclick = async () => {
      if (!confirm('Reset all settings to defaults? This cannot be undone.')) return;
      const defaultSettings = {
        voiceName: elements.voiceSelect ? elements.voiceSelect.value : null,
        rate: 1.0,
        pitch: 1.0,
        volume: 1.0,
        highlightMode: 'sentence',
        autoScroll: true,
        theme: 'auto'
      };
      // Preserve miniPlayer if the element exists (popup-specific)
      if (elements.chkMiniPlayer) defaultSettings.miniPlayer = true;

      uiState.settings = defaultSettings;
      await saveSettings(uiState);
      await loadSharedSettings(uiState, elements);
      applyTheme(uiState.settings.theme);
    };
  }
}

/**
 * Wire up playback control buttons (play, stop, next, prev, paragraph nav).
 * `playGuard` is called before play — should return true if play should be blocked.
 */
export function wirePlayerControls(uiState, elements, playGuard = null) {
  if (elements.btnPlay) {
    elements.btnPlay.onclick = () => {
      if (playGuard && playGuard()) return;
      sendCommand('TOGGLE_PLAY');
    };
  }

  if (elements.btnNext) {
    elements.btnNext.onclick = () => sendCommand('NEXT');
  }
  if (elements.btnPrev) {
    elements.btnPrev.onclick = () => sendCommand('PREV');
  }

  if (elements.btnNextPara) {
    elements.btnNextPara.onclick = () => sendCommand('NEXT_PARA');
  }
  if (elements.btnPrevPara) {
    elements.btnPrevPara.onclick = () => sendCommand('PREV_PARA');
  }
}

/**
 * Create the standard callbacks object for handleUpdateUI.
 * Eliminates boilerplate in popup.js and pdf-viewer.js.
 * `extraCallbacks` can override any default callback (e.g. updatePlayButtonState).
 */
export function createHandleUpdateUICallbacks(uiState, elements, extraCallbacks = {}) {
  return {
    renderSentences: () => renderSentences(uiState, elements.textContent, (index) => sendCommand('JUMP', { index })),
    highlightWord: (boundary) => highlightWord(uiState, elements.textContent, boundary),
    highlightCurrentSentence: () => highlightCurrentSentence(uiState, elements.textContent),
    togglePlayIcon: (active) => togglePlayIcon(active, elements.iconPlay, elements.iconPause),
    updateProgress: () => updateProgress(uiState, elements.progressBar, elements.progressText),
    updatePlayButtonState: () => setControlsEnabled(elements, uiState.sentences.length > 0),
    updatePlayingClass: () => {
      if (elements.textContent) elements.textContent.classList.toggle('is-playing', uiState.isPlaying && !uiState.isPaused);
    },
    ...extraCallbacks
  };
}

