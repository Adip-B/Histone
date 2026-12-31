// The two panels that open from the terminal's status line: history, which works
// like fzf with the newest command next to the prompt, and workspaces.
// They only draw; what the buttons do is passed in by terminal.js.

import { ICONS } from '../shared/icons.js';

/** Closes the panel that is open, as there is only room for one. */
let closeOther = null;

/** Shows and hides `panel`, which belongs to `button`. */
function createPopover(button, panel, { onOpen, onClose }) {
  const isOpen = () => !panel.hidden;

  function open() {
    if (isOpen()) return;
    closeOther?.();
    closeOther = () => close({ refocus: false });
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
 * actions: getHistory() => string[], use(command, { run }) => Promise<string?>
 * (a message if it couldn't), clear(), onClose()
 */
export function createHistoryPopover(button, panel, actions) {
  panel.innerHTML = `
    <h3 class="frame-title">History</h3>
    <ul class="popover-list is-upwards"></ul>
    <p class="popover-empty"></p>
    <div class="popover-rule">
      <span role="status"></span>
      <button class="text-button" type="button">Clear</button>
    </div>
    <label class="prompt">
      <input class="field" type="search" placeholder="Search history" aria-label="Search history" spellcheck="false" autocomplete="off" />
    </label>
  `;
  const search = panel.querySelector('input');
  const list = panel.querySelector('ul');
  const empty = panel.querySelector('.popover-empty');
  const status = panel.querySelector('[role=status]');
  const clear = panel.querySelector('.text-button');

  function render() {
    const history = actions.getHistory();
    const wanted = search.value.trim().toLowerCase();
    const found = history.filter((command) => command.toLowerCase().includes(wanted));

    list.replaceChildren(
      ...found.map((command) => {
        const insert = element('button', 'popover-item is-command', command);
        insert.title = command;
        insert.addEventListener('click', (event) => use(command, event.metaKey));
        const run = iconButton(ICONS.play, 'Run now');
        run.addEventListener('click', () => use(command, true));
        const row = element('li', 'popover-row');
        row.append(insert, run);
        return row;
      }),
    );
    empty.hidden = found.length > 0;
    empty.textContent = history.length ? 'No matches' : 'Commands you run in this tab show up here.';
    status.textContent = history.length ? `${found.length}/${history.length}` : '';
    clear.hidden = !history.length;
    list.scrollTop = list.scrollHeight;
  }

  async function use(command, run) {
    const problem = await actions.use(command, { run });
    if (problem) status.textContent = problem;
    else popover.close();
  }

  search.addEventListener('input', render);
  clear.addEventListener('click', () => {
    actions.clear();
    render();
    search.focus();
  });
  panel.addEventListener('keydown', (event) => {
    const items = [...list.querySelectorAll('.popover-item')];
    const at = items.indexOf(document.activeElement);
    // The prompt comes after the last row.
    if (event.key === 'ArrowUp') items[at < 0 ? items.length - 1 : Math.max(0, at - 1)]?.focus();
    else if (event.key === 'ArrowDown') (at < 0 ? search : (items[at + 1] ?? search)).focus();
    else if (event.key === 'Enter' && event.target === search && items.length) {
      items.at(-1).dispatchEvent(new MouseEvent('click', { metaKey: event.metaKey }));
    } else return;
    event.preventDefault();
  });

  const popover = createPopover(button, panel, {
    onOpen() {
      search.value = '';
      render();
      search.focus();
    },
    onClose: actions.onClose,
  });
  return { ...popover, render };
}

/**
 * actions: getState() => TerminalPersistedState, save(name), restore(saved),
 * remove(saved), setAutoRestore(on), onClose(). All but the first return
 * promises that fail with a message.
 */
export function createWorkspacesPopover(button, panel, actions) {
  panel.innerHTML = `
    <h3 class="frame-title">Workspaces</h3>
    <ul class="popover-list"></ul>
    <p class="popover-empty">Save your open tabs, with their groups, folders and history, to get them back in one click.</p>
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
  const list = panel.querySelector('ul');
  const empty = panel.querySelector('.popover-empty');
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
    autoRestore.checked = isOn;
    renderSave();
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
  autoRestore.addEventListener('change', () => {
    attempt(() => actions.setAutoRestore(autoRestore.checked));
  });

  const popover = createPopover(button, panel, {
    onOpen() {
      name.value = '';
      problem.hidden = true;
      render();
      name.focus();
    },
    onClose: actions.onClose,
  });
  return popover;
}
