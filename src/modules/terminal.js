// Terminal: login shells in tabs, drawn by xterm.js.
//
// Nothing here runs, and xterm.js isn't even loaded, until the module is opened
// for the first time. From then on the view is only detached when another module
// is on stage, so shells keep running and their screens stay as they were.
//
// It fills the stage like a terminal multiplexer: tabs in the title bar, shells in
// the middle, and a status line below that also holds the buttons.

import { createPortManager } from './ports.js';
import { decode } from './shared/ascii.js';
import { readColor, toHex } from './shared/colors.js';
import { confirm, isConfirming } from './shared/confirm.js';
import { ICONS } from './shared/icons.js';
import { closeMenu, openMenu } from './shared/menu.js';
import { stepsOf, zoomAfter } from './shared/zoom.js';
import { againIn } from './terminal/again.js';
import { createFinder } from './terminal/find.js';
import { add, freeName, groupsOf, membersOf, regroup } from './terminal/groups.js';
import { createGroupLabel, createTabLabel, editName, portsText } from './terminal/labels.js';
import { describePreset, presetFor } from './terminal/presets.js';
import { asNew, panesOf, stillRunning } from './terminal/saved.js';
import { connect, describeEnd, hasFailed, openLink, Shell } from './terminal/shell.js';
import { createSplit, hasRoomToSplit } from './terminal/split.js';
import { describeState, formatDuration, isStopped, kindOf, worstOf } from './terminal/status.js';
import { createWelcome } from './terminal/welcome.js';
import { createWorkspacesPopover } from './terminal/workspaces.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

/** xterm.js and the add-on that fits it to its pane. */
const ENGINE = ['vendor/xterm/xterm.js', 'vendor/xterm/addon-fit.js'];
/** The one that draws with the graphics chip. */
const GPU_ENGINE = 'vendor/xterm/addon-webgl.js';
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
/** A tab has room for this many shells. */
const MOST_SHELLS = 4;
/** macOS is told about commands that took this long. */
const LONG_MS = 10_000;
/** How long a note stays in the status line. */
const NOTE_MS = 4000;

/** How servers say where they are, as in "Server running at http://localhost:3000". */
const ADDRESS = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\bport)\W{0,4}\d{2,5}\b/i;
/** Programs named in a question. The rest is only counted. */
const NAMED_PROGRAMS = 5;

const TEMPLATE = `
  <div class="terminal-bar" data-tauri-drag-region="deep">
    <h2 class="terminal-heading" data-ref="heading">Terminal</h2>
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
    <span class="terminal-result" data-ref="result"></span>
    <span class="terminal-gap"></span>
    <button class="line-button terminal-leave" data-ref="leaveButton" type="button" title="Back to the usual window">leave visor</button>
    <button class="line-button" data-ref="hiddenButton" type="button" title="Lines answered with 304. Click to show them" hidden></button>
    <button class="line-button" data-ref="splitButton" type="button" aria-label="Split" title="Split: a second shell beside this one (⌘D), or below it (⇧⌘D)">${ICONS.split}</button>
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
let active = null; // The tab in front

/** The shell that is used. */
const front = () => active?.focused;
const allShells = () => tabs.flatMap(({ shells }) => shells);
const tabOf = (shell) => tabs.find(({ shells }) => shells.includes(shell));
/** For macOS, a window behind others is still in sight. */
const isWatched = (shell) => onStage && tabOf(shell) === active && !document.hidden;

/* ------------------------------------------------------------- Lifecycle */

function mount(container) {
  if (!root) build();
  container.append(root);
  // Colors may have changed while it was away.
  welcome.repaint();
  // Only there above vertical tabs.
  if (refs.heading.offsetWidth) decode(refs.heading, 'Terminal');
  onStage = true;
  window.addEventListener('keydown', onShortcut, true);
  window.addEventListener('resize', fitActive);
  portManager.resume();

  if (active) activate(active);
  else start();
  drawWithGpu();
}

function unmount() {
  onStage = false;
  window.removeEventListener('keydown', onShortcut, true);
  window.removeEventListener('resize', fitActive);
  workspacesPopover.close({ refocus: false });
  finder.close({ refocus: false });
  closeMenu();
  portManager.pause();
  drawWithGpu();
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
    front()?.shown.scrollToBottom();
    focusShell();
  });
  welcome = createWelcome(refs.panes);
  refs.splitButton.addEventListener('click', () => split(false, { isEitherWay: true }));
  refs.hiddenButton.addEventListener('click', () => {
    changeSettings({ hideNotModified: false });
    focusShell();
  });
  finder = createFinder({
    getShell: front,
    onToggle: (name, isOn) => changeSettings({ [name]: isOn }),
    onClose: focusShell,
  });
  buildWorkspaces();
  portManager = createPortManager(refs.portsPanel, {
    showTab(id) {
      const shell = allShells().find((candidate) => candidate.id === id);
      if (shell) focusOn(shell);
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
      if (!isOpen) focusShell();
    },
  });
  refs.portsButton.addEventListener('click', portManager.toggle);
  refs.leaveButton.addEventListener('click', () => invoke('visor_leave').catch(console.error));

  new ResizeObserver(fitActive).observe(refs.panes);
  sight = new IntersectionObserver(noticeSight);
  const repaint = () => {
    const theme = readTheme();
    for (const shell of allShells()) shell.setOptions({ theme });
    welcome.repaint();
  };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', repaint);
  document.addEventListener('settings:applied', repaint);
  document.addEventListener('settings:applied', turnTabs);
  document.addEventListener('settings:applied', applyChoices);
  document.addEventListener('visibilitychange', drawWithGpu);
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

/** What the settings say about the text and the cursor, in the words of xterm.js. */
function readChoices() {
  const { cursorStyle, cursorBlink } = document.documentElement.dataset;
  return {
    cursorBlink: cursorBlink !== 'false',
    cursorStyle: cursorStyle ?? 'block',
    fontFamily: token('--font-terminal'),
    fontSize: textSize(),
  };
}

/** What they say about the logs of servers. */
function readFilters() {
  const { hideNotModified, markErrors } = document.documentElement.dataset;
  return { hideNotModified: hideNotModified === 'true', markErrors: markErrors !== 'false' };
}

let filters = '';

function applyChoices() {
  const choices = readChoices();
  // Every one of them, not only up to the first that is new.
  const isNew = allShells().filter((shell) => shell.setOptions(choices)).length > 0;
  if (isNew) fitActive();
  const wanted = readFilters();
  if (JSON.stringify(wanted) !== filters) {
    filters = JSON.stringify(wanted);
    for (const shell of allShells()) shell.setFilters(wanted);
    finder.refresh();
    renderStatus();
  }
  drawWithGpu();
}

let gpuEngine = null;

/** Only what can be seen, as it takes memory. */
async function drawWithGpu() {
  const isWanted = document.documentElement.dataset.gpuDrawing !== 'false';
  if (isWanted && isReady && tabs.length) await (gpuEngine ??= loadScript(GPU_ENGINE).catch(console.warn));
  for (const shell of allShells()) shell.setGpu(isWanted && isReady && isWatched(shell));
}

function changeSettings(changes) {
  document.dispatchEvent(new CustomEvent('settings:change', { detail: changes }));
}

/** The settings keep it, and tell `applyChoices`. */
function zoomTo(terminalZoom) {
  if (terminalZoom !== zoomOf()) {
    changeSettings({ terminalZoom });
  }
  note(`Text size ${terminalZoom}%`);
}

async function prepare() {
  await Promise.all([
    ...ENGINE.map(loadScript),
    connect(HOOKS),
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
  const running = started ? [] : await invoke('terminal_sessions');
  // The user may have opened a tab or left in the meantime.
  if (!tabs.length) {
    if (!onStage) return;
    const { auto_restore: wanted, last_session: last } = persisted;
    const isComingBack = !started && wanted && last?.tabs.length > 0;
    if (running.length) comeBack(last, running);
    else if (isComingBack) openArrangement(last);
    const isEmpty = !(running.length || (isComingBack && last.tabs[last.active_index]?.screen));
    if (!started && isEmpty) welcome.show();
    if (!tabs.length) openTab();
  }
  started = true;
}

/** The page has started over while these shells went on. */
function comeBack(last, running) {
  const left = new Set(running);
  const saved = (last?.tabs ?? []).map((tab) => stillRunning(tab, left));
  const wasFront = saved[last?.active_index];
  const kept = saved.filter(Boolean);
  openTabs({
    tabs: [...kept, ...[...left].map((session) => ({ session }))],
    groups: last?.groups ?? [],
    active_index: Math.max(0, kept.indexOf(wasFront)),
  });
}

/** Whether there is something that only the Terminal can show, or ask about. */
async function isRunning() {
  return (await invoke('terminal_sessions').catch(() => []))?.length > 0;
}

/* ------------------------------------------------------------------ Tabs */

/** Opens a tab, as a saved one if given. */
async function openTab(saved = {}, { show = true } = {}) {
  // Only the very first time. After that, the tab has to be there at once.
  if (!isReady) await ready;
  const { title = '', group = null, stacked = false, shares } = saved;
  const tab = createTab({ name: title, group, isStacked: stacked });
  add(tabs, tab);
  for (const pane of panesOf(saved)) addShell(tab, pane);
  tab.focused = tab.shells[0];
  arrangeShells(tab, shares);
  // Those that open in the background are measured now, while they can be seen.
  for (const shell of tab.shells) shell.fit();
  if (show) activate(tab);
  else render();
  scheduleSave();

  await afterLayout();
  await Promise.all(tab.shells.map((shell) => shell.start()));
}

function createTab({ name, group, isStacked }) {
  const tab = {
    name, // Given by the user
    group, // The group it belongs to, or null
    news: '', // "output" or "bell", since the tab was last in front
    wasShown: false,
    shells: [], // From left to right, or from the top
    focused: null, // The one that is used
    isStacked, // One below the other
  };
  tab.split = createSplit(refs.panes, {
    resized: () => tab === active && fitActive(),
    settled: scheduleSave,
  });
  tab.header = createTabLabel({
    select: () => activate(tab),
    rename: () => renameTab(tab),
    menu: (event) => openTabMenu(event, tab),
    close: () => closeTab(tab),
    open: () => openPort(serverIn(tab).ports[0]),
    restart: () => restart(serverIn(tab)),
    stop: () => stop(serverIn(tab)),
  });
  return tab;
}

function addShell(tab, saved = {}, after = tab.shells.at(-1)) {
  const shell = new Shell(tab.split.element, { ...readChoices(), theme: readTheme() }, saved);
  shell.setFilters(readFilters());
  sight.observe(shell.element);
  after?.element.after(shell.element);
  tab.shells.splice(tab.shells.indexOf(after) + 1, 0, shell);
  return shell;
}

function arrangeShells(tab, shares) {
  const panes = tab.shells.map(({ element }) => element);
  tab.split.arrange(panes, { isStacked: tab.isStacked, shares });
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
  drawWithGpu();
  if (!tab || !onStage) return;
  refreshBranch();
  fitActive();
  for (const shell of tab.shells) shell.refresh();
  tab.focused.focus();
}

/** Brings a shell to the front, with its tab. */
function focusOn(shell) {
  const tab = tabOf(shell);
  if (!tab) return;
  if (tab === active) {
    shell.focus();
    noticeFocus(shell); // It isn't told while the window is in the background
  } else {
    tab.focused = shell;
    activate(tab);
  }
}

/** The user has clicked into it, or it was given the focus. */
function noticeFocus(shell) {
  const tab = tabOf(shell);
  if (!tab || tab !== active) return;
  if (tab.focused !== shell) {
    tab.focused = shell;
    finder.close({ refocus: false });
    refreshBranch();
    scheduleSave();
  }
  renderPanes(tab);
  renderTab(tab);
  renderStatus();
}

/** A second shell beside the one that is used, or below it, in the same folder. */
async function split(isStacked, { isEitherWay = false } = {}) {
  const tab = active;
  const shell = front();
  if (!shell) return openTab();
  if (tab.shells.length >= MOST_SHELLS) return note(`A tab has room for ${MOST_SHELLS} shells`);
  const stacked = tab.shells.length > 1 ? tab.isStacked : isStacked;
  // A tab goes one way only. A button for it has no direction in mind.
  if (stacked !== isStacked && !isEitherWay) {
    return note(`This tab is split ${stacked ? 'into rows. ⇧⌘D adds' : 'into columns. ⌘D adds'} another one`);
  }
  if (!hasRoomToSplit(shell.element, stacked)) return note('The window is too small to split this shell');
  await shell.refreshFolder();
  if (!tab.shells.includes(shell)) return;
  tab.isStacked = stacked;
  welcome.dismiss();
  // Both get half of what the one had.
  const at = tab.shells.indexOf(shell);
  const shares = tab.split.shares.flatMap((share, index) => (index === at ? [share / 2, share / 2] : [share]));
  const added = addShell(tab, { cwd: shell.cwd }, shell);
  tab.focused = added;
  arrangeShells(tab, shares);
  render();
  drawWithGpu();
  scheduleSave();
  added.focus();
  await afterLayout();
  added.start();
}

/** Side by side, or one below the other. */
function turnSplit(tab) {
  tab.isStacked = !tab.isStacked;
  arrangeShells(tab, tab.split.shares);
  scheduleSave();
  focusShell();
}

function stepShell(by) {
  const { shells, focused } = active;
  if (shells.length > 1) focusOn(shells.at((shells.indexOf(focused) + by) % shells.length));
}

/** The last one takes its tab with it. */
function closeShell(shell) {
  const tab = tabOf(shell);
  if (!tab) return;
  if (tab.shells.length === 1) return closeTab(tab);
  keepClosed({ title: '', group: tab.group, panes: [shell.keep()] });
  const at = tab.shells.indexOf(shell);
  const shares = [...tab.split.shares];
  const [freed] = shares.splice(at, 1);
  shares[Math.max(0, at - 1)] += freed;
  tab.shells.splice(at, 1);
  letGo(shell);
  tab.focused = tab.shells[Math.max(0, at - 1)];
  arrangeShells(tab, shares);
  render();
  scheduleSave();
  portManager.expectChange();
  focusShell();
}

/** Ends the shells and lets go of everything the tab holds. */
function closeTab(tab) {
  const index = tabs.indexOf(tab);
  if (index < 0) return;
  const { name: title, group, isStacked: stacked } = tab;
  const panes = tab.shells.map((shell) => shell.keep());
  keepClosed({ title, group, stacked, shares: tab.split.shares, panes });
  tabs.splice(index, 1);
  tab.shells.forEach(letGo);
  tab.split.remove();
  tab.header.header.remove();
  if (tab === active) activate(tabs[index] ?? tabs[index - 1] ?? null);
  else render();
  scheduleSave();
  portManager.expectChange();
}

/** The one observer that all shells share watches the area around them. */
function letGo(shell) {
  sight.unobserve(shell.element);
  clearTimeout(doubts.get(shell));
  doubts.delete(shell);
  shell.close();
}

/** The tabs closed last, with what was on their screens, the latest at the end. */
const closed = [];

function keepClosed({ title, panes: [first, ...rest], ...tab }) {
  // An empty one that nothing was done in would only be in the way.
  if (!title && ![first, ...rest].some(({ text, history }) => text || history.length)) return;
  closed.push({ ...tab, title, ...first, split: rest });
  if (closed.length > CLOSED_LIMIT) closed.shift();
}

function reopenTab() {
  const last = closed.pop();
  if (last) openTab(last);
}

/** An empty name gives the title back to the shell. */
function renameTab(tab) {
  if (tab !== active) activate(tab);
  editName(tab.header.label, {
    title: 'Tab name',
    name: titleOf(tab),
    done: focusShell,
    keep(name) {
      tab.name = name;
      renderTab(tab);
      scheduleSave();
    },
  });
}

function renameGroup(group) {
  editName(group.label.chip, {
    title: 'Group name',
    name: group.name,
    done: focusShell,
    keep(name) {
      group.name = name || group.name;
      renderGroup(group);
      scheduleSave();
    },
  });
}

/* ---------------------------------------------------------------- Groups */

function createGroup({ name, collapsed = false }) {
  const group = { name, collapsed };
  group.label = createGroupLabel({
    toggle: () => toggleGroup(group),
    menu: (event) => openGroupMenu(event, group),
  });
  return group;
}

/** While a group is collapsed, only its tab in front is left to see. */
function toggleGroup(group) {
  group.collapsed = !group.collapsed;
  render();
  scheduleSave();
  focusShell();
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
  focusShell();
}

async function closeGroup(group) {
  const members = membersOf(tabs, group);
  const running = (await invoke('terminal_running')).filter(({ id }) =>
    members.some(({ shells }) => shells.some((shell) => shell.id === id)),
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
  if (onStage) front()?.focus();
};

function openTabMenu(event, tab) {
  // The text field has a menu of its own, with Paste.
  if (tab.header.label.hidden) return;
  const others = groupsOf(tabs).filter((group) => group !== tab.group);
  const ports = tab.shells.flatMap((shell) => shell.ports);
  const server = serverIn(tab);
  const can = controlsOf(tab);
  openMenu(event, {
    label: titleOf(tab),
    onClose: focusShell,
    items: [
      ...ports.slice(0, NAMED_PROGRAMS).map((port) => ({
        label: `Open localhost:${port}`,
        run: () => openPort(port),
      })),
      ...(can.includes('restart') ? [{ label: 'Restart', run: () => restart(server) }] : []),
      ...(can.includes('stop') ? [{ label: 'Stop…', run: () => stop(server) }] : []),
      ...(!server.command && server.latest && !server.ended
        ? [{ label: 'Run last command again', keys: '⌘R', run: () => rerun(server) }]
        : []),
      null,
      { label: 'Rename', keys: '⇧⌘R', run: () => renameTab(tab) },
      ...(tab === active
        ? [
            { label: 'Split side by side', keys: '⌘D', run: () => split(false) },
            { label: 'Split below', keys: '⇧⌘D', run: () => split(true) },
          ].slice(...(tab.shells.length > 1 ? [tab.isStacked ? 1 : 0, tab.isStacked ? 2 : 1] : []))
        : []),
      ...(tab.shells.length > 1
        ? [{ label: tab.isStacked ? 'Put side by side' : 'Put one below the other', run: () => turnSplit(tab) }]
        : []),
      null,
      { label: 'New group', keys: '⇧⌘G', run: () => startGroup(tab) },
      ...others.map((group) => ({ label: `Add to ${group.name}`, run: () => moveTo(tab, group) })),
      ...(tab.group
        ? [{ label: `Remove from ${tab.group.name}`, run: () => moveTo(tab, null) }]
        : []),
      null,
      { label: 'Close tab', ...(tab.shells.length === 1 && { keys: '⌘W' }), run: () => closeTab(tab) },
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

/** Enters a shell's latest command once more, in place of what is on the line. */
async function rerun(shell) {
  if (shell.ended) return;
  if (!shell.latest) note('No command to run again yet');
  else if (!(await repeat(shell))) note('Still running. ⌃C stops it');
}

/** False if something runs in the shell. */
async function repeat(shell) {
  if (!tabOf(shell) || !(await shell.isIdle())) return false;
  await shell.refreshFolder();
  shell.enter(againIn(shell.cwd, shell.latest));
  return true;
}

/** Such as all the servers of a project, after a restart. */
async function rerunGroup(group) {
  const shells = membersOf(tabs, group)
    .flatMap((tab) => tab.shells)
    .filter(({ ended, latest }) => !ended && latest);
  const idle = await Promise.all(shells.map((shell) => shell.isIdle()));
  const ready = shells.filter((_, index) => idle[index]);
  if (!ready.length) {
    note(shells.length ? `Everything in ${group.name} is still running` : 'No commands to run again yet');
    return;
  }
  const question = confirm({
    title: `Run again in ${group.name}?`,
    text: ready.map((shell) => `${titleOf(tabOf(shell))}: ${shell.latest}`).join('\n'),
    action: ready.length === 1 ? 'Run' : `Run All ${ready.length}`,
    isDanger: false,
  });
  if (!(await question.answer)) return;
  for (const shell of ready) await repeat(shell);
}

/* -------------------------------------------------------------- Controls */

/** The shell that the buttons of a tab are about: the one with the server. */
function serverIn({ shells, focused }) {
  return (
    shells.find(({ ports }) => ports.length) ??
    shells.find(({ state }) => state) ??
    (focused.command ? focused : (shells.find(({ command }) => command) ?? focused))
  );
}

/** Which of the buttons make sense for it. */
function controlsOf(tab) {
  const { ports, command, last, latest, isFullScreen, ended } = serverIn(tab);
  // Also a server that ran before Histone was closed.
  const wasServer = !ended && (last?.hasCrashed || kindOf(latest) === 'server');
  const canRestart = command ? command.text && !isFullScreen : wasServer;
  return [
    ports.length > 0 && 'open',
    canRestart && 'restart',
    (command || ports.length > 0) && 'stop',
  ].filter(Boolean);
}

const openPort = (port) =>
  openLink({ url: `http://localhost:${port}` }).catch((error) => note(`Could not open it: ${error}`));

/** Ends what runs in a shell, also in the background. Says whether it is gone. */
async function halt(shell) {
  const name = shell.command?.text ?? 'it';
  note(`Stopping ${name}…`, { stays: true });
  const { owners } = shell;
  const isGone = await shell.stop().catch(() => false);
  if (isGone && !shell.ended) {
    // What isn't in front doesn't hear of that.
    const left = (await invoke('ports_list').catch(() => [])).filter(
      ({ pid, terminalTabId }) => terminalTabId === shell.id && owners.includes(pid),
    );
    for (const pid of new Set(left.map((port) => port.pid))) {
      await invoke('ports_kill', { pid, force: false }).catch(console.error);
    }
  }
  note(isGone ? '' : `${name} is still running`);
  portManager.expectChange();
  return isGone;
}

async function restart(shell) {
  if (shell.ended || !shell.latest) return;
  focusOn(shell);
  if (shell.command && !(await halt(shell))) return;
  await repeat(shell);
}

async function stop(shell) {
  const { command, ports } = shell;
  const where = titleOf(tabOf(shell));
  const question = confirm({
    title: `Stop ${command?.text ? shorten(command.text) : 'the server'}?`,
    text: `It runs in ${where}${ports.length ? ` and listens on ${portsText(ports)}` : ''}. If it doesn't end by itself within a few seconds, it is forced to.`,
    action: 'Stop',
  });
  if ((await question.answer) && tabOf(shell)) await halt(shell);
  focusShell();
}

const shorten = (text) => (text.length > 60 ? `${text.slice(0, 59)}…` : text);

/* ----------------------------------------------------------------- Notes */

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
  await Promise.race([Promise.all(allShells().map((shell) => shell.drawn())), pause(DRAW_PATIENCE_MS)]);
  await Promise.all([saveSession(), saveScreens()]);
}

function pause(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function listPrograms(running) {
  const lines = running.slice(0, NAMED_PROGRAMS).map(({ id, command }) => {
    const shell = allShells().find((candidate) => candidate.id === id);
    const name = shell && tabOf(shell).name;
    return [name && `${name}: `, command, shell?.ports.length && ` (${portsText(shell.ports)})`]
      .filter(Boolean)
      .join('');
  });
  if (running.length > lines.length) lines.push(`and ${running.length - lines.length} more`);
  return lines.join('\n');
}

/** Marks the tabs whose programs wait for connections. */
function showPorts(ports) {
  const before = allShells().map((shell) => shell.ports).join();
  for (const shell of allShells()) {
    const own = ports.filter(
      ({ protocol, terminalTabId }) => protocol === 'TCP' && terminalTabId === shell.id && shell.id !== null,
    );
    const numbers = [...new Set(own.map(({ port }) => port))].sort((a, b) => a - b);
    shell.setPorts(numbers, [...new Set(own.map(({ pid }) => pid))]);
  }
  tabs.forEach(renderTab);
  groupsOf(tabs).forEach(renderGroup);
  if (allShells().map((shell) => shell.ports).join() !== before) showActive();
  onGlance?.();
}

const doubts = new Map(); // Shell -> a timer

/** Output can be the first sign of a server that has started or stopped. */
function watchForServers(shell, text) {
  if (!shell.ports.length) {
    if (shell.hasAddress || !ADDRESS.test(text)) return;
    shell.hasAddress = true;
    portManager.expectChange();
    return;
  }
  clearTimeout(doubts.get(shell));
  const look = async () => {
    if (shell.id !== null && (await shell.isIdle())) portManager.expectChange();
  };
  doubts.set(shell, setTimeout(look, REST_MS));
}

/* ---------------------------------------------------------------- Events */

let restTimer = null;

/** What happens in the shells, see shell.js. */
const HOOKS = {
  printed(shell, text) {
    screenChanged(shell);
    if (!text) return;
    announce(shell, 'output');
    watchForServers(shell, text);
    if (shell === front()) finder.refresh();
  },
  rang: (shell) => announce(shell, 'bell'),
  titled: (shell) => tabOf(shell) && renderTab(tabOf(shell)),
  resized: (shell) => shell === front() && renderStatus(),
  scrolled: (shell) => shell === front() && renderBelow(),
  typed: () => welcome.dismiss(),
  entered: () => portManager.expectChange(),
  changed: scheduleSave,
  stateChanged: renderState,
  finished(shell, last) {
    renderState(shell);
    if (last.hadPorts) portManager.expectChange();
    tellAbout(shell, last);
  },
  ended() {
    render();
    portManager.expectChange();
  },
  focused: noticeFocus,
  hovers: (_, text) => note(text && `⌘-click opens ${text}`, { stays: true }),
  said: (_, text) => note(text),
  filtered(shell) {
    if (shell !== front()) return;
    renderStatus();
    finder.refresh();
  },
};

/** Something was printed, or the bell rang. */
function announce(shell, news) {
  const tab = tabOf(shell);
  if (!tab) return;
  if (tab !== active) {
    // What a restored shell prints while it starts is no news.
    if (!tab.wasShown || tab.news === 'bell') return;
    tab.news = news;
    renderTab(tab);
    if (tab.group) renderGroup(tab.group);
    return;
  }
  if (news !== 'output') return;
  if (shell.term.buffer.active.cursorY >= WELCOME_LINES) welcome.dismiss();
  refs.pulse.classList.add('is-lit');
  clearTimeout(restTimer);
  restTimer = setTimeout(() => refs.pulse.classList.remove('is-lit'), REST_MS);
}

/** A build that took long is over, and the user looks at something else. */
function tellAbout(shell, last) {
  const { text, code, duration, wasFullScreen } = last;
  const { notifyWhenDone } = document.documentElement.dataset;
  const isWanted = notifyWhenDone !== 'false' && duration >= LONG_MS && !wasFullScreen;
  if (!isWanted || isStopped(last)) return;
  const command = shorten(text || 'The command');
  const where = titleOf(tabOf(shell));
  const time = formatDuration(duration);
  if (!document.hasFocus()) {
    const title = code ? `${command} failed` : `${command} is done`;
    const facts = code ? `Exit ${code} after ${time}, in ${where}` : `It took ${time}, in ${where}`;
    invoke('notify', { title, text: facts }).catch(console.error);
  } else if (onStage && !isWatched(shell)) {
    note(`${where}: ${command} ${code ? `failed (exit ${code})` : 'is done'}, ${time}`);
  }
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
    tabs: tabs.map(({ name, shells, group, isStacked, split: { shares } }) => {
      const [first, ...others] = shells.map((shell) => shell.describe());
      return {
        title: name,
        group: group && groups.indexOf(group),
        ...first,
        split: others,
        stacked: isStacked,
        shares: others.length ? shares : [],
      };
    }),
    groups: groups.map(({ name, collapsed }) => ({ name, collapsed })),
  };
}

async function refreshFolders() {
  await Promise.all(allShells().map((shell) => shell.refreshFolder()));
}

async function refreshBranch() {
  const shell = front();
  if (!shell?.cwd) return;
  shell.branch = await invoke('terminal_git_branch', { cwd: shell.cwd }).catch(() => null);
  if (shell === front()) renderStatus();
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

/** Opens an arrangement's tabs next to the open ones, with new shells. */
function openArrangement(arrangement) {
  openTabs({ ...arrangement, tabs: arrangement.tabs.map(asNew) });
}

function openTabs({ tabs: saved, groups: savedGroups, active_index: index }) {
  const groups = savedGroups.map(createGroup);
  saved.forEach((tab, position) => {
    openTab({ ...tab, group: groups[tab.group] ?? null }, { show: position === index });
  });
}

/** Swaps the open tabs for an arrangement's, but keeps those that are busy. */
async function restore(arrangement) {
  const old = [...tabs];
  const idle = await Promise.all(
    old.map(async ({ shells }) => (await Promise.all(shells.map((shell) => shell.isIdle()))).every(Boolean)),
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
        const open = tabs.map(({ shells }) => [...shells]);
        const arrangement = describeTabs();
        // Copies, as the open tabs go on.
        for (const [index, shells] of open.entries()) {
          const saved = arrangement.tabs[index];
          for (const [at, pane] of [saved, ...saved.split].entries()) {
            pane.screen = await shells[at].store(null);
            pane.session = null;
          }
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
      for (const shell of allShells()) {
        // Without it, nothing needs the screens of the open tabs.
        if (!on) shell.screen = '';
        shell.savedPrompt = null;
        shell.isScreenSaved = false;
      }
      await saveSession({ autoRestore: on });
      persisted.auto_restore = on;
      await saveScreens();
    },
    findPresets: () => invoke('presets_find', { folders: [...new Set(allShells().map(({ cwd }) => cwd))].filter(Boolean) }),
    startPreset,
    forgetPreset: ({ path }) => invoke('presets_forget', { path }),
    writePreset,
    onClose: focusShell,
  });
}

/* --------------------------------------------------------------- Presets */

/** Starts everything in a `.histone.json` that doesn't run yet. False if not wanted. */
async function startPreset(preset) {
  const { path, text, name, tabs: wanted } = preset;
  if (!preset.isAgreed) {
    const question = confirm({
      title: `Start ${name}?`,
      text: `${path} runs these commands. Histone asks again only if the file changes.\n\n${describePreset(preset)}`,
      action: 'Start',
      isDanger: false,
    });
    if (!(await question.answer)) return false;
    await invoke('presets_agree', { path, text });
  }
  await refreshFolders();
  const group = groupsOf(tabs).find((candidate) => candidate.name === name) ?? createGroup({ name });
  const members = membersOf(tabs, group);
  let isFirst = true;
  for (const { name: title, panes } of wanted) {
    // One that is open already goes on, or runs its commands again.
    const open = members.find(
      (tab) =>
        tab.name === title &&
        tab.shells.length === panes.length &&
        tab.shells.every(({ cwd, ended }, index) => !ended && cwd === panes[index].folder),
    );
    if (open) {
      members.splice(members.indexOf(open), 1);
      if (isFirst) activate(open);
      for (const [index, shell] of open.shells.entries()) {
        const { command } = panes[index];
        if (command && (await shell.isIdle())) shell.enter(command);
      }
    } else {
      const [first, ...others] = panes.map(({ folder, command }) => ({ cwd: folder, command }));
      openTab({ title, group, ...first, split: others }, { show: isFirst });
    }
    isFirst = false;
  }
  return true;
}

/** Writes the open tabs, or those of the group in front, to a `.histone.json`. */
async function writePreset() {
  await refreshFolders();
  const group = active?.group;
  const members = (group ? membersOf(tabs, group) : tabs).map((tab) => ({
    name: tab.name,
    panes: tab.shells.map(({ cwd, command, latest }) => ({
      folder: cwd,
      command: againIn(cwd, command?.text || (kindOf(latest) === 'server' ? latest : '')),
    })),
  }));
  if (!members.length) throw 'There are no open tabs to write down';
  const preset = presetFor(members);
  if (!preset) throw 'The open tabs have no folder in common. Put those of one project in a group first';
  const { folder, tabs: written } = preset;
  const name = group?.name || folder.split('/').at(-1);
  const question = confirm({
    title: 'Write .histone.json?',
    text: `In ${folder}, with these commands:\n\n${describePreset({ folder, tabs: members })}`,
    action: 'Write',
    isDanger: false,
  });
  if (!(await question.answer)) return;
  try {
    await invoke('presets_write', { folder, name, tabs: written, replace: false });
  } catch (error) {
    if (error !== 'exists') throw error;
    const again = confirm({
      title: 'Replace .histone.json?',
      text: `${folder} already has one. What is in it would be lost.`,
      action: 'Replace',
    });
    if (await again.answer) await invoke('presets_write', { folder, name, tabs: written, replace: true });
  }
}

/* --------------------------------------------------------------- Screens */

let screenTimer = null;
let screenDeadline = 0;

function screenChanged(shell) {
  shell.isScreenSaved = false;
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
    for (const shell of allShells().filter((candidate) => candidate.hasNews())) {
      const screen = await shell.store(isShared(shell) ? null : shell.screen);
      isNew ||= screen !== shell.screen;
      shell.screen = screen;
    }
    if (isNew && started) await saveTabs();
  });
}

/** Whether a workspace or another shell came back from the same file. */
function isShared(shell) {
  const saved = persisted.arrangements.flatMap((arrangement) => arrangement.tabs.flatMap(panesOf));
  return [...saved, ...allShells()].some((other) => other !== shell && other.screen === shell.screen);
}

/* ------------------------------------------------------------------ Size */

let sight = null;

function fitActive() {
  if (onStage) active?.shells.forEach((shell) => shell.fit());
}

function noticeSight(entries) {
  for (const { target, isIntersecting } of entries) {
    allShells()
      .find(({ element }) => element === target)
      ?.setInSight(isIntersecting, fitActive);
  }
}

function afterLayout() {
  return new Promise((resolve) => setTimeout(resolve));
}

/* ------------------------------------------------------------- Rendering */

function render() {
  if (!root) return;
  arrange();
  tabs.forEach((tab, index) => {
    const { header, label, number } = tab.header;
    // The key that brings it to the front, together with ⌘.
    number.textContent = index < 9 ? index + 1 : '';
    tab.split.element.hidden = tab !== active;
    label.ariaSelected = String(tab === active);
    header.classList.toggle('is-active', tab === active);
    header.classList.toggle('is-ended', tab.shells.every(({ ended }) => ended));
    header.classList.toggle('is-grouped', Boolean(tab.group));
    header.classList.toggle('is-last', tabs[index + 1]?.group !== tab.group);
    header.hidden = Boolean(tab.group?.collapsed) && tab !== active;
    renderTab(tab);
    renderPanes(tab);
  });
  groupsOf(tabs).forEach(renderGroup);
  showActive();
  renderStatus();
  onGlance?.();
}

/** There may be more tabs than fit. */
function showActive() {
  active?.header.header.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** Puts the tabs in order, each group behind its name. */
function arrange() {
  const strip = tabs.flatMap(({ group, header: { header } }, index) =>
    group && group !== tabs[index - 1]?.group ? [group.label.header, header] : [header],
  );
  const { children } = refs.tabs;
  // Moving an element takes the focus from it, so only if something changed.
  if (strip.length === children.length && strip.every((element, at) => element === children[at])) return;
  refs.tabs.replaceChildren(...strip);
}

function titleOf(tab) {
  return tab.name || tab.focused.title;
}

function renderTab(tab) {
  const states = tab.shells.map((shell) => shell.state);
  const state = worstOf(states);
  const shell = tab.shells[states.indexOf(state)];
  tab.header.draw({
    title: titleOf(tab),
    news: tab.news,
    ports: tab.shells.flatMap(({ ports }) => ports),
    state,
    about: state && describeState(state, shell.facts),
    isEnded: tab.shells.every(({ ended }) => ended),
    can: controlsOf(tab),
  });
}

function renderPanes({ shells, focused }) {
  for (const shell of shells) shell.element.classList.toggle('is-focused', shell === focused);
}

/** Collapsed, it also speaks for the tabs that can't be seen. */
function renderGroup(group) {
  const members = membersOf(tabs, group);
  const unseen = group.collapsed ? members.filter((tab) => tab !== active) : [];
  const shells = unseen.flatMap((tab) => tab.shells);
  group.label.draw({
    name: group.name,
    count: members.length,
    isCollapsed: group.collapsed,
    news: ['bell', 'output'].find((kind) => unseen.some((tab) => tab.news === kind)) ?? '',
    ports: shells.flatMap(({ ports }) => ports),
    state: worstOf(shells.map((shell) => shell.state)),
  });
}

/** A command has started or ended in it, or a build. */
function renderState(shell) {
  const tab = tabOf(shell);
  if (!tab) return;
  renderTab(tab);
  if (tab.group) renderGroup(tab.group);
  if (shell === front()) renderStatus();
}

function renderStatus() {
  const { cwd = '', branch = null, ended, term, command, last, view } = front() ?? {};
  refs.folder.textContent = cwd.replace(/^\/Users\/[^/]+/, '~');
  refs.folder.title = cwd;
  refs.branch.textContent = branch ?? '';
  refs.branch.hidden = !branch;
  const isWorthIt = !command && last && !last.wasFullScreen && (last.duration >= 1000 || last.code);
  refs.result.textContent = isWorthIt ? describeEnd(last) : '';
  refs.result.title = isWorthIt ? `${last.text}: ${describeEnd(last)}` : '';
  refs.result.classList.toggle('is-bad', Boolean(isWorthIt && hasFailed(last)));
  const hidden = view?.hidden ?? 0;
  refs.hiddenButton.hidden = !hidden;
  refs.hiddenButton.textContent = `${hidden} hidden`;
  refs.splitButton.disabled = !term;
  if (!term) refs.size.textContent = '';
  else refs.size.textContent = ended ? 'ended' : `${term.cols}x${term.rows}`;
  renderBelow();
}

let below = 0; // Lines after the last one that can be seen

function renderBelow() {
  const { baseY = 0, viewportY = 0 } = front()?.shown.buffer.active ?? {};
  if (below === baseY - viewportY) return;
  below = baseY - viewportY;
  refs.below.hidden = !below;
  refs.below.textContent = `${below} ${below === 1 ? 'line' : 'lines'} below`;
}

/* ------------------------------------------------------------- Shortcuts */

function shortcutFor(event) {
  const { key, code, shiftKey, altKey } = event;
  if (altKey) {
    const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[key];
    return by && active?.shells.length > 1 ? () => stepShell(by) : null;
  }
  const steps = stepsOf(event);
  if (steps) return () => zoomTo(zoomAfter('terminalZoom', zoomOf(), steps));
  if (shiftKey) {
    if (code === 'BracketLeft') return () => step(-1);
    if (code === 'BracketRight') return () => step(1);
    if (key.toLowerCase() === 'r') return active && (() => renameTab(active));
    if (key.toLowerCase() === 'g') return active && (() => startGroup(active));
    if (key.toLowerCase() === 't') return closed.length > 0 && reopenTab;
    if (key.toLowerCase() === 'd') return () => split(true);
    return null;
  }
  if (key === 't') return () => openTab();
  // With no tab left, Cmd+W is the window's again.
  if (key === 'w') return active && (() => closeShell(front()));
  if (key === 'd') return () => split(false);
  if (key === 'k') return active && (() => clear(front()));
  if (key === 'r') return active && (() => rerun(front()));
  if (key === 'f') return active && finder.open;
  const digit = /^Digit([1-9])$/.exec(code)?.[1];
  return digit ? () => tabs[digit - 1] && activate(tabs[digit - 1]) : null;
}

// Copy and paste are left to macOS and xterm.js, and Ctrl+C to the shell.
function onShortcut(event) {
  if (!event.metaKey || event.ctrlKey) return;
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

function clear(shell) {
  if (shell.clear()) screenChanged(shell);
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
    else show({ text: count(tabs.length), detail: allShells().flatMap(({ ports }) => ports).map((port) => `:${port}`).join(' ') });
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
  isRunning,
  focus: focusShell,
};
