// pdf-viewer.js - PDF Viewer with integrated TTS controls
import { getSavedPosition, sitePattern } from './utils.js';
import * as shared from './ui-shared.js';
import * as pdfjsLib from '../lib/pdf.min.mjs';
import { createPdfTextStream } from './pdf-text.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/pdf.worker.min.mjs');

const elements = shared.getElements();
const uiState = shared.createBaseState();
// This tab, and what it handed the player: another tab may take the (single) player over
const myTabId = (await chrome.tabs.getCurrent()).id;
let reading = null;       // { text, positionKey, loading }: the text so far, and whether more is coming
let playerTabId = null;   // the tab the player is reading now

/** A message in place of the text, with the drop zone under it to offer another file. */
function showMessage(title, detail = '') {
  elements.textArea.innerHTML = '<div class="error-state"><p><strong></strong><br><small></small></p></div>';
  elements.textArea.querySelector('strong').textContent = title;
  elements.textArea.querySelector('small').textContent = detail;
  elements.textArea.classList.remove('hidden');
  elements.dropZone.classList.remove('hidden');
}

function showLoading(text) {
  elements.textArea.innerHTML = '<div class="loading-state"><div class="spinner"></div><p></p></div>';
  elements.textArea.querySelector('p').textContent = text;
  elements.textArea.classList.remove('hidden');
  elements.dropZone.classList.add('hidden');
}

/**
 * Hands extracted text to the player, resuming from a saved position if any.
 * `positionKey` identifies the document for resume (URL or file_upload://name).
 */
async function startReading(text, positionKey, loading) {
  if (!text) return showMessage('No text found in this PDF.', 'It may be scanned images, which have no text to read.');
  reading = { text, positionKey, loading };
  elements.playerControls.classList.remove('hidden');
  await sendInit((await getSavedPosition(positionKey))?.index || 0);
}

// The tab id lets the background stop playback when the viewer is closed
function sendInit(index) {
  playerTabId = uiState.tabId = myTabId; // set first: the INIT's own update must be accepted
  return shared.sendCommand('INIT', { text: reading.text, index, tabId: playerTabId, tabUrl: reading.positionKey, autoPlay: true, loading: reading.loading });
}

async function handleLocalFile(file) {
  try {
    showLoading('Extracting text…');
    await readPdf(new Uint8Array(await file.arrayBuffer()), `file_upload://${file.name}`);
  } catch (err) {
    console.error('Local PDF extraction failed:', err);
    showMessage('Could not read this PDF.', err.message);
  }
}

async function loadPdfFromSource(sourceUrl) {
  try {
    showLoading('Loading PDF…');

    let pdfData = sourceUrl;
    if (!sourceUrl.startsWith('file://')) {
      const origins = [sitePattern(sourceUrl)];
      if (!(await chrome.permissions.contains({ origins }))) {
        // permissions.request() only works inside a user gesture, so ask via a button.
        await new Promise((resolve, reject) => {
          elements.textArea.innerHTML = `
            <div class="error-state">
              <p class="placeholder-text">Allow access to this site so the PDF can be downloaded.</p>
              <button id="btnGrantAccess" class="retry-btn">Allow access</button>
            </div>`;
          document.getElementById('btnGrantAccess').onclick = () => {
            chrome.permissions.request({ origins }).then((granted) => {
              if (!granted) return reject(new Error('Host permission denied. Please allow access to this site to load the PDF.'));
              showLoading('Loading PDF…');
              resolve();
            }, reject);
          };
        });
      }
      const response = await fetch(sourceUrl);
      if (!response.ok) throw new Error(`The server answered HTTP ${response.status}.`);
      pdfData = new Uint8Array(await response.arrayBuffer());
    }
    showLoading('Extracting text…');
    await readPdf(pdfData, sourceUrl);
  } catch (err) {
    console.error('PDF load failed:', err);
    showMessage('Failed to load the PDF.', err.message);
  }
}

// --- Initialization ---
await shared.loadSharedSettings(uiState, elements);
shared.applyTheme(uiState.settings.theme);
shared.setupVoiceSelection(uiState, elements);
shared.wireSettingsListeners(uiState, elements, { onHighlightModeChange: () => shared.rerender(uiState, elements) });
// Another tab took the player since: hand this PDF back, where it was
shared.wirePlayerControls(uiState, elements, () => reading && playerTabId !== myTabId && !!sendInit(uiState.currentIndex));

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== 'UPDATE_UI' || !msg.state) return;
  playerTabId = msg.state.tabId;
  // Another tab's reading must not replace this PDF's text
  if (msg.state.tabId === myTabId) shared.handleUpdateUI(uiState, msg.state, elements);
});

// --- Drag and drop / browse ---
const isPdf = (file) => file && (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)); // some drags carry no MIME type
elements.btnBrowse.onclick = (e) => {
  e.stopPropagation(); // the drop zone would open the picker a second time
  elements.fileInput.click();
};
elements.dropZone.onclick = () => elements.fileInput.click();
elements.fileInput.onchange = (e) => e.target.files[0] && handleLocalFile(e.target.files[0]);
elements.dropZone.ondragover = (e) => {
  e.preventDefault();
  elements.dropZone.classList.add('dragover');
};
elements.dropZone.ondragleave = () => elements.dropZone.classList.remove('dragover');
elements.dropZone.ondrop = (e) => {
  e.preventDefault();
  elements.dropZone.classList.remove('dragover');
  const file = e.dataTransfer.files[0];
  if (isPdf(file)) handleLocalFile(file);
  else elements.dropZone.querySelector('.drop-zone-text').textContent = "That isn't a PDF. Drop a PDF file, or click to browse.";
};

const pdfUrl = new URLSearchParams(location.search).get('url');
if (!pdfUrl) {
  elements.textArea.classList.add('hidden');
  elements.dropZone.classList.remove('hidden');
} else if (!URL.canParse(pdfUrl)) {
  showMessage('Invalid PDF URL.');
} else if (pdfUrl.startsWith('file://') && !(await chrome.extension.isAllowedFileSchemeAccess())) {
  // Firefox never grants extensions file:// access; Chrome does only when the user enables it
  showMessage('Local PDF blocked by the browser.',
    'Drop the PDF below to read it. In Chrome you can instead enable "Allow access to file URLs" for this extension in its details page.');
} else {
  loadPdfFromSource(pdfUrl);
}

// Speech starts once the first pages are converted; the rest follows in larger batches
const FIRST_BATCH = 4; // the text stream converts a page once the 2 after it are known
const BATCH = 20;
let extraction = null; // pdf.js loading task of the PDF being read in

/**
 * Extracts the PDF batch by batch and reads it as it goes: the first finished paragraphs start
 * the player, the rest is appended while it speaks. Throws only before reading has started.
 */
async function readPdf(source, positionKey) {
  extraction?.destroy(); // another PDF was still loading: this one replaces it
  const param = (source instanceof Uint8Array) ? { data: source } : { url: source };
  const task = extraction = pdfjsLib.getDocument({ ...param, isEvalSupported: false });
  let started = false;
  try {
    const pdf = await task.promise;
    const stream = createPdfTextStream();
    for (let first = 1; first <= pdf.numPages;) {
      const last = Math.min(pdf.numPages, first + (started ? BATCH : FIRST_BATCH) - 1);
      // Requested at once: the pdf.js worker pipelines them instead of one round trip each
      const pages = await Promise.all(Array.from({ length: last - first + 1 }, async (_, i) => {
        const page = await pdf.getPage(first + i);
        return { height: page.view[3] - page.view[1], items: (await page.getTextContent()).items };
      }));
      first = last + 1;
      const loading = first <= pdf.numPages;
      const text = [stream.push(pages), !loading && stream.end()].filter(Boolean).join('\n');
      if (!started) {
        if (!text && loading) continue; // no finished paragraph yet
        started = true;
        await startReading(text, positionKey, loading); // no text only when it's the whole PDF: says so
      } else if (text || !loading) {
        if (text) reading.text += `\n${text}`;
        reading.loading = loading;
        await shared.sendCommand('APPEND', { text, tabId: myTabId, loading }); // ignored if another tab took the player
      }
    }
  } catch (err) {
    if (task !== extraction) return; // replaced by another PDF: destroying it is what failed here
    if (!started) throw err;
    // Reading already: keep what was loaded, and say the rest is missing
    console.error('PDF extraction failed partway:', err);
    reading.loading = false;
    shared.sendCommand('APPEND', { text: '', tabId: myTabId, loading: false });
    const note = document.createElement('p');
    note.className = 'placeholder-text';
    note.textContent = `The rest of this PDF couldn't be loaded: ${err.message}`;
    elements.textArea.append(note);
  } finally {
    task.destroy(); // only the text is kept: free the parsed document and its worker
    if (extraction === task) extraction = null;
  }
}
