// Port Manager: the pane beside the terminals. It lists open ports, ends their
// owners and follows one owner's system log.
//
// terminal.js owns the button and the space; this file fills it.

import { ICONS } from './shared/icons.js';
import { createKiller, KILL_BUTTON } from './shared/kill.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const POLL_MS = 2500;
/** When to look for the port of a program that was just started, one after the other. */
const START_MS = [1500, 5000];
const LOG_LINES = 400;

const TEMPLATE = `
  <div class="ports-list-view" data-ref="listView">
    <div class="ports-tools">
      <label class="prompt">
        <input class="field" data-ref="search" type="search" placeholder="Search ports" aria-label="Search ports" spellcheck="false" autocomplete="off" />
      </label>
      <button class="text-button" data-ref="refresh" type="button">Refresh</button>
    </div>
    <div class="segments" data-ref="filters" role="group" aria-label="Show">
      <button type="button" data-filter="all">All</button>
      <button type="button" data-filter="apps">Dev &amp; Apps</button>
      <button type="button" data-filter="system">System</button>
    </div>
    <ul class="ports-list" data-ref="list"></ul>
    <p class="popover-empty" data-ref="empty"></p>
    <p class="note" data-ref="note" role="status" hidden></p>
  </div>

  <div class="ports-detail" data-ref="detailView" hidden>
    <div class="ports-tools">
      <button class="text-button ports-back" data-ref="back" type="button" aria-label="Back to all ports">${ICONS.back}Ports</button>
      <button class="text-button" data-ref="jump" type="button">Jump to Tab</button>
    </div>
    <div class="ports-about">
      <h3><span data-ref="name"></span> <span class="ports-number" data-ref="number"></span></h3>
      <p data-ref="facts"></p>
      <code data-ref="command"></code>
      <p class="ports-folder" data-ref="folder"></p>
    </div>
    <div class="ports-tools ports-log-tools">
      <h4>System log</h4>
      <button class="text-button" data-ref="clearLog" type="button">Clear</button>
      <button class="text-button" data-ref="copyLog" type="button">Copy</button>
    </div>
    <div class="ports-log-box">
      <div class="ports-log" data-ref="log" tabindex="0" role="log" aria-label="System log"></div>
      <p class="popover-empty" data-ref="logEmpty"></p>
    </div>
  </div>
`;

/**
 * actions: showTab(id) brings a terminal to the front, portsChanged(ports) runs
 * whenever they were looked up, toggled(isOpen) after the pane opens or closes.
 */
export function createPortManager(panel, actions) {
  panel.innerHTML = TEMPLATE;
  const refs = {};
  for (const element of panel.querySelectorAll('[data-ref]')) {
    refs[element.dataset.ref] = element;
  }

  let onStage = false;
  let ports = [];
  let filter = 'all';
  const rows = new Map(); // By `keyOf`
  const killer = createKiller({
    command: 'ports_kill',
    view: panel,
    note: refs.note,
    redraw: () => {
      if (isOpen()) render();
    },
  });

  /* ----------------------------------------------------------- Lifecycle */

  const isOpen = () => !panel.hidden;

  // Ports are looked up regularly only while the pane is open and can be seen.
  // Otherwise the button and the tabs are updated when there is a reason to:
  // the module or the window comes back, or `expectChange` is called.

  function resume() {
    onStage = true;
    if (isOpen()) killer.start();
    refresh();
  }

  function pause() {
    onStage = false;
    clearTimeout(pollTimer);
    showList();
    killer.stop();
  }

  function toggle() {
    if (isOpen()) close();
    else open();
  }

  function open() {
    panel.hidden = false;
    killer.start();
    actions.toggled(true);
    render();
    refresh();
  }

  function close() {
    showList();
    panel.hidden = true;
    killer.stop();
    actions.toggled(false);
    schedule();
  }

  /* ----------------------------------------------------------------- List */

  let pollTimer = null;
  let asking = null;
  let waits = []; // What is left of START_MS

  function schedule() {
    clearTimeout(pollTimer);
    if (!onStage || document.hidden) return;
    const wait = isOpen() ? POLL_MS : waits.shift();
    if (wait) pollTimer = setTimeout(refresh, wait);
  }

  /** A command or a shell has just started or ended. */
  function expectChange() {
    if (!onStage || isOpen()) return;
    waits = [...START_MS];
    schedule();
  }

  /** Asks for the ports now, then again after a while. */
  function refresh() {
    asking ??= ask().finally(() => {
      asking = null;
      schedule();
    });
    return asking;
  }

  async function ask() {
    if (document.hidden) return;
    try {
      ports = await invoke('ports_list');
    } catch (error) {
      if (isOpen()) killer.say(error);
      return;
    }
    actions.portsChanged(ports);
    killer.check((pid) => ports.some((entry) => entry.pid === pid));
    if (isOpen()) render();
  }

  function isWanted({ port, protocol, kind, pid, appName, command, bindAddress }) {
    if (filter !== 'all' && (kind === 'System') !== (filter === 'system')) return false;
    const text = `:${port} ${protocol} ${kind} ${pid} ${appName} ${bindAddress} ${command}`;
    return text.toLowerCase().includes(refs.search.value.trim().toLowerCase());
  }

  function render() {
    for (const button of refs.filters.children) {
      button.ariaPressed = String(button.dataset.filter === filter);
    }

    // Rows are kept, so that polling doesn't disturb the pointer or the focus.
    const wanted = ports.filter(isWanted);
    const keys = new Set(wanted.map(keyOf));
    for (const [key, row] of rows) {
      if (keys.has(key)) continue;
      row.element.remove();
      rows.delete(key);
    }
    wanted.forEach((entry, index) => {
      const key = keyOf(entry);
      if (!rows.has(key)) rows.set(key, createRow());
      const row = rows.get(key);
      row.update(entry);
      if (refs.list.children[index] !== row.element) {
        refs.list.insertBefore(row.element, refs.list.children[index] ?? null);
      }
    });

    refs.empty.hidden = wanted.length > 0;
    refs.empty.textContent = ports.length ? 'No matches' : 'No open ports';
    renderDetail();
  }

  function createRow() {
    const element = document.createElement('li');
    element.className = 'ports-row';
    element.innerHTML = `
      <button class="ports-open" type="button">
        <span class="ports-line">
          <span class="ports-number"></span>
          <span class="badge"></span>
          <span class="ports-uptime"></span>
        </span>
        <span class="ports-line ports-owner"><span></span><span></span></span>
      </button>
      ${KILL_BUTTON}
    `;
    const [number, badge, uptime, owner, address] = element.querySelectorAll('span:not(.ports-line)');
    const kill = element.querySelector('.kill');
    let entry = null;

    element.addEventListener('click', () => showDetail(entry));
    kill.addEventListener('click', (event) => {
      event.stopPropagation();
      end(entry, event.altKey);
    });

    function update(next) {
      entry = next;
      const { port, protocol, kind, pid, appName, bindAddress } = entry;
      const isEnding = killer.isEnding(pid);
      number.textContent = `:${port}/${protocol.toLowerCase()}`;
      badge.textContent = kind;
      uptime.textContent = isEnding ? 'Stopping…' : entry.uptime;
      owner.textContent = appName;
      owner.title = entry.command;
      address.textContent = `pid ${pid} on ${bindAddress}`;
      element.classList.toggle('is-ending', isEnding);
      killer.label(kill, `${appName} on port ${port}`);
    }

    return { element, update };
  }

  async function end({ pid, appName, port }, force) {
    if (await killer.end(pid, appName, force, `on port ${port}`)) setTimeout(refresh, 300);
  }

  /* --------------------------------------------------------------- Detail */

  let shown = null; // The entry whose log is open
  let isGone = false;
  // Starting and stopping the log, one after the other.
  let logCalls = Promise.resolve();

  function showDetail(entry) {
    shown = entry;
    isGone = false;
    refs.folder.textContent = '';
    clearLog();
    refs.listView.hidden = true;
    refs.detailView.hidden = false;
    renderDetail();
    refs.back.focus({ focusVisible: false });

    logCalls = logCalls.then(async () => {
      // The user may have moved on in the meantime.
      const isShown = () => shown?.pid === entry.pid;
      if (!isShown()) return;
      try {
        await listening;
        const { cwd } = await invoke('ports_stream_logs', { pid: entry.pid });
        if (isShown()) refs.folder.textContent = cwd ? `in ${cwd}` : '';
      } catch (error) {
        if (isShown()) addLog(String(error));
      }
    });
  }

  function showList() {
    if (!shown) return;
    const row = rows.get(keyOf(shown));
    shown = null;
    refs.detailView.hidden = true;
    refs.listView.hidden = false;
    row?.element.querySelector('button').focus();
    clearLog();
    logCalls = logCalls.then(() => invoke('ports_stop_logs')).catch(console.error);
  }

  function renderDetail() {
    if (!shown) return;
    const current = ports.find((entry) => keyOf(entry) === keyOf(shown));
    isGone = !current;
    shown = current ?? shown;
    const { appName, port, pid, protocol, kind, bindAddress, uptime, terminalTabId } = shown;
    refs.name.textContent = appName;
    refs.number.textContent = `:${port}`;
    refs.facts.textContent = [
      `pid ${pid}`,
      isGone ? 'closed' : `up ${uptime}`,
      `${protocol} ${kind}`,
      `on ${bindAddress}`,
    ].join(', ');
    refs.command.textContent = shown.command;
    refs.jump.hidden = terminalTabId === null;
    renderLogEmpty();
  }

  /* ------------------------------------------------------------------ Log */

  let lines = [];
  let waiting = []; // Received, but not drawn yet
  let copyTimer = null;

  const listening = listen('ports:log', ({ payload }) => {
    if (shown?.pid === payload.pid) addLog(payload.line);
  });

  /** The view already says which process this is, and today is today. */
  function trim(line) {
    return line.replace(/^\d{4}-\d\d-\d\d (\S+ \S+) +.*?\[\d+:[\da-f]+\] /, '$1 ');
  }

  function addLog(text) {
    if (!waiting.length) requestAnimationFrame(drawLog);
    waiting.push(...text.split('\n').map(trim));
    if (waiting.length > LOG_LINES) waiting = waiting.slice(-LOG_LINES);
  }

  function drawLog() {
    if (!waiting.length) return;
    const { log } = refs;
    // Stay at the end, unless the user has scrolled up to read.
    const { scrollHeight, scrollTop } = log;
    const follows = scrollHeight - scrollTop - log.clientHeight < 24;
    const excess = log.children.length + waiting.length - LOG_LINES;
    if (excess > 0) {
      for (const line of [...log.children].slice(0, excess)) line.remove();
      // What the user is reading stays where it is.
      if (!follows) log.scrollTop = scrollTop - (scrollHeight - log.scrollHeight);
    }
    log.append(
      ...waiting.map((line) => {
        const element = document.createElement('div');
        element.textContent = line;
        return element;
      }),
    );
    lines.push(...waiting);
    waiting = [];
    lines = lines.slice(-LOG_LINES);
    if (follows) log.scrollTop = log.scrollHeight;
    renderLogEmpty();
  }

  function clearLog() {
    lines = [];
    waiting = [];
    refs.log.replaceChildren();
    renderLogEmpty();
  }

  function renderLogEmpty() {
    refs.logEmpty.hidden = lines.length > 0;
    refs.clearLog.disabled = refs.copyLog.disabled = !lines.length;
    if (!shown) return;
    const hint =
      shown.terminalTabId === null
        ? 'What a program prints goes to the terminal it was started in.'
        : 'What this program prints is in its tab.';
    refs.logEmpty.textContent = isGone
      ? 'This port is closed.'
      : `Nothing in the macOS log yet. ${hint}`;
  }

  async function copyLog() {
    let label = 'Copied';
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
    } catch {
      label = 'Could not copy';
    }
    refs.copyLog.textContent = label;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      refs.copyLog.textContent = 'Copy';
    }, 1500);
  }

  /* --------------------------------------------------------------- Events */

  refs.search.addEventListener('input', render);
  refs.refresh.addEventListener('click', refresh);
  refs.filters.addEventListener('click', ({ target }) => {
    if (!target.dataset.filter) return;
    filter = target.dataset.filter;
    render();
  });
  refs.back.addEventListener('click', showList);
  refs.jump.addEventListener('click', () => {
    const { terminalTabId } = shown;
    // In a narrow window, the pane lies on top of the terminals.
    if (getComputedStyle(panel).position === 'absolute') close();
    actions.showTab(terminalTabId);
  });
  refs.clearLog.addEventListener('click', clearLog);
  refs.copyLog.addEventListener('click', copyLog);
  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (shown) showList();
    else close();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(pollTimer);
    else if (onStage) refresh();
  });

  return { toggle, close, resume, pause, expectChange };
}

function keyOf({ pid, protocol, port }) {
  return `${pid} ${protocol} ${port}`;
}
