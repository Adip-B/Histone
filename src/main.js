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
import { createSpool, onWind } from './modules/shared/spool.js';
import { system } from './modules/system.js';
import { terminal } from './modules/terminal.js';

const home = createHome({
  others: () =>
    visibleModules(settings)
      .map((id) => MODULES.find((module) => module.id === id))
      .filter((module) => module.glance),
  open: (module) => show(module),
});
const MODULES = [home, nowPlaying, terminal, system, networkProbe];

const spoolBox = document.getElementById('brand-spool');
const list = document.getElementById('module-list');
const footer = document.getElementById('sidebar-footer');
const stage = document.querySelector('.stage');
const stageTitle = document.getElementById('stage-title');
const stageView = document.getElementById('stage-view');

let settings = null;
let active = null;

const settingsPage = createSettings({
  modules: MODULES,
  current: () => settings,
  apply: applySettings,
});

const buttons = new Map([...MODULES, settingsPage].map((module) => [module.id, navButton(module)]));

/* ----------------------------------------------------------------- Spool */

// The app's icon. It turns a little when something happens in a module.
const spool = createSpool({ width: 40, height: 40, columns: 40 });

function startSpool() {
  spoolBox.append(spool.element);
  spool.draw();
  spool.spin(2);
  spoolBox.addEventListener('pointerenter', () => spool.spin(1.6));
  onWind(({ text, push }) => {
    spool.feed(text);
    spool.spin(push);
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', spool.repaint);
  document.addEventListener('settings:applied', spool.repaint);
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

function renderSidebar() {
  list.replaceChildren(
    ...visibleModules(settings).map((id) => {
      const item = document.createElement('li');
      item.append(buttons.get(id));
      return item;
    }),
  );
  // Without their names, the icons need an explanation.
  for (const button of buttons.values()) {
    button.title = settings.compactSidebar ? button.lastChild.textContent : '';
  }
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
  const { dataset } = root;
  dataset.theme = settings.theme ?? 'auto';
  dataset.accent = settings.accentColor ?? 'graphite';
  dataset.density = settings.uiDensity ?? 'comfortable';
  document.body.classList.toggle('sidebar-compact', Boolean(settings.compactSidebar));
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
  startSpool();
  show(MODULES.find(({ id }) => id === settings.defaultModule));
}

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

// As in other Mac apps.
window.addEventListener('keydown', (event) => {
  if (event.key !== ',' || !event.metaKey || event.ctrlKey || event.altKey) return;
  event.preventDefault();
  if (!isConfirming()) show(settingsPage);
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
