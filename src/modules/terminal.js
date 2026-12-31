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
import { NORMAL, zoomBy } from './shared/zoom.js';
import { createFinder } from './terminal/find.js';
import { add, freeName, groupsOf, membersOf, regroup } from './terminal/groups.js';
import { createLinkProvider } from './terminal/links.js';
import { endOf, linesBelow, promptOf, takeSnapshot } from './terminal/snapshot.js';
import { createWelcome } from './terminal/welcome.js';
import { createWorkspacesPopover } from './terminal/workspaces.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

/** xterm.js and the add-on that fits it to its pane. */
const ENGINE = ['vendor/xterm/xterm.js', 'vendor/xterm/addon-fit.js'];
const SCROLLBACK_LINES = 2000;
const HISTORY_LIMIT = 100;
/** Long enough for a `cd` to have taken effect. */
const SAVE_DELAY_MS = 400;
/** Screens are saved once nothing has been printed for this long. */
const QUIET_MS = 300;
/** While something keeps printing, they are saved this often. */
const SCREEN_DELAY_MS = 5000;
/** Quitting waits no longer than this for the tabs to be saved. */
const QUIT_PATIENCE_MS = 2000;
/** And no longer than this for a program to stop printing. */
const DRAW_PATIENCE_MS = 500;

/** How many lines a shell may use before the welcome makes room. */
const WELCOME_LINES = 4;

/** How long the status line stays lit after the last output. */
const REST_MS = 400;

/** In pixels, at 100 %. */
const TEXT_SIZE = 12.5;

/** So many closed tabs can be opened again. */
const CLOSED_LIMIT = 10;
/** Said below what a program had printed when it was ended. */
const ENDED_NOTE = '\x1b[0;2m[No longer running]\x1b[0m\r\n';
/** Ctrl+E and Ctrl+U: to the end of the line, then delete all of it. */
const EMPTY_LINE = '\x05\x15';
/** How long a note stays in the status line. */
const NOTE_MS = 4000;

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
    <span class="terminal-note" data-ref="note" role="status"></span>
    <span class="terminal-gap"></span>
    <button class="line-button" data-ref="portsButton" type="button" aria-label="Ports" title="Open ports" aria-expanded="false">${ICONS.ports}ports<span class="count" data-ref="portsCount" hidden></span></button>
    <button class="line-button" data-ref="workspacesButton" type="button" aria-label="Workspaces" title="Saved tab arrangements" aria-haspopup="dialog">${ICONS.workspaces}workspaces</button>
    <span class="terminal-size" data-ref="size"></span>
  </div>
  <div class="popover" data-ref="workspacesPanel" role="dialog" aria-label="Workspaces" hidden></div>
`;

let root = null;
let refs = null;
let workspacesPopover = null;
let portManager = null;
let finder = null;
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
  workspacesPopover.close({ refocus: false });
  finder.close({ refocus: false });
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
  finder = createFinder(refs.panes, { getTerm: () => active?.term, onClose: focusShell });
  buildWorkspaces();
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
  document.addEventListener('settings:applied', resizeText);
  turnTabs();
  window.addEventListener('beforeunload', () => saveSession({ now: true }));
  ready = prepare();
}

/** The style sheet does the rest. */
function turnTabs() {
  const isVertical = document.documentElement.hasAttribute('data-vertical-tabs');
  refs.tabs.ariaOrientation = isVertical ? 'vertical' : 'horizontal';
}

const zoomOf = () => Number(document.documentElement.dataset.terminalZoom);
const textSize = () => (TEXT_SIZE * zoomOf()) / 100;

function resizeText() {
  const size = textSize();
  if (tabs.every(({ term }) => term.options.fontSize === size)) return;
  for (const { term } of tabs) term.options.fontSize = size;
  fitActive();
}

/** The settings keep it, and tell `resizeText`. */
function zoomTo(terminalZoom) {
  if (terminalZoom !== zoomOf()) {
    document.dispatchEvent(new CustomEvent('settings:change', { detail: { terminalZoom } }));
  }
  note(`Text size ${terminalZoom}%`);
}

async function prepare() {
  await Promise.all([
    ...ENGINE.map(loadScript),
    listen('terminal:data', ({ payload }) => route(payload.id, receive)),
    listen('terminal:exit', ({ payload }) => route(payload.id, end)),
    listen('terminal:quit', ({ payload }) => quit(payload)),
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
    const { auto_restore: wanted, last_session: last } = persisted;
    const isComingBack = !started && wanted && last?.tabs.length > 0;
    if (!started && !(isComingBack && last.tabs[last.active_index]?.screen)) welcome.show();
    if (isComingBack) openArrangement(last);
    else openTab();
  }
  started = true;
}

/* ------------------------------------------------------------------ Tabs */

/** Opens a tab, as a saved one if given. */
async function openTab(
  { title = '', cwd = '', history = [], screen = '', text = '', group = null } = {},
  { show = true } = {},
) {
  // Only the very first time. After that, the tab has to be there at once.
  if (!isReady) await ready;
  const tab = createTab({ title, cwd, history, screen, group });
  add(tabs, tab);
  if (show) activate(tab);
  else render();
  scheduleSave();

  await afterLayout();
  if (!tabs.includes(tab)) return;
  fitActive();
  // Before the new shell prints its prompt below.
  if (screen) await showAgain(tab);
  else if (text) {
    await new Promise((resolve) => tab.term.write(text, resolve));
    screenChanged(tab);
  }
  if (!tabs.includes(tab)) return;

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

function createTab({ title, cwd, history, screen, group }) {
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
    fontSize: textSize(),
    lineHeight: 1.15,
    // Rescues text a program prints in nearly the background's color, such as
    // white on a light background.
    minimumContrastRatio: 3,
    scrollback: SCROLLBACK_LINES,
    theme: readTheme(),
    // For links that a program has put behind other words.
    linkHandler: {
      activate: (event, url) => event.metaKey && openLink(url),
      hover: (_, url) => showLink(url),
      leave: () => showLink(''),
    },
  });
  term.registerLinkProvider(createLinkProvider(term, { hover: showLink, open: openLink }));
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
    history: history.slice(-HISTORY_LIMIT), // Commands for the next shell, oldest first
    screen, // The file its screen was last saved in, if there was something on it
    isScreenSaved: true,
    prompt: null, // Marks where the shell's prompt begins
    waiting: null, // Marks where the shell waits for a command, behind the prompt
    savedPrompt: null, // The one that everything above has been saved for
    isInCommand: false, // Between the start of a command and the next prompt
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
  term.parser.registerOscHandler(133, (mark) => noticeMark(tab, mark));
  term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (modes) => noticeWaiting(tab, modes));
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
  if (changed) {
    workspacesPopover.close({ refocus: false });
    finder.close({ refocus: false });
    note('');
  }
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
  keepClosed(tab);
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

/** The tabs closed last, with what was on their screens, the latest at the end. */
const closed = [];

function keepClosed(tab) {
  const { name, cwd, history, term, isInCommand, ended, id, group } = tab;
  const isOver = !ended && !isInCommand && linesBelow(term, tab.waiting) <= 0;
  let text = takeSnapshot(term, isOver ? promptOf(term, tab.prompt) : endOf(term));
  if (id !== null && isInCommand) text += ENDED_NOTE;
  // An empty one that nothing was done in would only be in the way.
  if (!text && !name && !history.length) return;
  closed.push({ title: name, cwd, history, text, group });
  if (closed.length > CLOSED_LIMIT) closed.shift();
}

function reopenTab() {
  const last = closed.pop();
  if (last) openTab(last);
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

const focusShell = () => {
  if (onStage) active?.term.focus();
};

function openTabMenu(event, tab) {
  // The text field has a menu of its own, with Paste.
  if (tab.label.hidden) return;
  const others = groupsOf(tabs).filter((group) => group !== tab.group);
  openMenu(event, {
    label: titleOf(tab),
    onClose: focusShell,
    items: [
      ...(tab.history.length && !tab.ended
        ? [{ label: 'Run last command again', keys: '⌘R', run: () => rerun(tab) }]
        : []),
      ...tab.ports.slice(0, NAMED_PROGRAMS).map((port) => ({
        label: `Open localhost:${port}`,
        run: () => openLink(`http://localhost:${port}`),
      })),
      ...(tab.ports.length ? [null] : []),
      { label: 'Rename', keys: '⇧⌘R', run: () => renameTab(tab) },
      null,
      { label: 'New group', keys: '⇧⌘G', run: () => startGroup(tab) },
      ...others.map((group) => ({ label: `Add to ${group.name}`, run: () => moveTo(tab, group) })),
      ...(tab.group
        ? [{ label: `Remove from ${tab.group.name}`, run: () => moveTo(tab, null) }]
        : []),
      null,
      { label: 'Close', keys: '⌘W', run: () => closeTab(tab) },
      ...(closed.length ? [{ label: 'Reopen closed tab', keys: '⇧⌘T', run: reopenTab }] : []),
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
      { label: 'Run last commands again…', run: () => rerunGroup(group) },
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

/* --------------------------------------------------------- Running again */

/** Enters a tab's latest command once more, in place of what is on the line. */
async function rerun(tab) {
  const command = tab.history.at(-1);
  if (tab.ended) return;
  if (!command) note('No command to run again yet');
  else if (await isIdle(tab)) enter(tab, command);
  else note('Still running. ⌃C stops it');
}

/** Such as all the servers of a project, after a restart. */
async function rerunGroup(group) {
  const members = membersOf(tabs, group).filter(({ ended, history }) => !ended && history.length);
  const idle = await Promise.all(members.map(isIdle));
  const ready = members
    .filter((_, index) => idle[index])
    .map((tab) => ({ tab, command: tab.history.at(-1) }));
  if (!ready.length) {
    note(members.length ? `Everything in ${group.name} is still running` : 'No commands to run again yet');
    return;
  }
  const question = confirm({
    title: `Run again in ${group.name}?`,
    text: ready.map(({ tab, command }) => `${titleOf(tab)}: ${command}`).join('\n'),
    action: ready.length === 1 ? 'Run' : `Run All ${ready.length}`,
    isDanger: false,
  });
  if (!(await question.answer)) return;
  for (const { tab, command } of ready) {
    if (tabs.includes(tab) && (await isIdle(tab))) enter(tab, command);
  }
}

/** Whether its shell waits for a command. One that still starts will do so. */
async function isIdle({ id }) {
  return id === null || invoke('terminal_at_prompt', { id });
}

/** As if it had been typed, so it is also remembered like that. */
function enter(tab, command) {
  if (tab.recorder.started) sendInput(tab, EMPTY_LINE);
  tab.term.paste(command);
  sendInput(tab, '\r');
}

/* ----------------------------------------------------------------- Links */

function openLink(url) {
  invoke('open_link', { url }).catch((error) => note(`Could not open it: ${error}`));
}

const showLink = (url) => note(url && `⌘-click opens ${url}`, { stays: true });

let noteTimer = null;

/** Says something in the status line. An empty text takes it away. */
function note(text, { stays = false } = {}) {
  clearTimeout(noteTimer);
  refs.note.textContent = text;
  refs.note.title = text;
  if (text && !stays) noteTimer = setTimeout(() => note(''), NOTE_MS);
}

/* ------------------------------------------------------ Running programs */

/** macOS wants to quit. If these programs would end with it, the user decides. */
async function quit(running) {
  if (running.length) {
    if (isConfirming()) return;
    const question = confirm({
      title: 'Quit Histone?',
      text: `This stops what is still running in the Terminal:\n\n${listPrograms(running)}`,
      action: 'Quit',
    });
    if (!(await question.answer)) return;
  }
  await Promise.race([saveAll().catch(console.error), pause(QUIT_PATIENCE_MS)]);
  invoke('quit');
}

/** With what was printed just now, unless that never ends. */
async function saveAll() {
  await Promise.race([Promise.all(tabs.map(drawn)), pause(DRAW_PATIENCE_MS)]);
  await Promise.all([saveSession(), saveScreens()]);
}

function pause(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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
    screenChanged(tab);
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
  tab.term.write(`\r\n\x1b[0;2m[${message}]\x1b[0m\x1b[?25l`, () => screenChanged(tab));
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
  scheduleSave();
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
    tabs: tabs.map(({ name, cwd, history, screen, group }) => ({
      title: name,
      cwd,
      history,
      screen,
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
  await (now ? saveTabs() : inTurn(() => saveTabs(autoRestore)));
}

function saveTabs(autoRestore = null) {
  return invoke('terminal_save_last_session', { ...describeTabs(), autoRestore });
}

let saving = Promise.resolve();

/**
 * Runs one save after the other. Each one that changes the tabs also removes the
 * screens that no saved tab has, which mustn't hit one that is just being added.
 */
function inTurn(save) {
  const saved = saving.then(save);
  saving = saved.catch(() => {});
  return saved;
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

function buildWorkspaces() {
  workspacesPopover = createWorkspacesPopover(refs.workspacesButton, refs.workspacesPanel, {
    getState: () => persisted,
    async save(name) {
      if (!tabs.length) throw 'There are no open tabs to save';
      await refreshFolders();
      const saved = await inTurn(async () => {
        const open = [...tabs];
        const arrangement = describeTabs();
        // Copies, as the open tabs go on.
        for (const [index, tab] of open.entries()) {
          arrangement.tabs[index].screen = await storeScreen(tab, null);
        }
        return invoke('terminal_save_arrangement', { name, ...arrangement });
      });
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
      for (const tab of tabs) {
        // Without it, nothing needs the screens of the open tabs.
        if (!on) tab.screen = '';
        tab.savedPrompt = null;
        tab.isScreenSaved = false;
      }
      await saveSession({ autoRestore: on });
      persisted.auto_restore = on;
      await saveScreens();
    },
    onClose: focusShell,
  });
}

/* --------------------------------------------------------------- Screens */

// What is on a tab's screen is saved as well, so that the tab looks the same when it
// comes back. Only its last prompt is left out, as the new shell prints one.

/** Shells say with "133;A" that a prompt begins, and with "133;C" that a command does. */
function noticeMark(tab, mark) {
  if (/^A(;|$)/.test(mark)) {
    tab.prompt?.dispose();
    tab.prompt = tab.term.registerMarker(0) ?? null;
    tab.waiting?.dispose();
    tab.waiting = null;
    tab.isInCommand = false;
  } else if (/^C(;|$)/.test(mark)) tab.isInCommand = true;
  return true;
}

/** Once its prompt is there, zsh asks for pasted text to be marked (mode 2004). */
function noticeWaiting(tab, modes) {
  if (modes.includes(2004) && tab.prompt && !tab.isInCommand) {
    tab.waiting?.dispose();
    tab.waiting = tab.term.registerMarker(0) ?? null;
  }
  return false; // It is still for xterm to do.
}

let screenTimer = null;
let screenDeadline = 0;

function screenChanged(tab) {
  tab.isScreenSaved = false;
  const now = performance.now();
  if (screenTimer === null) screenDeadline = now + SCREEN_DELAY_MS;
  clearTimeout(screenTimer);
  const wait = Math.max(0, Math.min(QUIET_MS, screenDeadline - now));
  screenTimer = setTimeout(() => saveScreens().catch(console.error), wait);
}

async function saveScreens() {
  clearTimeout(screenTimer);
  screenTimer = null;
  if (!persisted.auto_restore) return;
  await inTurn(async () => {
    let isNew = false;
    for (const tab of tabs.filter(({ isScreenSaved }) => !isScreenSaved)) {
      tab.isScreenSaved = true; // Until something else is printed
      // Typing at the prompt changes nothing above it.
      const isWaiting = !tab.isInCommand && !linesBelow(tab.term, tab.waiting);
      const prompt = isWaiting ? tab.prompt : null;
      if (prompt && prompt === tab.savedPrompt) continue;
      tab.savedPrompt = prompt;
      const screen = await storeScreen(tab, isShared(tab) ? null : tab.screen);
      isNew ||= screen !== tab.screen;
      tab.screen = screen;
    }
    if (isNew && started) await saveTabs();
  });
}

/** Whether a workspace or another tab came back from the same file. */
function isShared(tab) {
  const others = [...persisted.arrangements.flatMap((saved) => saved.tabs), ...tabs];
  return others.some((other) => other !== tab && other.screen === tab.screen);
}

/** Writes a tab's screen to the file `screen`, or a new one. Returns its name. */
async function storeScreen(tab, screen) {
  const { id, term } = tab;
  const isAtPrompt = id !== null && (await invoke('terminal_at_prompt', { id }));
  // It may have been closed in the meantime.
  if (!tabs.includes(tab)) return '';
  // What programs in the background print comes after the prompt, so that has to stay.
  const isOver = isAtPrompt && !tab.isInCommand && linesBelow(term, tab.waiting) <= 0;
  let text = takeSnapshot(term, isOver ? promptOf(term, tab.prompt) : endOf(term));
  // Nothing is started again, though the screen may look like it.
  if (id !== null && !isAtPrompt) text += ENDED_NOTE;
  return text && invoke('terminal_save_screen', { screen: screen || null, text });
}

async function showAgain(tab) {
  try {
    const text = await invoke('terminal_load_screen', { screen: tab.screen });
    await new Promise((resolve) => tab.term.write(new Uint8Array(text), resolve));
  } catch (error) {
    // The tab is still good without it.
    console.error(error);
  }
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
  const { cwd = '', branch = null, ended, term } = active ?? {};
  refs.folder.textContent = cwd.replace(/^\/Users\/[^/]+/, '~');
  refs.folder.title = cwd;
  refs.branch.textContent = branch ?? '';
  refs.branch.hidden = !branch;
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
  // On many keyboards, + is only there with Shift, and = is on the same key.
  if (key === '+' || key === '=') return () => zoomTo(zoomBy(zoomOf(), 1));
  if (key === '-') return () => zoomTo(zoomBy(zoomOf(), -1));
  if (key === '0') return () => zoomTo(NORMAL);
  if (shiftKey) {
    if (code === 'BracketLeft') return () => step(-1);
    if (code === 'BracketRight') return () => step(1);
    if (key.toLowerCase() === 'r') return active && (() => renameTab(active));
    if (key.toLowerCase() === 'g') return active && (() => startGroup(active));
    if (key.toLowerCase() === 't') return closed.length > 0 && reopenTab;
    return null;
  }
  if (key === 't') return () => openTab();
  // With no tab left, Cmd+W is the window's again.
  if (key === 'w') return active && (() => closeTab(active));
  if (key === 'k') return active && (() => clear(active));
  if (key === 'r') return active && (() => rerun(active));
  if (key === 'f') return active && finder.open;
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

function clear(tab) {
  const { term } = tab;
  // Full-screen programs draw their own screen and wouldn't notice.
  if (term.buffer.active.type !== 'normal') return;
  term.clear();
  tab.savedPrompt = null;
  screenChanged(tab);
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
