// Settings: how the app looks, and what its sidebar shows.
//
// Every change applies and is saved at once. main.js passes in the modules and the
// function that applies settings, because only it knows the sidebar.

import { moveTo, visibleModules } from './shared/arrangement.js';
import { installedFonts } from './shared/fonts.js';
import { ICONS } from './shared/icons.js';
import { describeShortcut, shortcutOf } from './shared/shortcut.js';
import { NORMAL, zoomBy } from './shared/zoom.js';

const { invoke } = window.__TAURI__.core;

/** The choices, each as [value, label]. The first ones are the defaults. */
const CHOICES = {
  theme: [
    ['auto', 'System'],
    ['light', 'Light'],
    ['dark', 'Dark'],
  ],
  accentColor: [
    ['graphite', 'Graphite'],
    ['blue', 'Blue'],
    ['indigo', 'Indigo'],
    ['emerald', 'Emerald'],
    ['amber', 'Amber'],
    ['mono', 'Monochrome'],
    ['custom', 'Your own'],
  ],
  uiDensity: [
    ['comfortable', 'Comfortable'],
    ['compact', 'Compact'],
  ],
  homePicture: [
    ['last', 'Last shown'],
    ['new', 'New each time'],
    ['still', 'Still'],
  ],
  cursorStyle: [
    ['block', 'Block'],
    ['bar', 'Bar'],
    ['underline', 'Underline'],
  ],
};

const segments = (key, title) => `
  <div class="settings-row">
    <span id="settings-${key}">${title}</span>
    <div class="segments" role="group" aria-labelledby="settings-${key}">
      ${CHOICES[key]
        .map(([value, label]) => `<button type="button" data-key="${key}" data-value="${value}">${label}</button>`)
        .join('')}
    </div>
  </div>`;

const checkbox = (key, title) => `
  <div class="settings-row">
    <label for="settings-${key}">${title}</label>
    <span class="switch"><input id="settings-${key}" data-switch="${key}" type="checkbox" role="switch" /></span>
  </div>`;

const stepper = (key, title, place) => `
  <div class="settings-row">
    <span id="settings-${key}">${title}</span>
    <div class="segments stepper" role="group" aria-labelledby="settings-${key}">
      <button type="button" data-zoom="${key}" data-by="-1" aria-label="Smaller" title="Smaller (⌘- ${place})">-</button>
      <output data-size="${key}"></output>
      <button type="button" data-zoom="${key}" data-by="1" aria-label="Larger" title="Larger (⌘+ ${place})">+</button>
    </div>
  </div>`;

const TEMPLATE = `
  <div class="settings">
    <div class="settings-column">
      <section class="card settings-card" aria-labelledby="settings-appearance">
        <h3 class="frame-title" id="settings-appearance">Appearance</h3>
        ${segments('theme', 'Theme')}
        <div class="settings-row">
          <span id="settings-accent">Accent color</span>
          <div class="swatches" role="group" aria-labelledby="settings-accent">
            ${CHOICES.accentColor
              .map(
                ([value, label]) =>
                  `<button class="swatch" type="button" data-key="accentColor" data-value="${value}" title="${label}" aria-label="${label}" style="--swatch: var(--${value})"></button>`,
              )
              .join('')}
          </div>
        </div>
        <div class="settings-row" data-ref="hueRow">
          <label for="settings-hue">Your color</label>
          <input class="hue" id="settings-hue" data-ref="hue" type="range" min="0" max="359" />
        </div>
        <div class="settings-row">
          <label for="settings-font">Font</label>
          <span class="select"><select id="settings-font" data-ref="font"></select>${ICONS.down}</span>
        </div>
        ${stepper('interfaceZoom', 'Interface size', 'outside the Terminal')}
        ${segments('uiDensity', 'Interface density')}
        ${checkbox('asciiArtwork', 'Album art as ASCII')}
        ${checkbox('tintArtwork', 'Tint album art with the accent color')}
      </section>

      <section class="card settings-card" aria-labelledby="settings-home">
        <h3 class="frame-title" id="settings-home">Home</h3>
        <div class="settings-row">
          <label for="settings-name">Your name</label>
          <input class="field settings-name" id="settings-name" data-ref="name" type="text" maxlength="40" placeholder="For a greeting" autocomplete="off" spellcheck="false" />
        </div>
        ${segments('homePicture', 'Animation')}
      </section>

      <section class="card settings-card" aria-labelledby="settings-modules">
        <h3 class="frame-title" id="settings-modules">Sidebar &amp; Modules</h3>
        <div class="settings-row">
          <label for="settings-default">Open at launch</label>
          <span class="select"><select id="settings-default" data-ref="startup"></select>${ICONS.down}</span>
        </div>
        ${checkbox('compactSidebar', 'Compact sidebar')}
        <ul class="arrange" data-ref="list" aria-label="Order and visibility"></ul>
      </section>
    </div>

    <div class="settings-column">
      <section class="card settings-card" aria-labelledby="settings-terminal">
        <h3 class="frame-title" id="settings-terminal">Terminal</h3>
        ${checkbox('verticalTabs', 'Vertical tabs')}
        ${stepper('terminalZoom', 'Text size', 'in the Terminal')}
        ${segments('cursorStyle', 'Cursor')}
        ${checkbox('cursorBlink', 'Blinking cursor')}
        ${checkbox('markErrors', 'Highlight requests that failed (4xx, 5xx)')}
        ${checkbox('hideNotModified', 'Hide requests answered with 304')}
        ${checkbox('notifyWhenDone', 'Notify when long commands end')}
        <div class="settings-row">
          <label for="settings-editor">Open files in</label>
          <span class="select"><select id="settings-editor" data-ref="editor"></select>${ICONS.down}</span>
        </div>
        ${checkbox('gpuDrawing', 'Draw with the graphics chip')}
      </section>

      <section class="card settings-card" aria-labelledby="settings-visor">
        <h3 class="frame-title" id="settings-visor">Visor</h3>
        <p class="settings-about">Slides Histone down from the top of the screen, from any app, and up again.</p>
        <div class="settings-row">
          <span id="settings-shortcut">Shortcut</span>
          <div class="settings-buttons" role="group" aria-labelledby="settings-shortcut">
            <button class="text-button settings-keys" data-ref="keys" type="button"></button>
            <button class="text-button" data-ref="keysOff" type="button">Turn Off</button>
            <button class="text-button" data-ref="tryVisor" type="button">Try</button>
          </div>
        </div>
        <p class="settings-about is-bad" data-ref="keysProblem" role="status" hidden></p>
      </section>
    </div>

    <footer class="settings-footer">
      <p data-ref="error" role="status"></p>
      <button class="text-button" data-ref="reset" type="button">Reset to Defaults</button>
    </footer>
  </div>
`;

export function createSettings({ modules, current, apply }) {
  let refs = null; // Only while on the stage
  let rows = new Map(); // By module
  let dragged = null; // The module being dragged
  let gap = null; // Where it would land
  let saving = Promise.resolve();
  let isRecording = false; // Waits for the keys of the visor

  /* ------------------------------------------------------------ Lifecycle */

  function mount(container) {
    container.innerHTML = TEMPLATE;
    refs = { view: container.firstElementChild };
    for (const element of container.querySelectorAll('[data-ref]')) {
      refs[element.dataset.ref] = element;
    }
    rows = new Map(modules.map((module) => [module.id, createRow(module)]));

    refs.view.addEventListener('click', ({ target }) => {
      const choice = target.closest('[data-key]');
      if (choice) change({ [choice.dataset.key]: choice.dataset.value });
      const { zoom, by } = target.closest('[data-zoom]')?.dataset ?? {};
      if (zoom) change({ [zoom]: zoomBy(zoom, current()[zoom] ?? NORMAL, Number(by)) });
    });
    refs.view.addEventListener('change', ({ target }) => {
      if (target.dataset.switch) change({ [target.dataset.switch]: target.checked });
    });
    refs.startup.addEventListener('change', () => change({ defaultModule: refs.startup.value }));
    refs.font.append(new Option('Standard', 'system'), ...installedFonts().map((name) => new Option(name, name)));
    refs.font.addEventListener('change', () => change({ font: refs.font.value }));
    refs.editor.append(new Option('First one found', 'auto'));
    invoke('editors_list').then((editors) => {
      refs?.editor.append(...editors.map((name) => new Option(name, name)));
      render();
    }, console.error);
    refs.editor.addEventListener('change', () => change({ editor: refs.editor.value }));
    refs.keys.addEventListener('click', () => record(!isRecording));
    refs.keys.addEventListener('blur', () => record(false));
    refs.keys.addEventListener('keydown', press);
    refs.keysOff.addEventListener('click', () => change({ visorShortcut: '' }));
    refs.tryVisor.addEventListener('click', () => invoke('visor_toggle').catch(console.error));
    refs.name.addEventListener('change', () => change({ userName: refs.name.value.trim() }));
    // Shows at once, but is only saved when the slider is let go.
    refs.hue.addEventListener('input', () => apply({ ...current(), customHue: Number(refs.hue.value) }));
    refs.hue.addEventListener('change', () => change({ customHue: Number(refs.hue.value) }));
    refs.reset.addEventListener('click', reset);
    refs.list.addEventListener('dragover', dragOver);
    refs.list.addEventListener('dragleave', (event) => {
      if (!refs.list.contains(event.relatedTarget)) showGap(null);
    });
    refs.list.addEventListener('drop', drop);
    render();
    checkShortcut();
  }

  function unmount() {
    refs = null;
    rows.clear();
    dragged = null;
    isRecording = false;
  }

  /* -------------------------------------------------------------- Changing */

  function change(changes) {
    const settings = apply({ ...current(), ...changes });
    render();
    store(() => invoke('settings_save', { settings }));
    if ('visorShortcut' in changes) checkShortcut();
  }

  /** Another app may have the same one. */
  async function checkShortcut() {
    await saving;
    const problem = await invoke('visor_problem').catch(() => null);
    if (!refs) return;
    refs.keysProblem.hidden = !problem;
    if (problem) refs.keysProblem.textContent = 'This one doesn\'t work. Another app may use it already';
  }

  function record(isOn) {
    isRecording = isOn;
    render();
  }

  /** While it is recording, the next keys are the shortcut. */
  function press(event) {
    if (!isRecording || event.key === 'Tab') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') return record(false);
    const visorShortcut = shortcutOf(event);
    if (!visorShortcut) return;
    isRecording = false;
    change({ visorShortcut });
  }

  async function reset() {
    const defaults = await store(() => invoke('settings_reset'));
    if (!defaults) return;
    apply(defaults);
    render();
    checkShortcut();
  }

  /** One after the other, so that the last change is also the last one saved. */
  function store(action) {
    saving = saving.then(async () => {
      let message = '';
      let result = null;
      try {
        result = await action();
      } catch (error) {
        message = `Could not save: ${error}`;
      }
      if (refs) refs.error.textContent = message;
      return result;
    });
    return saving;
  }

  function move(id, to) {
    const { moduleOrder } = current();
    const order = moveTo(moduleOrder, id, to);
    if (order.join() !== moduleOrder.join()) change({ moduleOrder: order });
  }

  function setVisible(id, isVisible) {
    const others = current().hiddenModules.filter((other) => other !== id);
    change({ hiddenModules: isVisible ? others : [...others, id] });
  }

  /* --------------------------------------------------------------- Drawing */

  function createRow({ id, title, icon }) {
    const row = document.createElement('li');
    row.draggable = true;
    row.innerHTML = `<span class="arrange-handle">${ICONS.handle}</span><span class="arrange-icon">${icon}</span>
      <span class="arrange-name"></span>
      <button class="terminal-button" type="button">${ICONS.up}</button>
      <button class="terminal-button" type="button">${ICONS.down}</button>
      <span class="switch"><input type="checkbox" role="switch" /></span>`;
    row.querySelector('.arrange-name').textContent = title;
    const [up, down] = row.querySelectorAll('button');
    const toggle = row.querySelector('input');
    up.title = `Move ${title} up`;
    down.title = `Move ${title} down`;
    for (const button of [up, down]) button.setAttribute('aria-label', button.title);
    toggle.setAttribute('aria-label', `Show ${title}`);

    const step = (button, other, gapFrom) => {
      button.addEventListener('click', () => {
        move(id, gapFrom(current().moduleOrder.indexOf(id)));
        // Moving the row took the focus away.
        (button.disabled ? other : button).focus();
      });
    };
    step(up, down, (index) => index - 1);
    step(down, up, (index) => index + 2);
    toggle.addEventListener('change', () => setVisible(id, toggle.checked));

    row.addEventListener('dragstart', (event) => {
      dragged = id;
      event.dataTransfer.effectAllowed = 'move';
      // Without any data, the web view doesn't start dragging.
      event.dataTransfer.setData('text/plain', title);
      row.classList.add('is-dragged');
    });
    row.addEventListener('dragend', () => {
      dragged = null;
      row.classList.remove('is-dragged');
      showGap(null);
    });
    return { row, up, down, toggle };
  }

  function render() {
    if (!refs) return;
    const settings = current();
    for (const button of refs.view.querySelectorAll('[data-key]')) {
      const { key, value } = button.dataset;
      button.setAttribute('aria-pressed', String(settings[key] === value));
    }
    for (const box of refs.view.querySelectorAll('[data-switch]')) {
      box.checked = Boolean(settings[box.dataset.switch]);
    }

    for (const output of refs.view.querySelectorAll('[data-size]')) {
      output.textContent = `${settings[output.dataset.size] ?? NORMAL}%`;
    }
    for (const button of refs.view.querySelectorAll('[data-zoom]')) {
      const { zoom, by } = button.dataset;
      const size = settings[zoom] ?? NORMAL;
      button.disabled = zoomBy(zoom, size, Number(by)) === size;
    }
    refs.hueRow.hidden = settings.accentColor !== 'custom';
    refs.hue.value = settings.customHue ?? 200;
    refs.name.value = settings.userName ?? '';
    refs.font.value = settings.font ?? 'system';
    // One that has been removed from this Mac since.
    if (refs.font.selectedIndex < 0) refs.font.value = 'system';

    refs.editor.value = settings.editor ?? 'auto';
    if (refs.editor.selectedIndex < 0) refs.editor.value = 'auto';
    const { visorShortcut = '' } = settings;
    refs.keys.textContent = isRecording
      ? 'Press the keys…'
      : visorShortcut
        ? describeShortcut(visorShortcut)
        : 'Off';
    refs.keys.title = isRecording ? 'Escape keeps the old one' : 'Click to change it';
    refs.keys.ariaPressed = String(isRecording);
    refs.keysOff.hidden = !visorShortcut;

    const visible = visibleModules(settings);
    const { moduleOrder } = settings;
    const elements = moduleOrder.map((id) => rows.get(id).row);
    // Only if it changed, because it interrupts focus and pointer.
    if (elements.some((row, index) => refs.list.children[index] !== row)) {
      refs.list.replaceChildren(...elements);
    }
    moduleOrder.forEach((id, index) => {
      const { row, up, down, toggle } = rows.get(id);
      const isVisible = visible.includes(id);
      const isLast = isVisible && visible.length === 1;
      up.disabled = index === 0;
      down.disabled = index === moduleOrder.length - 1;
      toggle.checked = isVisible;
      toggle.disabled = isLast;
      // On the wrapper, because a disabled switch gets no pointer events.
      toggle.parentElement.title = isLast ? 'At least one module has to stay visible' : '';
      row.classList.toggle('is-off', !isVisible);
    });

    refs.startup.replaceChildren(
      ...visible.map((id) => new Option(modules.find((module) => module.id === id).title, id)),
    );
    refs.startup.value = settings.defaultModule;
  }

  /* -------------------------------------------------------------- Dragging */

  function dragOver(event) {
    if (!dragged) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const children = [...refs.list.children];
    const below = children.findIndex((row) => {
      const { top, height } = row.getBoundingClientRect();
      return event.clientY < top + height / 2;
    });
    showGap(below < 0 ? children.length : below);
  }

  function drop(event) {
    if (!dragged) return;
    event.preventDefault();
    const [id, to] = [dragged, gap];
    showGap(null);
    if (to !== null) move(id, to);
  }

  /** Draws a line where the module would land, unless that is where it is. */
  function showGap(to) {
    gap = to;
    const { moduleOrder } = current();
    const from = moduleOrder.indexOf(dragged);
    const isElsewhere = to !== null && to !== from && to !== from + 1;
    moduleOrder.forEach((id, index) => {
      const { classList } = rows.get(id)?.row ?? {};
      classList?.toggle('drop-above', isElsewhere && index === to);
      classList?.toggle('drop-below', isElsewhere && index === to - 1 && to === moduleOrder.length);
    });
  }

  return { id: 'settings', title: 'Settings', icon: ICONS.settings, mount, unmount, render, change };
}
