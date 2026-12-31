// Settings: how the app looks, and what its sidebar shows.
//
// Every change applies and is saved at once. main.js passes in the modules and the
// function that applies settings, because only it knows the sidebar.

import { moveTo, visibleModules } from './shared/arrangement.js';
import { ICONS } from './shared/icons.js';
import { LEAST, MOST, NORMAL, zoomBy } from './shared/zoom.js';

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
  ],
  uiDensity: [
    ['comfortable', 'Comfortable'],
    ['compact', 'Compact'],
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

const TEMPLATE = `
  <div class="settings">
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
      ${segments('uiDensity', 'Interface density')}
      ${checkbox('compactSidebar', 'Compact sidebar')}
      ${checkbox('verticalTabs', 'Vertical terminal tabs')}
      <div class="settings-row">
        <span id="settings-zoom">Terminal text size</span>
        <div class="segments stepper" role="group" aria-labelledby="settings-zoom">
          <button type="button" data-zoom="-1" aria-label="Smaller" title="Smaller (⌘- in the Terminal)">-</button>
          <output data-ref="zoom"></output>
          <button type="button" data-zoom="1" aria-label="Larger" title="Larger (⌘+ in the Terminal)">+</button>
        </div>
      </div>
      ${checkbox('asciiArtwork', 'Album art as ASCII')}
      ${checkbox('tintArtwork', 'Tint album art with the accent color')}
    </section>

    <section class="card settings-card" aria-labelledby="settings-modules">
      <h3 class="frame-title" id="settings-modules">Sidebar &amp; Modules</h3>
      <div class="settings-row">
        <label for="settings-default">Open at launch</label>
        <span class="select"><select id="settings-default" data-ref="startup"></select>${ICONS.down}</span>
      </div>
      <ul class="arrange" data-ref="list" aria-label="Order and visibility"></ul>
    </section>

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
      const by = Number(target.closest('[data-zoom]')?.dataset.zoom ?? 0);
      if (by) change({ terminalZoom: zoomBy(current().terminalZoom ?? NORMAL, by) });
    });
    refs.view.addEventListener('change', ({ target }) => {
      if (target.dataset.switch) change({ [target.dataset.switch]: target.checked });
    });
    refs.startup.addEventListener('change', () => change({ defaultModule: refs.startup.value }));
    refs.reset.addEventListener('click', reset);
    refs.list.addEventListener('dragover', dragOver);
    refs.list.addEventListener('dragleave', (event) => {
      if (!refs.list.contains(event.relatedTarget)) showGap(null);
    });
    refs.list.addEventListener('drop', drop);
    render();
  }

  function unmount() {
    refs = null;
    rows.clear();
    dragged = null;
  }

  /* -------------------------------------------------------------- Changing */

  function change(changes) {
    const settings = apply({ ...current(), ...changes });
    render();
    store(() => invoke('settings_save', { settings }));
  }

  async function reset() {
    const defaults = await store(() => invoke('settings_reset'));
    if (!defaults) return;
    apply(defaults);
    render();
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

    const { terminalZoom: zoom = NORMAL } = settings;
    refs.zoom.textContent = `${zoom}%`;
    const [smaller, larger] = refs.view.querySelectorAll('[data-zoom]');
    smaller.disabled = zoom <= LEAST;
    larger.disabled = zoom >= MOST;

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
