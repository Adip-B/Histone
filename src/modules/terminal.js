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
import { confirm, isConfirming } from './shared/confirm.js';
import { ICONS } from './shared/icons.js';
import { closeMenu, openMenu } from './shared/menu.js';
import { wind } from './shared/spool.js';
import { add, freeName, groupsOf, membersOf, regroup } from './terminal/groups.js';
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

/** How servers say where they are, as in "Server running at http://localhost:3000". */
const ADDRESS = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\bport)\W{0,4}\d{2,5}\b/i;
/** Programs named in a question. The rest is only counted. */
const NAMED_PROGRAMS = 5;

const TEMPLATE = `
  <div class="terminal-bar" data-tauri-drag-region="deep">
    <h2 class="terminal-heading">Terminal</h2>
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
  closeMenu();
  portManager.pause();
  root.remove();
}

function build() {
  root = document.createElement('div');
  root.className = 'terminal-view'; // xterm calls its own element "terminal"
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
    portsChanged(ports) {
      const count = ports.length;
      refs.portsCount.textContent = count;
      refs.portsCount.hidden = !count;
      refs.portsButton.ariaLabel = `Ports, ${count} open`;
      showPorts(ports);
    },
    toggled(isOpen) {
      refs.portsButton.ariaExpanded = String(isOpen);
      if (!isOpen) active?.term.focus();
    },
  });
  refs.portsButton.addEventListener('click', portManager.toggle);

  new ResizeObserver(fitActive).observe(refs.panes);
  sight = new IntersectionObserver(noticeSight);
  const repaint = () => {
    const theme = readTheme();
    for (const { term } of tabs) term.options.theme = theme;
    welcome.repaint();
  };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', repaint);
  document.addEventListener('settings:applied', repaint);
  document.addEventListener('settings:applied', turnTabs);
  turnTabs();
  window.addEventListener('beforeunload', () => saveSession({ now: true }));
  ready = prepare();
}

/** The style sheet does the rest. */
function turnTabs() {
  const isVertical = document.documentElement.hasAttribute('data-vertical-tabs');
  refs.tabs.ariaOrientation = isVertical ? 'vertical' : 'horizontal';
}

async function prepare() {
  await Promise.all([
    ...ENGINE.map(loadScript),
    listen('terminal:data', ({ payload }) => route(payload.id, receive)),
    listen('terminal:exit', ({ payload }) => route(payload.id, end)),
    listen('terminal:quit', ({ payload }) => askToQuit(payload)),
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
async function openTab(
  { title = '', cwd = '', history = [], group = null } = {},
  { show = true } = {},
) {
  // Only the very first time. After that, the tab has to be there at once.
  if (!isReady) await ready;
  const tab = createTab({ title, cwd, history, group });
  add(tabs, tab);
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
    id = await invoke('terminal_spawn', { cols, rows, cwd: cwd || null, history: tab.history });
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

function createTab({ title, cwd, history, group }) {
  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  refs.panes.append(pane);

  const label = document.createElement('button');
  label.type = 'button';
  label.className = 'terminal-tab-label';
  label.role = 'tab';
  const [number, text, port, mark] = ['number', 'title', 'port', 'mark'].map((part) => {
    const element = document.createElement('span');
    element.className = `terminal-tab-${part}`;
    return element;
  });
  label.append(number, text, port, mark);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'terminal-button';
  close.innerHTML = ICONS.close;
  const header = document.createElement('div');
  header.className = 'terminal-tab';
  header.append(label, close);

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
  sight.observe(pane);
  // Tabs that open in the background are measured now, while still visible.
  if (pane.offsetWidth) fit.fit();

  const tab = {
    id: null, // The backend's session, while the shell runs
    name: title, // Given by the user
    shellTitle: 'Shell', // Set by the shell, shown when there is no name
    cwd, // As last seen
    branch: null, // Of that folder
    group, // The group it belongs to, or null
    ports: [], // Open ones of programs that were started in it
    hasAddress: false, // Something printed one since the last Enter
    news: '', // "output" or "bell", since the tab was last in front
    wasShown: false,
    isInSight: true, // As xterm assumes at first, see `fitActive`
    sighting: null,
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
    port,
    mark,
    close,
  };
  label.addEventListener('click', () => activate(tab));
  label.addEventListener('dblclick', () => renameTab(tab));
  header.addEventListener('contextmenu', (event) => openTabMenu(event, tab));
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
  closeMenu();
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
  sight.unobserve(tab.pane);
  clearTimeout(tab.sighting);
  tab.pane.remove();
  tab.header.remove();
  if (tab === active) activate(tabs[index] ?? tabs[index - 1] ?? null);
  else render();
  scheduleSave();
  portManager.expectChange();
}

/* -------------------------------------------------------------- Renaming */

/** An empty name gives the title back to the shell. */
function renameTab(tab) {
  if (tab !== active) activate(tab);
  editName(tab.label, 'Tab name', titleOf(tab), (name) => {
    tab.name = name;
    renderLabel(tab);
  });
}

function renameGroup(group) {
  editName(group.chip, 'Group name', group.name, (name) => {
    group.name = name || group.name;
    renderGroup(group);
  });
}

/** Puts a text field in the place of `label`. `keep` gets the new name, if there is one. */
function editName(label, title, name, keep) {
  if (label.hidden) return;
  const field = document.createElement('input');
  field.className = 'terminal-rename';
  field.ariaLabel = title;
  field.maxLength = 60;
  field.spellcheck = false;
  field.value = name;

  let done = false;
  const stop = (isWanted) => {
    if (done) return;
    done = true;
    field.remove();
    label.hidden = false;
    if (!isWanted || field.value === name) return;
    keep(field.value.trim());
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
    active?.term.focus();
  });
  label.hidden = true;
  label.before(field);
  field.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  field.focus();
  field.select();
}

/* ---------------------------------------------------------------- Groups */

function createGroup({ name, collapsed = false }) {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'terminal-group-label';
  const [text, count, port, mark] = ['name', 'count', 'port', 'mark'].map((part) => {
    const element = document.createElement('span');
    element.className = `terminal-${part === 'port' || part === 'mark' ? 'tab' : 'group'}-${part}`;
    return element;
  });
  chip.innerHTML = ICONS.down;
  chip.append(text, count, port, mark);
  const header = document.createElement('div');
  header.className = 'terminal-group';
  header.append(chip);

  const group = { name, collapsed, header, chip, text, count, port, mark };
  chip.addEventListener('click', () => toggleGroup(group));
  chip.addEventListener('contextmenu', (event) => openGroupMenu(event, group));
  return group;
}

/** While a group is collapsed, only its tab in front is left to see. */
function toggleGroup(group) {
  group.collapsed = !group.collapsed;
  render();
  scheduleSave();
  active?.term.focus();
}

function startGroup(tab) {
  const group = createGroup({ name: freeName(tabs) });
  moveTo(tab, group);
  renameGroup(group);
}

function moveTo(tab, group) {
  regroup(tabs, tab, group);
  render();
  scheduleSave();
  active?.term.focus();
}

async function closeGroup(group) {
  const members = membersOf(tabs, group);
  const running = (await invoke('terminal_running')).filter(({ id }) =>
    members.some((tab) => tab.id === id),
  );
  if (running.length) {
    const question = confirm({
      title: `Close ${group.name}?`,
      text: `This stops what is still running in it:\n\n${listPrograms(running)}`,
      action: 'Close Group',
    });
    if (!(await question.answer)) return;
  }
  members.forEach(closeTab);
}

/* ----------------------------------------------------------------- Menus */

const focusShell = () => active?.term.focus();

function openTabMenu(event, tab) {
  // The text field has a menu of its own, with Paste.
  if (tab.label.hidden) return;
  const others = groupsOf(tabs).filter((group) => group !== tab.group);
  openMenu(event, {
    label: titleOf(tab),
    onClose: focusShell,
    items: [
      { label: 'Rename', keys: '⇧⌘R', run: () => renameTab(tab) },
      null,
      { label: 'New group', keys: '⇧⌘G', run: () => startGroup(tab) },
      ...others.map((group) => ({ label: `Add to ${group.name}`, run: () => moveTo(tab, group) })),
      ...(tab.group
        ? [{ label: `Remove from ${tab.group.name}`, run: () => moveTo(tab, null) }]
        : []),
      null,
      { label: 'Close', keys: '⌘W', run: () => closeTab(tab) },
    ],
  });
}

function openGroupMenu(event, group) {
  openMenu(event, {
    label: group.name,
    onClose: focusShell,
    items: [
      { label: 'Rename', run: () => renameGroup(group) },
      { label: group.collapsed ? 'Expand' : 'Collapse', run: () => toggleGroup(group) },
      { label: 'New tab in group', run: () => openTab({ group }) },
      null,
      {
        label: 'Ungroup',
        run() {
          for (const tab of membersOf(tabs, group)) tab.group = null;
          render();
          scheduleSave();
        },
      },
      { label: 'Close group', isDanger: true, run: () => closeGroup(group) },
    ],
  });
}

/* ------------------------------------------------------ Running programs */

/** macOS wants to quit, but these programs would end with it. */
async function askToQuit(running) {
  if (isConfirming()) return;
  const question = confirm({
    title: 'Quit Histone?',
    text: `This stops what is still running in the Terminal:\n\n${listPrograms(running)}`,
    action: 'Quit',
  });
  if (await question.answer) invoke('quit');
}

function listPrograms(running) {
  const lines = running.slice(0, NAMED_PROGRAMS).map(({ id, command }) => {
    const { name, ports } = tabs.find((tab) => tab.id === id) ?? {};
    return [name && `${name}: `, command, ports?.length && ` (${portsText(ports)})`]
      .filter(Boolean)
      .join('');
  });
  if (running.length > lines.length) lines.push(`and ${running.length - lines.length} more`);
  return lines.join('\n');
}

/** Marks the tabs whose programs wait for connections. */
function showPorts(ports) {
  const before = tabs.map((tab) => tab.ports).join();
  for (const tab of tabs) {
    const own = ports.filter(
      ({ protocol, terminalTabId }) => protocol === 'TCP' && terminalTabId === tab.id && tab.id !== null,
    );
    tab.ports = [...new Set(own.map(({ port }) => port))].sort((a, b) => a - b);
    renderLabel(tab);
  }
  groupsOf(tabs).forEach(renderGroup);
  if (tabs.map((tab) => tab.ports).join() !== before) showActive();
  onGlance?.();
}

function portsText(ports) {
  return ports.map((port) => `:${port}`).join(', ');
}

/** Output can be the first sign of a server that has started or stopped. */
function watchForServers(tab, text) {
  if (!tab.ports.length) {
    if (tab.hasAddress || !ADDRESS.test(text)) return;
    tab.hasAddress = true;
    portManager.expectChange();
    return;
  }
  clearTimeout(tab.doubt);
  tab.doubt = setTimeout(async () => {
    if (tab.id === null) return;
    if (await invoke('terminal_at_prompt', { id: tab.id })) portManager.expectChange();
  }, REST_MS);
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
    watchForServers(tab, text);
  }
}

/** Something was printed, or the bell rang. */
function announce(tab, news, text = '') {
  if (tab !== active) {
    // What a restored shell prints while it starts is no news.
    if (!tab.wasShown || tab.news === 'bell') return;
    tab.news = news;
    renderLabel(tab);
    if (tab.group) renderGroup(tab.group);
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
  tab.ports = [];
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
      if (/[\r\x03\x04]/.test(input)) {
        tab.hasAddress = false;
        portManager.expectChange();
      }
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
  const groups = groupsOf(tabs);
  return {
    activeIndex: Math.max(0, tabs.indexOf(active)),
    tabs: tabs.map(({ name, cwd, history, group }) => ({
      title: name,
      cwd,
      history,
      group: group && groups.indexOf(group),
    })),
    groups: groups.map(({ name, collapsed }) => ({ name, collapsed })),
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
function openArrangement({ tabs: saved, groups: savedGroups, active_index: index }) {
  const groups = savedGroups.map(createGroup);
  saved.forEach((tab, position) => {
    openTab({ ...tab, group: groups[tab.group] ?? null }, { show: position === index });
  });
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

let sight = null;

/**
 * A terminal that comes back is out of sight for xterm until the next frame. A
 * new size would wait until then, but not its scroll bar, which would keep the
 * height of the old one. So `noticeSight` calls this again.
 */
function fitActive() {
  // A detached or hidden terminal has no size to fit to.
  if (onStage && active?.isInSight && active.pane.offsetWidth) active.fit.fit();
}

function noticeSight(entries) {
  for (const { target, isIntersecting } of entries) {
    const tab = tabs.find(({ pane }) => pane === target);
    if (!tab) continue;
    clearTimeout(tab.sighting);
    if (!isIntersecting) {
      tab.isInSight = false;
      continue;
    }
    // xterm's own observer hears of it at the same time, and has to go first.
    tab.sighting = setTimeout(() => {
      tab.isInSight = true;
      fitActive();
    });
  }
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
  arrange();
  tabs.forEach((tab, index) => {
    // The key that brings it to the front, together with ⌘.
    tab.number.textContent = index < 9 ? index + 1 : '';
    tab.pane.hidden = tab !== active;
    tab.label.ariaSelected = String(tab === active);
    tab.header.classList.toggle('is-active', tab === active);
    tab.header.classList.toggle('is-ended', tab.ended);
    tab.header.classList.toggle('is-grouped', Boolean(tab.group));
    tab.header.classList.toggle('is-last', tabs[index + 1]?.group !== tab.group);
    tab.header.hidden = Boolean(tab.group?.collapsed) && tab !== active;
    renderLabel(tab);
  });
  groupsOf(tabs).forEach(renderGroup);
  showActive();
  renderStatus();
  onGlance?.();
}

/** There may be more tabs than fit. */
function showActive() {
  active?.header.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** Puts the tabs in order, each group behind its name. */
function arrange() {
  const strip = tabs.flatMap(({ group, header }, index) =>
    group && group !== tabs[index - 1]?.group ? [group.header, header] : [header],
  );
  const { children } = refs.tabs;
  // Moving an element takes the focus from it, so only if something changed.
  if (strip.length === children.length && strip.every((element, at) => element === children[at])) return;
  refs.tabs.replaceChildren(...strip);
}

function titleOf(tab) {
  return tab.name || tab.shellTitle;
}

const NEWS = { output: ', new output', bell: ', wants attention' };

function renderLabel(tab) {
  const title = titleOf(tab);
  tab.text.textContent = title;
  tab.mark.className = `terminal-tab-mark ${tab.news && `is-${tab.news}`}`;
  const listening = renderPorts(tab.port, tab.ports);
  tab.label.title = title + listening;
  tab.label.ariaLabel = `${title}${listening}${tab.ended ? ', ended' : (NEWS[tab.news] ?? '')}`;
  tab.close.ariaLabel = `Close ${title}`;
}

/** Fills the tag with the first port. Gives back all of them, in words. */
function renderPorts(tag, ports) {
  tag.textContent = ports.length > 1 ? `:${ports[0]} +${ports.length - 1}` : portsText(ports);
  tag.hidden = !ports.length;
  if (!ports.length) return '';
  return `, open ${ports.length === 1 ? 'port' : 'ports'} ${ports.join(', ')}`;
}

/** Collapsed, it also speaks for the tabs that can't be seen. */
function renderGroup(group) {
  const members = membersOf(tabs, group);
  const unseen = group.collapsed ? members.filter((tab) => tab !== active) : [];
  const news = ['bell', 'output'].find((kind) => unseen.some((tab) => tab.news === kind)) ?? '';
  group.text.textContent = group.name;
  group.count.textContent = members.length;
  group.count.hidden = !group.collapsed;
  group.mark.className = `terminal-tab-mark ${news && `is-${news}`}`;
  const listening = renderPorts(group.port, unseen.flatMap((tab) => tab.ports));
  group.chip.ariaExpanded = String(!group.collapsed);
  group.chip.title = `${group.collapsed ? 'Expand' : 'Collapse'} ${group.name}`;
  group.chip.ariaLabel = `${group.name}, ${members.length} ${members.length === 1 ? 'tab' : 'tabs'}${listening}${NEWS[news] ?? ''}`;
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
    if (key.toLowerCase() === 'r') return active && (() => renameTab(active));
    if (key.toLowerCase() === 'g') return active && (() => startGroup(active));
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
  if (event.repeat || isConfirming()) return;
  closeMenu();
  action();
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

let onGlance = null; // While Home is on stage

/** For Home: the tabs, and the servers in them. */
function glance(show) {
  const count = (number) => `${number} ${number === 1 ? 'tab' : 'tabs'}`;
  onGlance = () => {
    const saved = persisted.auto_restore ? (persisted.last_session?.tabs.length ?? 0) : 0;
    if (!started && saved) show({ text: `${count(saved)} from last time` });
    else if (!tabs.length) show({ text: 'No tabs open' });
    else show({ text: count(tabs.length), detail: tabs.flatMap((tab) => tab.ports).map((port) => `:${port}`).join(' ') });
  };
  const tell = onGlance;
  if (!started) loadState().then(() => onGlance === tell && tell());
  // They are only kept up to date while the Terminal is on stage.
  const ask = () => {
    if (tabs.length && !document.hidden) invoke('ports_list').then(showPorts, console.error);
  };
  if (tabs.length) tell();
  document.addEventListener('visibilitychange', ask);
  ask();
  return () => {
    if (onGlance === tell) onGlance = null;
    document.removeEventListener('visibilitychange', ask);
  };
}

export const terminal = {
  id: 'terminal',
  title: 'Terminal',
  icon: ICONS.terminal,
  fillsStage: true,
  mount,
  unmount,
  render,
  glance,
};
