// App shell: the module registry, the sidebar, the stage and the look of it all.
//
// To add a utility, write modules/<name>.js and add it to MODULES. A module is
// an object with:
//
//   id       unique, short
//   title    shown in the sidebar and above the stage
//   icon     one of shared/icons.js
//   mount    (container) => void   build the view and start listening
//   unmount  () => void            leave the stage; keep running only what should
//   render   () => void            draw the current state again
//   fillsStage  optional; the module brings its own bar and wants all the room
//   glance   optional; (show) => stop   its line on Home: call show whenever there is
//            news, until stop is called, with { text, detail, action } where the last
//            two are optional and an action is { icon, label, run }
//
// Its place in the sidebar comes from the settings. New ones appear at the end.

import { createHome } from './modules/home.js';
import { networkProbe } from './modules/network-probe.js';
import { nowPlaying } from './modules/now-playing.js';
import { createSettings } from './modules/settings.js';
import { tidy, visibleModules } from './modules/shared/arrangement.js';
import { decode } from './modules/shared/ascii.js';
import { isConfirming } from './modules/shared/confirm.js';
import { createLogo } from './modules/shared/logo.js';
import { NORMAL, stepsOf, zoomAfter } from './modules/shared/zoom.js';
import { system } from './modules/system.js';
import { terminal } from './modules/terminal.js';

const home = createHome({
  others: () =>
    visibleModules(settings)
      .map((id) => MODULES.find((module) => module.id === id))
      .filter((module) => module.glance),
  open: (module) => show(module),
  current: () => settings,
});
const MODULES = [home, nowPlaying, terminal, system, networkProbe];

const logoBox = document.getElementById('brand-logo');
const list = document.getElementById('module-list');
const footer = document.getElementById('sidebar-footer');
const stage = document.querySelector('.stage');
const stageTitle = document.getElementById('stage-title');
const stageView = document.getElementById('stage-view');

let settings = null;
let active = null;
let shownModules = null; // In the sidebar, as one text

const settingsPage = createSettings({
  modules: MODULES,
  current: () => settings,
  apply: applySettings,
});

const buttons = new Map([...MODULES, settingsPage].map((module) => [module.id, navButton(module)]));

/* ------------------------------------------------------------------ Logo */

function showLogo() {
  const logo = createLogo({ size: 28, columns: 28, colors: 'logo' });
  logoBox.append(logo.element);
  logo.draw();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', logo.repaint);
  document.addEventListener('settings:applied', logo.repaint);
}

/* --------------------------------------------------------------- Sidebar */

function navButton(module) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'nav-item';
  button.innerHTML = `${module.icon}<span></span>`;
  button.lastChild.textContent = module.title;
  button.setAttribute('aria-label', module.title);
  button.addEventListener('click', () => show(module));
  return button;
}

/** With less than this, the names in the sidebar would take too much of the window. */
const isNarrow = matchMedia('(width < 640px)');

function renderSidebar() {
  const isCompact = Boolean(settings.compactSidebar) || isNarrow.matches;
  document.body.classList.toggle('sidebar-compact', isCompact);
  // Without their names, the icons need an explanation.
  for (const button of buttons.values()) {
    button.title = isCompact ? button.lastChild.textContent : '';
  }

  const ids = visibleModules(settings);
  if (ids.join() === shownModules) return;
  shownModules = ids.join();
  list.replaceChildren(
    ...ids.map((id) => {
      const item = document.createElement('li');
      item.append(buttons.get(id));
      return item;
    }),
  );
}

function show(module) {
  if (module === active) return;

  active?.unmount();
  stageView.replaceChildren();
  stageView.scrollTop = 0;
  active = module;

  for (const [id, button] of buttons) {
    if (id === module.id) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  stage.classList.toggle('is-filled', Boolean(module.fillsStage));
  decode(stageTitle, module.title);
  module.mount(stageView);
}

/* -------------------------------------------------------------- Settings */

/**
 * Shows the app the way these settings say, at once and without reloading. Gives
 * them back in the form that fits the modules there are. Saving is up to the caller.
 */
export function applySettings(newSettings) {
  settings = tidy(newSettings, MODULES.map(({ id }) => id));

  const { documentElement: root } = document;
  Object.assign(root.dataset, {
    theme: settings.theme ?? 'auto',
    accent: settings.accentColor ?? 'graphite',
    density: settings.uiDensity ?? 'comfortable',
    interfaceZoom: settings.interfaceZoom ?? NORMAL,
    terminalZoom: settings.terminalZoom ?? NORMAL,
    cursorStyle: settings.cursorStyle ?? 'block',
    cursorBlink: settings.cursorBlink ?? true,
    gpuDrawing: settings.gpuDrawing ?? true,
    hideNotModified: settings.hideNotModified ?? false,
    markErrors: settings.markErrors ?? true,
    notifyWhenDone: settings.notifyWhenDone ?? true,
    editor: settings.editor ?? 'auto',
  });
  root.style.setProperty('--custom-hue', settings.customHue ?? 200);
  const { font = 'system' } = settings;
  for (const name of ['--font', '--font-terminal']) {
    if (font === 'system') root.style.removeProperty(name);
    else root.style.setProperty(name, `'${font}', ui-monospace, Menlo, monospace`);
  }
  root.toggleAttribute('data-vertical-tabs', Boolean(settings.verticalTabs));
  root.toggleAttribute('data-ascii-artwork', Boolean(settings.asciiArtwork));
  root.toggleAttribute('data-tint-artwork', Boolean(settings.tintArtwork));
  renderSidebar();
  // For what can't follow by itself, such as the terminal's own colors.
  document.dispatchEvent(new Event('settings:applied'));
  return settings;
}

async function start() {
  footer.append(buttons.get(settingsPage.id));
  let saved = {};
  try {
    saved = await window.__TAURI__.core.invoke('settings_load');
  } catch (error) {
    console.error('Could not load the settings:', error);
  }
  applySettings(saved);
  showLogo();
  // If the page has only started over, the shells have to get their tabs back.
  const isTerminalBusy = await terminal.isRunning();
  show(isTerminalBusy ? terminal : MODULES.find(({ id }) => id === settings.defaultModule));
}

/* ----------------------------------------------------------------- Visor */

// While the window hangs from the top of the screen, it shows the Terminal, and nothing
// else that would take room from it. visor.rs moves the window.

let beforeVisor = null;

window.__TAURI__.event.listen('visor:down', () => {
  beforeVisor ??= active;
  document.documentElement.toggleAttribute('data-visor', true);
  show(terminal);
  terminal.focus();
});

window.__TAURI__.event.listen('visor:up', () => {
  document.documentElement.toggleAttribute('data-visor', false);
  // Unless the user went somewhere else in the meantime.
  if (beforeVisor && active === terminal) show(beforeVisor);
  beforeVisor = null;
});

// A module can change a setting too: settings:change, with the changes as its detail.
document.addEventListener('settings:change', ({ detail }) => settingsPage.change(detail));

// When the window opens, macOS hands the focus to the first menu or field on the page.
// Nobody asked for the ring around it, so it goes until something is pressed.
const untouched = new AbortController();
for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, () => untouched.abort(), { capture: true, once: true });
}
document.addEventListener('focusin', ({ target }) => target.matches('select') && target.blur(), {
  signal: untouched.signal,
});

isNarrow.addEventListener('change', () => settings && renderSidebar());

// As in other Mac apps. In the Terminal, the sizes are those of its text, see there.
window.addEventListener('keydown', (event) => {
  if (!event.metaKey || event.ctrlKey || event.altKey) return;
  const steps = stepsOf(event);
  if (event.key !== ',' && !steps) return;
  event.preventDefault();
  if (isConfirming()) return;
  if (steps) {
    const interfaceZoom = zoomAfter('interfaceZoom', settings.interfaceZoom ?? NORMAL, steps);
    if (interfaceZoom !== settings.interfaceZoom) settingsPage.change({ interfaceZoom });
  } else show(settingsPage);
});

// The web view would open a dropped file in place of the app.
for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'none';
  });
}

start();
