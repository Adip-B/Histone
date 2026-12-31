// The panel for workspaces, which opens from the terminal's status line. It only
// draws; what the buttons do is passed in by terminal.js.

import { ICONS } from '../shared/icons.js';

/** Shows and hides `panel`, which belongs to `button`. */
function createPopover(button, panel, { onOpen, onClose }) {
  const isOpen = () => !panel.hidden;

  function open() {
    if (isOpen()) return;
    panel.hidden = false;
    button.ariaExpanded = 'true';
    document.addEventListener('pointerdown', onPointerDown, true);
    onOpen();
  }

  function close({ refocus = true } = {}) {
    if (!isOpen()) return;
    panel.hidden = true;
    button.ariaExpanded = 'false';
    document.removeEventListener('pointerdown', onPointerDown, true);
    if (refocus) onClose();
  }

  function onPointerDown({ target }) {
    if (target.closest('.confirm')) return; // A question about what was chosen here
    if (!panel.contains(target) && !button.contains(target)) close({ refocus: false });
  }

  const toggle = () => (isOpen() ? close() : open());
  button.ariaExpanded = 'false';
  button.addEventListener('click', toggle);
  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  });
  return { isOpen, close, toggle };
}

function element(tag, className, text) {
  const made = document.createElement(tag);
  if (tag === 'button') made.type = 'button';
  made.className = className;
  if (text !== undefined) made.textContent = text;
  return made;
}

const count = ({ length }, thing) => `${length} ${thing}${length === 1 ? '' : 's'}`;

function iconButton(icon, label) {
  const button = element('button', 'terminal-button');
  button.innerHTML = icon;
  button.ariaLabel = button.title = label;
  return button;
}

/**
 * actions: getState() => TerminalPersistedState, save(name), restore(saved),
 * remove(saved), setAutoRestore(on), findPresets(), startPreset(preset),
 * forgetPreset(preset), writePreset(), onClose(). All but the first and the last return
 * promises that fail with a message. `startPreset` gives false if nothing was started.
 */
export function createWorkspacesPopover(button, panel, actions) {
  panel.innerHTML = `
    <h3 class="frame-title">Workspaces</h3>
    <ul class="popover-list"></ul>
    <p class="popover-empty">Save your open tabs, with their groups, folders and what is on their screens, to get them back in one click.</p>
    <h3 class="frame-title popover-second">Projects</h3>
    <ul class="popover-list"></ul>
    <p class="popover-empty">A <code>.histone.json</code> in a project's folder starts all of its servers in one click. Open their tabs, then write it down.</p>
    <button class="text-button popover-write" type="button">Write .histone.json from the open tabs</button>
    <p class="popover-error" role="status" hidden></p>
    <label class="switch popover-rule">
      <input type="checkbox" role="switch" />
      Auto-restore last session on launch
    </label>
    <form class="prompt">
      <input class="field" placeholder="Save current arrangement as…" aria-label="Arrangement name" maxlength="60" spellcheck="false" autocomplete="off" />
      <button class="text-button is-strong" disabled>Save</button>
    </form>
  `;
  const form = panel.querySelector('form');
  const name = form.querySelector('input');
  const save = form.querySelector('button');
  const [list, projectList] = panel.querySelectorAll('ul');
  const [empty, noProjects] = panel.querySelectorAll('.popover-empty');
  const write = panel.querySelector('.popover-write');
  const problem = panel.querySelector('.popover-error');
  const autoRestore = panel.querySelector('[role=switch]');

  function render() {
    const { arrangements, auto_restore: isOn } = actions.getState();
    list.replaceChildren(
      ...arrangements.map((saved) => {
        const sizes = [count(saved.tabs, 'tab'), saved.groups.length && count(saved.groups, 'group')];
        const restore = element('button', 'popover-item', saved.name);
        restore.title = `Restore ${saved.name}`;
        restore.append(element('span', 'popover-note', sizes.filter(Boolean).join(', ')));
        restore.addEventListener('click', () => attempt(() => actions.restore(saved), true));
        const remove = iconButton(ICONS.trash, `Delete ${saved.name}`);
        remove.addEventListener('click', () => attempt(() => actions.remove(saved)));
        const row = element('li', 'popover-row');
        row.append(restore, remove);
        return row;
      }),
    );
    empty.hidden = arrangements.length > 0;
    renderProjects();
    autoRestore.checked = isOn;
    renderSave();
  }

  let projects = []; // Read again whenever the panel opens

  async function readProjects() {
    projects = await actions.findPresets();
    renderProjects();
  }

  function renderProjects() {
    projectList.replaceChildren(
      ...projects.map((preset) => {
        const { name: title, folder, tabs, problem: isWrong, isAgreed } = preset;
        const start = element('button', 'popover-item', title);
        start.title = isWrong ? `${folder}/.histone.json: ${isWrong}` : `Start ${title}, from ${folder}`;
        start.append(element('span', 'popover-note', isWrong ? 'can\'t be read' : count(tabs, 'tab')));
        start.addEventListener('click', () => {
          attempt(async () => {
            if (isWrong) throw `${folder}/.histone.json: ${isWrong}`;
            if ((await actions.startPreset(preset)) !== false) popover.close();
            else await readProjects();
          });
        });
        const row = element('li', 'popover-row');
        row.append(start);
        if (isAgreed) {
          const forget = iconButton(ICONS.close, `Take ${title} off the list. The file stays`);
          forget.addEventListener('click', () =>
            attempt(async () => {
              await actions.forgetPreset(preset);
              await readProjects();
            }),
          );
          row.append(forget);
        }
        return row;
      }),
    );
    noProjects.hidden = projects.length > 0;
  }

  function renderSave() {
    const wanted = name.value.trim();
    const exists = actions.getState().arrangements.some((saved) => saved.name === wanted);
    save.disabled = !wanted;
    save.textContent = exists ? 'Replace' : 'Save';
  }

  async function attempt(action, thenClose = false) {
    problem.hidden = true;
    try {
      await action();
      if (thenClose) popover.close();
    } catch (error) {
      problem.textContent = String(error);
      problem.hidden = false;
    }
    render();
  }

  name.addEventListener('input', renderSave);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const wanted = name.value.trim();
    if (!wanted) return;
    attempt(async () => {
      await actions.save(wanted);
      name.value = '';
    });
  });
  write.addEventListener('click', () => {
    attempt(async () => {
      await actions.writePreset();
      await readProjects();
    });
  });
  autoRestore.addEventListener('change', () => {
    attempt(() => actions.setAutoRestore(autoRestore.checked));
  });

  const popover = createPopover(button, panel, {
    onOpen() {
      name.value = '';
      problem.hidden = true;
      render();
      name.focus();
      readProjects().catch(console.error);
    },
    onClose: actions.onClose,
  });
  return popover;
}
