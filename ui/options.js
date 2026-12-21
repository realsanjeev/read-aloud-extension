import * as shared from './ui-shared.js';

const elements = shared.getElements();
const uiState = shared.createBaseState();

await shared.loadSharedSettings(uiState, elements);
shared.applyTheme(uiState.settings.theme);
shared.setupVoiceSelection(uiState, elements);
shared.wireSettingsListeners(uiState, elements);

// The bindings as they are now: the user may have changed or cleared them
const commands = await chrome.commands.getAll();
elements.shortcuts.replaceChildren(...commands.filter(c => c.name !== '_execute_action').map(({ description, shortcut }) => {
  const row = document.createElement('div');
  row.className = 'shortcut-row';
  const keys = document.createElement('span');
  keys.append(...(shortcut ? shortcut.split('+').flatMap((k, i) => {
    const kbd = document.createElement('kbd');
    kbd.textContent = { Period: '.', Comma: ',' }[k] ?? k;
    return i ? [' + ', kbd] : [kbd];
  }) : ['Not set']));
  row.append(keys, description);
  return row;
}));
