// Terminal: login shells in tabs, drawn by xterm.js.
//
// Nothing here runs, and xterm.js isn't even loaded, until the module is opened
// for the first time. From then on the view is only detached when another module
// is on stage, so shells keep running and their screens stay as they were.
//
// It fills the stage like a terminal multiplexer: tabs in the title bar, shells in
// the middle, and a status line below that also holds the buttons.

import { createPortManager } from './ports.js';
import { createCommandRecorder, screenOf } from './terminal/command-recorder.js';
import { readColor, toHex } from './shared/colors.js';
import { isConfirming } from './shared/confirm.js';
import { ICONS } from './shared/icons.js';
import { wind } from './shared/spool.js';
import { createHistoryPopover, createWorkspacesPopover } from './terminal/popovers.js';
import { createWelcome } from './terminal/welcome.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

/** xterm.js and the add-on that fits it to its pane. */
const ENGINE = ['vendor/xterm/xterm.js', 'vendor/xterm/addon-fit.js'];
const SCROLLBACK_LINES = 2000;
const HISTORY_LIMIT = 100;
/** Long enough for a `cd` to have taken effect. */
const SAVE_DELAY_MS = 400;

/** How many lines a shell may use before the welcome makes room. */
const WELCOME_LINES = 4;

/** How long the status line stays lit after the last output. */
const REST_MS = 400;

const TEMPLATE = `
  <div class="terminal-bar" data-tauri-drag-region="deep">
    <div class="terminal-tabs" data-ref="tabs" role="tablist" aria-label="Terminals"></div>
    <button class="terminal-button terminal-add" data-ref="add" type="button" aria-label="New tab" title="New tab (⌘T)">${ICONS.plus}</button>
  </div>
  <div class="terminal-body">
    <div class="terminal-panes" data-ref="panes"></div>
    <aside class="ports" data-ref="portsPanel" aria-label="Ports" hidden></aside>
  </div>
  <div class="terminal-line">
    <span class="terminal-pulse" data-ref="pulse"></span>
    <span class="terminal-folder" data-ref="folder"></span>
    <span class="terminal-branch" data-ref="branch" title="Git branch" hidden></span>
    <button class="line-button terminal-below" data-ref="below" type="button" title="Go to the end" hidden></button>
    <span class="terminal-gap"></span>
    <button class="line-button" data-ref="portsButton" type="button" aria-label="Ports" title="Open ports" aria-expanded="false">${ICONS.ports}ports<span class="count" data-ref="portsCount" hidden></span></button>
    <button class="line-button" data-ref="historyButton" type="button" aria-label="History" title="History (⇧⌘H)" aria-haspopup="dialog">${ICONS.history}history<span class="count" data-ref="historyCount" hidden></span></button>
    <button class="line-button" data-ref="workspacesButton" type="button" aria-label="Workspaces" title="Saved tab arrangements" aria-haspopup="dialog">${ICONS.workspaces}workspaces</button>
    <span class="terminal-size" data-ref="size"></span>
  </div>
  <div class="popover" data-ref="historyPanel" role="dialog" aria-label="History" hidden></div>
  <div class="popover" data-ref="workspacesPanel" role="dialog" aria-label="Workspaces" hidden></div>
`;

let root = null;
let refs = null;
let historyPopover = null;
let workspacesPopover = null;
let portManager = null;
let welcome = null;
let onStage = false;
let ready = null; // Settles when tabs can be opened
let isReady = false;
const tabs = [];
let active = null;

/* ------------------------------------------------------------- Lifecycle */

function mount(container) {
  if (!root) build();
  container.append(root);
  // Colors may have changed while it was away.
  welcome.repaint();
  onStage = true;
  window.addEventListener('keydown', onShortcut, true);
  window.addEventListener('resize', fitActive);
  portManager.resume();

  if (active) activate(active);
  else start();
}

function unmount() {
  onStage = false;
  window.removeEventListener('keydown', onShortcut, true);
  window.removeEventListener('resize', fitActive);
  closePopovers();
  portManager.pause();
  root.remove();
}

function build() {
  root = document.createElement('div');
  root.className = 'terminal';
  root.innerHTML = TEMPLATE;
  refs = {};
  for (const element of root.querySelectorAll('[data-ref]')) {
    refs[element.dataset.ref] = element;
  }
  refs.add.addEventListener('click', () => openTab());
  refs.below.addEventListener('click', () => {
    active?.term.scrollToBottom();
    active?.term.focus();
  });
  welcome = createWelcome(refs.panes);
  buildPopovers();
  portManager = createPortManager(refs.portsPanel, {
    showTab(id) {
      const tab = tabs.find((candidate) => candidate.id === id);
      if (tab) activate(tab);
    },
    countChanged(count) {
      refs.portsCount.textContent = count;
      refs.portsCount.hidden = !count;
      refs.portsButton.ariaLabel = `Ports, ${count} open`;
    },
    toggled(isOpen) {
      refs.portsButton.ariaExpanded = String(isOpen);
      if (!isOpen) active?.term.focus();
    },
  });
  refs.portsButton.addEventListener('click', portManager.toggle);

  new ResizeObserver(fitActive).observe(refs.panes);
  const repaint = () => {
    const theme = readTheme();
    for (const { term } of tabs) term.options.theme = theme;
    welcome.repaint();
  };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', repaint);
  document.addEventListener('settings:applied', repaint);
  window.addEventListener('beforeunload', () => saveSession({ now: true }));
  ready = prepare();
}

async function prepare() {
  await Promise.all([
    ...ENGINE.map(loadScript),
    listen('terminal:data', ({ payload }) => route(payload.id, receive)),
    listen('terminal:exit', ({ payload }) => route(payload.id, end)),
    loadState(),
  ]);
  isReady = true;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`${src} could not be loaded`));
    document.head.append(script);
  });
}

/** Fills an empty view: with the last session the first time, if wanted. */
async function start() {
  await ready;
  // The user may have opened a tab or left in the meantime.
  if (!tabs.length) {
    if (!onStage) return;
    if (!started) welcome.show();
    const { auto_restore: wanted, last_session: last } = persisted;
    if (!started && wanted && last?.tabs.length) openArrangement(last);
    else openTab();
  }
  started = true;
}

/* ------------------------------------------------------------------ Tabs */

/** Opens a tab, as a saved one if given. */
async function openTab({ title = '', cwd = '', history = [] } = {}, { show = true } = {}) {
  // Only the very first time. After that, the tab has to be there at once.
  if (!isReady) await ready;
  const tab = createTab({ title, cwd, history });
  tabs.push(tab);
  if (show) activate(tab);
  else render();
  scheduleSave();

  await afterLayout();
  if (!tabs.includes(tab)) return;
  fitActive();

  const { cols, rows } = tab.term;
  Object.assign(tab, { cols, rows });
  spawning += 1;
  let id;
  try {
    id = await invoke('terminal_spawn', { cols, rows, cwd: cwd || null });
  } catch (error) {
    finish(tab, `Could not start a shell: ${error}`);
    return;
  } finally {
    spawning -= 1;
  }
  if (!tabs.includes(tab)) {
    invoke('terminal_kill', { id });
    if (!spawning) early.length = 0;
    return;
  }
  tab.id = id;
  for (const [from, handle] of early.splice(0)) route(from, handle);
  // Whatever happened to the tab in the meantime.
  syncSize(tab);
  sendInput(tab, '');
  // Now that there is a folder to ask for.
  scheduleSave();
}

function createTab({ title, cwd, history }) {
  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  refs.panes.append(pane);

  const label = document.createElement('button');
  label.type = 'button';
  label.className = 'terminal-tab-label';
  label.role = 'tab';
  const [number, text, mark] = ['number', 'title', 'mark'].map((part) => {
    const element = document.createElement('span');
    element.className = `terminal-tab-${part}`;
    return element;
  });
  label.append(number, text, mark);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'terminal-button';
  close.innerHTML = ICONS.close;
  const header = document.createElement('div');
  header.className = 'terminal-tab';
  header.append(label, close);
  refs.tabs.append(header);

  const term = new window.Terminal({
    cursorBlink: true,
    fontFamily: token('--font-terminal'),
    fontSize: 12.5,
    lineHeight: 1.15,
    // Rescues text a program prints in nearly the background's color, such as
    // white on a light background.
    minimumContrastRatio: 3,
    scrollback: SCROLLBACK_LINES,
    theme: readTheme(),
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  // Tabs that open in the background are measured now, while still visible.
  if (pane.offsetWidth) fit.fit();

  const tab = {
    id: null, // The backend's session, while the shell runs
    name: title, // Given by the user
    shellTitle: 'Shell', // Set by the shell, shown when there is no name
    cwd, // As last seen
    branch: null, // Of that folder
    news: '', // "output" or "bell", since the tab was last in front
    wasShown: false,
    history: history.slice(-HISTORY_LIMIT), // Oldest first
    recorder: createCommandRecorder(screenOf(term)),
    cols: 0, // The size the shell was last told
    rows: 0,
    input: '', // Typed but not sent yet
    hasOutput: false, // Printed but not collected yet
    drawing: null, // Settles when all of it is on the screen
    decoder: new TextDecoder('utf-8', { ignoreBOM: true }), // Joins cut characters
    ended: false,
    term,
    fit,
    pane,
    header,
    label,
    number,
    text,
    mark,
    close,
  };
  label.addEventListener('click', () => activate(tab));
  label.addEventListener('dblclick', () => startRenaming(tab));
  close.addEventListener('click', () => closeTab(tab));
  term.onData((data) => sendInput(tab, data));
  term.onResize(() => {
    syncSize(tab);
    renderStatus();
  });
  term.onRender(() => renderBelow(tab));
  term.onBell(() => announce(tab, 'bell'));
  term.onTitleChange((shellTitle) => {
    if (!shellTitle.trim()) return;
    tab.shellTitle = shellTitle;
    renderLabel(tab);
  });
  renderLabel(tab);
  return tab;
}

function activate(tab) {
  const changed = tab !== active;
  if (changed) closePopovers();
  // It belongs to the tab it was shown with.
  if (changed && active && tab) welcome.dismiss();
  else if (tab) welcome.setHeading('');
  active = tab;
  if (tab) Object.assign(tab, { news: '', wasShown: true });
  else welcome.show('No open terminals');
  render();
  if (changed) scheduleSave();
  if (!tab || !onStage) return;
  refreshBranch();
  fitActive();
  // What was drawn while the tab was being hidden has wrong letter widths.
  tab.term.refresh(0, tab.term.rows - 1);
  tab.term.focus();
}

/**
 * Ends the shell and lets go of everything the tab holds. The one observer that
 * all tabs share watches the area around them, so none is left behind.
 */
function closeTab(tab) {
  const index = tabs.indexOf(tab);
  if (index < 0) return;
  tabs.splice(index, 1);
  if (tab.id !== null) invoke('terminal_kill', { id: tab.id });
  tab.id = null;
  tab.fit.dispose();
  tab.term.dispose();
  tab.pane.remove();
  tab.header.remove();
  if (tab === active) activate(tabs[index] ?? tabs[index - 1] ?? null);
  scheduleSave();
  portManager.expectChange();
}

/** Turns the tab's title into a text field. An empty name gives it back to the shell. */
function startRenaming(tab) {
  if (tab.label.hidden) return;
  const field = document.createElement('input');
  field.className = 'terminal-rename';
  field.ariaLabel = 'Tab name';
  field.spellcheck = false;
  field.value = titleOf(tab);

  let done = false;
  const stop = (keep) => {
    if (done) return;
    done = true;
    if (keep && field.value !== titleOf(tab)) tab.name = field.value.trim();
    field.remove();
    tab.label.hidden = false;
    renderLabel(tab);
    scheduleSave();
  };
  field.addEventListener('blur', () => {
    // Still the active element when it is only the window that lost focus.
    if (document.activeElement !== field) stop(true);
  });
  field.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    stop(event.key === 'Enter');
    tab.term.focus();
  });
  tab.label.hidden = true;
  tab.header.prepend(field);
  field.focus();
  field.select();
}

/* ---------------------------------------------------------------- Events */

// Output can arrive before `terminal_spawn` has told us the session's ID.
let spawning = 0;
const early = [];

let restTimer = null;

function route(id, handle) {
  const tab = tabs.find((candidate) => candidate.id === id);
  if (tab) handle(tab);
  else if (spawning) early.push([id, handle]);
}

function receive(tab) {
  tab.hasOutput = true;
  tab.drawing ??= draw(tab).finally(() => {
    tab.drawing = null;
  });
}

/** Asking for more only after drawing lets a program wait when it prints too fast. */
async function draw(tab) {
  while (tab.hasOutput && tab.id !== null) {
    tab.hasOutput = false;
    const bytes = await invoke('terminal_read', { id: tab.id });
    const text = tab.decoder.decode(bytes, { stream: true });
    if (!text) continue;
    await new Promise((resolve) => tab.term.write(text, resolve));
    announce(tab, 'output', text);
  }
}

/** Something was printed, or the bell rang. */
function announce(tab, news, text = '') {
  if (tab !== active) {
    // What a restored shell prints while it starts is no news.
    if (!tab.wasShown || tab.news === 'bell') return;
    tab.news = news;
    renderLabel(tab);
    return;
  }
  if (!text) return;
  if (tab.term.buffer.active.cursorY >= WELCOME_LINES) welcome.dismiss();
  wind(text, 0.25);
  refs.pulse.classList.add('is-lit');
  clearTimeout(restTimer);
  restTimer = setTimeout(() => refs.pulse.classList.remove('is-lit'), REST_MS);
}

async function end(tab) {
  await tab.drawing;
  if (tabs.includes(tab)) finish(tab, 'Process completed');
}

function finish(tab, message) {
  tab.id = null;
  tab.ended = true;
  // Dim text, then a hidden cursor.
  tab.term.write(`\r\n\x1b[0;2m[${message}]\x1b[0m\x1b[?25l`);
  render();
  portManager.expectChange();
}

/**
 * Sends what was typed, one call at a time: calls that overlap could arrive in
 * a different order.
 */
async function sendInput(tab, data) {
  if (tab.ended) return;
  // Not for the answers xterm.js gives to programs by itself.
  if (data && !tab.recorder.isReply(data)) welcome.dismiss();
  tab.input += data;
  if (tab.sending) return;
  tab.sending = true;
  while (tab.input && tab.id !== null) {
    const { id, input } = tab;
    tab.input = '';
    try {
      const commands = await record(tab, input);
      await invoke('terminal_write', { id, data: input });
      if (commands.length) remember(tab, commands);
      // Enter, Ctrl+C and Ctrl+D start and end programs.
      if (/[\r\x03\x04]/.test(input)) portManager.expectChange();
    } catch (error) {
      // The shell went away in the meantime.
      console.error(error);
    }
  }
  tab.sending = false;
}

/* --------------------------------------------------------------- History */

/** The commands entered by these keys, if they go to the shell itself. */
async function record(tab, data) {
  const { id, term, recorder } = tab;
  if (recorder.isReply(data)) return [];
  if (term.buffer.active.type === 'alternate') {
    recorder.reset();
    return [];
  }
  const enters = /[\r\n]/.test(data);
  if (enters || !recorder.started) {
    if (!(await invoke('terminal_at_prompt', { id }))) {
      recorder.typeElsewhere(data);
      return [];
    }
    if (enters) await drawn(tab);
  }
  return recorder.type(data);
}

function remember(tab, commands) {
  for (const command of commands) {
    if (command !== tab.history.at(-1)) tab.history.push(command);
  }
  tab.history = tab.history.slice(-HISTORY_LIMIT);
  if (tab === active && historyPopover.isOpen()) historyPopover.render();
  renderStatus();
  scheduleSave();
}

/** Puts a command on the prompt. Returns a message if that isn't possible. */
async function useCommand(command, { run }) {
  const tab = active;
  if (!tab || tab.id === null) return 'This shell has ended';
  if (!(await invoke('terminal_at_prompt', { id: tab.id }))) return 'A program is still running';
  // Ctrl+U: don't run it together with something half typed.
  if (run) sendInput(tab, '\x15');
  tab.term.paste(command);
  if (run) sendInput(tab, '\r');
  return null;
}

/** Resolves once everything received so far is on the screen. */
async function drawn({ term, drawing }) {
  await drawing;
  await new Promise((resolve) => term.write('', resolve));
}

/* ------------------------------------------------------------ Saved tabs */

let persisted = { arrangements: [], last_session: null, auto_restore: true };
let started = false;

async function loadState() {
  try {
    persisted = await invoke('terminal_load_state');
  } catch (error) {
    console.error(error);
  }
}

function describeTabs() {
  return {
    activeIndex: Math.max(0, tabs.indexOf(active)),
    tabs: tabs.map(({ name, cwd, history }) => ({ title: name, cwd, history })),
  };
}

async function refreshFolders() {
  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === null) return;
      const cwd = await invoke('terminal_get_cwd', { id: tab.id }).catch(() => null);
      if (cwd) tab.cwd = cwd;
    }),
  );
}

async function refreshBranch() {
  const tab = active;
  if (!tab?.cwd) return;
  tab.branch = await invoke('terminal_git_branch', { cwd: tab.cwd }).catch(() => null);
  if (tab === active) renderStatus();
}

let saveTimer = null;

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSession, SAVE_DELAY_MS);
}

/** `now` skips looking up folders, for when the page is about to go. */
async function saveSession({ now = false, autoRestore = null } = {}) {
  // Until the last session has been restored, there is nothing better to save.
  if (!started && autoRestore === null) return;
  clearTimeout(saveTimer);
  if (!now) {
    await refreshFolders();
    refreshBranch();
  }
  await invoke('terminal_save_last_session', { ...describeTabs(), autoRestore });
}

/** Opens an arrangement's tabs next to the open ones. */
function openArrangement({ tabs: saved, active_index: index }) {
  saved.forEach((tab, position) => openTab(tab, { show: position === index }));
}

/** Swaps the open tabs for an arrangement's, but keeps those that are busy. */
async function restore(arrangement) {
  const old = [...tabs];
  const idle = await Promise.all(
    old.map((tab) => tab.id === null || invoke('terminal_at_prompt', { id: tab.id })),
  );
  openArrangement(arrangement);
  old.filter((_, index) => idle[index]).forEach(closeTab);
}

function buildPopovers() {
  const onClose = () => active?.term.focus();
  historyPopover = createHistoryPopover(refs.historyButton, refs.historyPanel, {
    getHistory: () => active?.history ?? [],
    use: useCommand,
    clear() {
      active.history = [];
      renderStatus();
      scheduleSave();
    },
    onClose,
  });
  workspacesPopover = createWorkspacesPopover(refs.workspacesButton, refs.workspacesPanel, {
    getState: () => persisted,
    async save(name) {
      if (!tabs.length) throw 'There are no open tabs to save';
      await refreshFolders();
      const saved = await invoke('terminal_save_arrangement', { name, ...describeTabs() });
      const others = persisted.arrangements;
      const index = others.findIndex(({ id }) => id === saved.id);
      if (index < 0) others.push(saved);
      else others[index] = saved;
    },
    restore,
    async remove({ id }) {
      await invoke('terminal_delete_arrangement', { id });
      persisted.arrangements = persisted.arrangements.filter((saved) => saved.id !== id);
    },
    async setAutoRestore(on) {
      await saveSession({ autoRestore: on });
      persisted.auto_restore = on;
    },
    onClose,
  });
}

function closePopovers() {
  historyPopover.close({ refocus: false });
  workspacesPopover.close({ refocus: false });
}

/* ------------------------------------------------------------------ Size */

function fitActive() {
  // A detached or hidden terminal has no size to fit to.
  if (onStage && active?.pane.offsetWidth) active.fit.fit();
}

/** Tells the shell its size, one call at a time so that the last one wins. */
async function syncSize(tab) {
  if (tab.resizing) return;
  tab.resizing = true;
  while (tab.id !== null && (tab.cols !== tab.term.cols || tab.rows !== tab.term.rows)) {
    const { cols, rows } = tab.term;
    Object.assign(tab, { cols, rows });
    await invoke('terminal_resize', { id: tab.id, cols, rows }).catch(console.error);
  }
  tab.resizing = false;
}

function afterLayout() {
  return new Promise((resolve) => setTimeout(resolve));
}

/* ------------------------------------------------------------- Rendering */

function render() {
  if (!root) return;
  tabs.forEach((tab, index) => {
    // The key that brings it to the front, together with ⌘.
    tab.number.textContent = index < 9 ? index + 1 : '';
    tab.pane.hidden = tab !== active;
    tab.label.ariaSelected = String(tab === active);
    tab.header.classList.toggle('is-active', tab === active);
    tab.header.classList.toggle('is-ended', tab.ended);
    renderLabel(tab);
  });
  active?.header.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  renderStatus();
}

function titleOf(tab) {
  return tab.name || tab.shellTitle;
}

const NEWS = { output: ', new output', bell: ', wants attention' };

function renderLabel(tab) {
  const title = titleOf(tab);
  tab.text.textContent = title;
  tab.mark.className = `terminal-tab-mark ${tab.news && `is-${tab.news}`}`;
  tab.label.title = title;
  tab.label.ariaLabel = `${title}${tab.ended ? ', ended' : (NEWS[tab.news] ?? '')}`;
  tab.close.ariaLabel = `Close ${title}`;
}

function renderStatus() {
  const { cwd = '', branch = null, history = [], ended, term } = active ?? {};
  refs.folder.textContent = cwd.replace(/^\/Users\/[^/]+/, '~');
  refs.folder.title = cwd;
  refs.branch.textContent = branch ?? '';
  refs.branch.hidden = !branch;
  refs.historyCount.textContent = history.length;
  refs.historyCount.hidden = !history.length;
  if (!term) refs.size.textContent = '';
  else refs.size.textContent = ended ? 'ended' : `${term.cols}x${term.rows}`;
  renderBelow(active);
}

let below = 0; // Lines after the last one that can be seen

function renderBelow(tab) {
  if (tab !== active) return;
  const { baseY = 0, viewportY = 0 } = tab?.term.buffer.active ?? {};
  if (below === baseY - viewportY) return;
  below = baseY - viewportY;
  refs.below.hidden = !below;
  refs.below.textContent = `${below} ${below === 1 ? 'line' : 'lines'} below`;
}

/* ------------------------------------------------------------- Shortcuts */

function shortcutFor({ key, code, shiftKey }) {
  if (shiftKey) {
    if (code === 'BracketLeft') return () => step(-1);
    if (code === 'BracketRight') return () => step(1);
    if (key.toLowerCase() === 'h') return historyPopover.toggle;
    return null;
  }
  if (key === 't') return () => openTab();
  // With no tab left, Cmd+W is the window's again.
  if (key === 'w') return active && (() => closeTab(active));
  if (key === 'k') return active && (() => clear(active));
  const digit = /^Digit([1-9])$/.exec(code)?.[1];
  return digit ? () => tabs[digit - 1] && activate(tabs[digit - 1]) : null;
}

// Copy and paste are left to macOS and xterm.js, and Ctrl+C to the shell.
function onShortcut(event) {
  if (!event.metaKey || event.ctrlKey || event.altKey) return;
  const action = shortcutFor(event);
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat && !isConfirming()) action();
}

function step(by) {
  if (tabs.length) activate(tabs.at((tabs.indexOf(active) + by) % tabs.length));
}

function clear({ term }) {
  // Full-screen programs draw their own screen and wouldn't notice.
  if (term.buffer.active.type === 'normal') term.clear();
}

/* ----------------------------------------------------------------- Theme */

function token(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Turns `--term-bright-red` in tokens.css into xterm's `brightRed`. */
function readTheme() {
  const names = ['background', 'foreground', 'cursor', 'cursor-accent', 'selection-background'];
  for (const color of ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']) {
    names.push(color, `bright-${color}`);
  }
  return Object.fromEntries(
    names.map((name) => [
      name.replace(/-(\w)/g, (_, letter) => letter.toUpperCase()),
      toHex(readColor(`--term-${name}`)),
    ]),
  );
}

export const terminal = {
  id: 'terminal',
  title: 'Terminal',
  icon: ICONS.terminal,
  fillsStage: true,
  mount,
  unmount,
  render,
};
