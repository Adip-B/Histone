// System: how busy this Mac is, and with what.
//
// Numbers are asked for only while they can be seen: this module is on the
// stage and the window isn't hidden. The view is built once per visit; after
// that, only the texts and bars that changed are touched.

import { ICONS } from './shared/icons.js';
import { createKiller, KILL_BUTTON } from './shared/kill.js';
import { describeRate } from './shared/rate.js';

const { invoke } = window.__TAURI__.core;

const POLL_MS = 2000;
const GLANCE_MS = 4000;
/** Processes, depending on how much room there is. */
const [FEWEST, MOST] = [8, 30];
const GIB = 2 ** 30;
/** In bytes a second. A graph of less than this stays low. */
const QUIET_RATE = 50_000;
const MIB = 2 ** 20;

/** One column for each look at the numbers, so a graph covers about a minute. */
const GRAPH = { columns: 30, lines: 3 };

const metric = (id, title, extra = '') => `
  <article class="card metric ${extra}" data-ref="${id}Card">
    <h3 class="frame-title">${title}</h3>
    <span class="frame-note" data-ref="${id}Badge"></span>
    <div class="metric-top">
      <p class="metric-value"><span data-ref="${id}Value">-</span> <small data-ref="${id}Of"></small></p>
      <pre class="graph" data-ref="${id}Graph" aria-hidden="true"></pre>
    </div>
    <div class="meter" data-ref="${id}Meter" role="meter" aria-label="${title}" aria-valuemin="0" aria-valuemax="100"></div>
    <p class="metric-facts"><span data-ref="${id}Left"></span><span data-ref="${id}Right"></span></p>
  </article>
`;

const TEMPLATE = `
  <div class="system">
    <p class="system-host" data-ref="host"><span data-ref="machine">-</span><span data-ref="uptime"></span></p>
    <div class="metrics">
      ${metric('cpu', 'CPU')}
      ${metric('gpu', 'GPU', 'is-extra')}
      ${metric('memory', 'Memory')}
      ${metric('network', 'Network', 'is-extra')}
      ${metric('storage', 'Storage')}
      ${metric('battery', 'Battery')}
    </div>
    <section class="card processes" aria-labelledby="processes-title">
      <h3 class="frame-title" id="processes-title">Top Processes</h3>
      <div class="frame-note segments" data-ref="orders" role="group" aria-label="Sort by">
        <button type="button" data-order="memory">Memory</button>
        <button type="button" data-order="cpu">CPU</button>
      </div>
      <table>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">PID</th>
            <th scope="col" data-ref="cpuHead" title="100% is one core">CPU</th>
            <th scope="col" data-ref="memoryHead">Memory</th>
            <th></th>
          </tr>
        </thead>
        <tbody data-ref="list"></tbody>
      </table>
      <p class="note" data-ref="note" role="status" hidden></p>
    </section>
  </div>
`;

let sortBy = 'memory';
let snapshot = null; // The last one, to have something to show on the next visit
const past = { at: 0, cpu: [], memory: [], gpu: [], network: [] }; // Oldest first
let view = null; // Only while on the stage

/* ------------------------------------------------------------- Lifecycle */

function mount(container) {
  container.innerHTML = TEMPLATE;
  const refs = {};
  for (const element of container.querySelectorAll('[data-ref]')) {
    refs[element.dataset.ref] = element;
  }
  const killer = createKiller({
    command: 'system_kill_process',
    view: refs.list,
    note: refs.note,
    redraw: render,
  });
  // The page may have got more room, for more processes or for the GPU and the network.
  const sizes = new ResizeObserver(() => fit() && refresh());
  view = { container, refs, rows: [], killer, sizes, shown: [], hasExtras: false };

  refs.orders.addEventListener('click', ({ target }) => {
    if (!target.dataset.order || target.dataset.order === sortBy) return;
    sortBy = target.dataset.order;
    renderOrder();
    refresh();
  });
  // The list may have been held in place until now.
  refs.list.addEventListener('mouseleave', render);
  refs.list.addEventListener('focusout', () => setTimeout(render));
  document.addEventListener('visibilitychange', onVisibility);

  killer.start();
  renderOrder();
  fit();
  render();
  refresh();
  sizes.observe(container);
}

/** Fills the room there is. Gives back whether that needs numbers that aren't here yet. */
function fit() {
  const { container, refs, rows } = view;
  // The style sheet decides when there is room for them.
  const hadExtras = view.hasExtras;
  view.hasExtras = refs.gpuCard.offsetWidth > 0;

  while (rows.length < FEWEST) addRow();
  const { paddingTop, paddingBottom } = getComputedStyle(container);
  const room = container.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom);
  const page = container.firstElementChild.offsetHeight;
  const more = Math.floor((room - page) / rows[0].element.offsetHeight);
  const count = Math.min(MOST, Math.max(FEWEST, rows.length + more));
  const hadRows = rows.length;
  while (rows.length < count) addRow();
  for (const row of rows.splice(count)) row.element.remove();
  return rows.length > hadRows || (view.hasExtras && !hadExtras);
}

function addRow() {
  const row = createRow();
  view.rows.push(row);
  view.refs.list.append(row.element);
}

function unmount() {
  pause();
  document.removeEventListener('visibilitychange', onVisibility);
  view.sizes.disconnect();
  view.killer.stop();
  view = null;
}

function onVisibility() {
  if (document.hidden) pause();
  else refresh();
}

/* --------------------------------------------------------------- Polling */

let timer = null;
let turn = 0; // Answers to anything but the latest question are dropped

function pause() {
  clearTimeout(timer);
  turn += 1;
}

/** Asks now, and again after a while for as long as the view can be seen. */
async function refresh() {
  pause();
  if (document.hidden) return;
  const mine = turn;
  let next = null;
  let failure = null;
  try {
    const watch = [...new Set([...view.shown.map(({ pid }) => pid), ...view.killer.pids()])];
    next = await invoke('system_get_snapshot', {
      sortBy,
      watch,
      extras: view.hasExtras,
      count: view.rows.length,
    });
  } catch (error) {
    failure = error;
  }
  if (mine !== turn) return;

  timer = setTimeout(refresh, POLL_MS);
  if (failure) {
    view.killer.say(failure);
    return;
  }
  snapshot = next;
  record(next);
  view.killer.check((pid) => next.watchedProcesses.some((process) => process.pid === pid));
  render();
}

/** After a break, the graphs start again, as nobody knows what was in between. */
function record({ cpu, memory, gpu, network }) {
  const now = Date.now();
  const isBreak = now - past.at > 5 * POLL_MS;
  past.at = now;
  const values = {
    cpu: cpu.usagePercent,
    memory: (memory.usedBytes / memory.totalBytes) * 100,
    gpu: gpu?.usagePercent,
    network: network?.receivedRate,
  };
  for (const [id, value] of Object.entries(values)) {
    past[id] = value == null ? [] : [...(isBreak ? [] : past[id]), value].slice(-GRAPH.columns);
  }
}

/* --------------------------------------------------------------- Drawing */

function render() {
  if (!view || !snapshot) return;
  renderHost();
  renderMetrics();
  renderProcesses();
}

function renderHost() {
  const { hostname, osVersion, cpuBrand, uptimeSeconds } = snapshot.host;
  const { refs } = view;
  if (refs.host.title !== hostname) refs.host.title = hostname;
  setText(refs.machine, `${cpuBrand}, ${osVersion}`);
  setText(refs.uptime, `up ${describeUptime(uptimeSeconds)}`);
}

function renderMetrics() {
  const { host, cpu, memory, disk, battery } = snapshot;
  for (const id of ['cpu', 'memory', 'gpu']) setText(view.refs[`${id}Graph`], graph(past[id]));
  if (view.hasExtras) renderExtras();

  setMetric('cpu', {
    percent: cpu.usagePercent,
    value: percentage(cpu.usagePercent),
    badge: `${host.coreCount} cores`,
    left: 'Load 1/5/15m',
    right: [cpu.loadOne, cpu.loadFive, cpu.loadFifteen].map((load) => load.toFixed(2)).join(' '),
  });

  const memoryPercent = (memory.usedBytes / memory.totalBytes) * 100;
  setMetric('memory', {
    percent: memoryPercent,
    value: (memory.usedBytes / GIB).toFixed(1),
    of: `/ ${(memory.totalBytes / GIB).toFixed(1)} GB`,
    badge: percentage(memoryPercent),
    left: memory.swapUsedBytes ? 'Swap' : '',
    right: memory.swapUsedBytes ? `${(memory.swapUsedBytes / GIB).toFixed(1)} GB` : '',
  });

  if (disk) {
    const diskPercent = (disk.usedBytes / disk.totalBytes) * 100;
    // Disks are sold and shown in units of 1000, memory in units of 1024.
    const [unit, size, digits] = disk.totalBytes < 1e12 ? ['GB', 1e9, 1] : ['TB', 1e12, 2];
    const amount = (bytes) => (bytes / size).toFixed(digits);
    setMetric('storage', {
      percent: diskPercent,
      value: amount(disk.usedBytes),
      of: `/ ${amount(disk.totalBytes)} ${unit}`,
      badge: percentage(diskPercent),
      left: disk.name,
      right: `${amount(disk.availableBytes)} ${unit} free`,
    });
  }

  if (battery) {
    const { percent, state, timeRemaining } = battery;
    const until = state === 'Charging' ? 'Until full' : 'Time left';
    setMetric('battery', {
      percent,
      value: `${percent}%`,
      badge: state,
      left: timeRemaining ? until : '',
      right: timeRemaining ?? '',
    });
  } else {
    setMetric('battery', { value: 'AC Power', left: 'This Mac has no battery' });
  }
}

/** What only large windows show. */
function renderExtras() {
  const { gpu, network } = snapshot;
  const { refs } = view;
  // From before there was room for them.
  if (!network) return;
  if (gpu) {
    setMetric('gpu', {
      percent: gpu.usagePercent,
      value: percentage(gpu.usagePercent),
      badge: gpu.coreCount ? `${gpu.coreCount} cores` : '',
      left: gpu.memoryBytes ? 'Memory' : gpu.name,
      right: gpu.memoryBytes ? `${(gpu.memoryBytes / GIB).toFixed(1)} GB` : '',
    });
    if (refs.gpuCard.title !== gpu.name) refs.gpuCard.title = gpu.name;
  } else setMetric('gpu', { value: '-', left: 'macOS says nothing about it' });

  const [value, unit] = describeRate(network.receivedRate);
  // Compared with the busiest moment in the graph, unless hardly anything is going on.
  const top = Math.max(QUIET_RATE, ...past.network);
  setText(refs.networkGraph, graph(past.network.map((rate) => (rate / top) * 100)));
  setMetric('network', {
    value,
    of: `${unit} down`,
    left: 'Up',
    right: describeRate(network.sentRate).join(' '),
  });
  const total = [network.receivedBytes, network.sentBytes].map((bytes) => (bytes / 1e9).toFixed(1));
  refs.networkCard.title = `Since this Mac was started: ${total[0]} GB down, ${total[1]} GB up`;
}

/** Two dots on top of each other in every character: ":" for both, "." for one. */
function graph(percentages) {
  const steps = percentages.map((percent) =>
    Math.max(1, Math.round((percent / 100) * GRAPH.lines * 2)),
  );
  return Array.from({ length: GRAPH.lines }, (_, index) => {
    const below = (GRAPH.lines - 1 - index) * 2;
    return steps.map((step) => (step >= below + 2 ? ':' : step > below ? '.' : ' ')).join('');
  }).join('\n');
}

/** Without `percent`, there is no bar. */
function setMetric(id, { percent = null, value, of = '', badge = '', left = '', right = '' }) {
  const { refs } = view;
  setText(refs[`${id}Value`], value);
  setText(refs[`${id}Of`], of);
  setText(refs[`${id}Badge`], badge);
  setText(refs[`${id}Left`], left);
  setText(refs[`${id}Right`], right);

  const meter = refs[`${id}Meter`];
  meter.hidden = percent === null;
  if (percent === null) return;
  const filled = Math.round(Math.min(100, Math.max(0, percent)) * 10) / 10;
  if (meter.ariaValueNow === String(filled)) return;
  meter.ariaValueNow = String(filled);
  meter.style.setProperty('--filled', `${filled}%`);
}

function renderOrder() {
  const { refs } = view;
  for (const button of refs.orders.children) {
    button.ariaPressed = String(button.dataset.order === sortBy);
  }
  refs.cpuHead.ariaSort = sortBy === 'cpu' ? 'descending' : null;
  refs.memoryHead.ariaSort = sortBy === 'memory' ? 'descending' : null;
}

/**
 * While the pointer or the focus is in the list, every process keeps its row.
 * Otherwise the list could change its order just before a click, and the click
 * would end the wrong one.
 */
function renderProcesses() {
  const { refs, rows, killer, shown } = view;
  const isHeld = shown.length > 0 && refs.list.matches(':hover, :focus-within');
  if (isHeld) {
    const current = new Map(
      [...snapshot.watchedProcesses, ...snapshot.topProcesses].map((process) => [process.pid, process]),
    );
    view.shown = shown.map((process) => current.get(process.pid) ?? { ...process, hasEnded: true });
  } else {
    view.shown = snapshot.topProcesses;
  }
  rows.forEach((row, index) => row.update(view.shown[index], killer));
}

function createRow() {
  const element = document.createElement('tr');
  element.className = 'is-empty';
  element.innerHTML = `
    <td><span class="process-name"></span> <span class="process-state"></span></td>
    <td></td>
    <td></td>
    <td></td>
    <td>${KILL_BUTTON}</td>
  `;
  const [, pid, cpu, memory] = element.cells;
  const name = element.querySelector('.process-name');
  const state = element.querySelector('.process-state');
  const kill = element.querySelector('.kill');
  let process = null;

  kill.addEventListener('click', async (event) => {
    if (await view.killer.end(process.pid, process.name, event.altKey)) setTimeout(checkSoon, 300);
  });

  function update(next, killer) {
    process = next;
    element.classList.toggle('is-empty', !process);
    if (!process) return;
    const isEnding = !process.hasEnded && killer.isEnding(process.pid);
    element.classList.toggle('is-ending', isEnding || Boolean(process.hasEnded));
    setText(name, process.name);
    if (name.title !== process.name) name.title = process.name;
    setText(state, process.hasEnded ? 'Ended' : isEnding ? 'Stopping…' : '');
    setText(pid, String(process.pid));
    setText(cpu, process.hasEnded ? '-' : `${process.cpuPercent.toFixed(1)}%`);
    setText(memory, process.hasEnded ? '-' : `${megabytes(process.memoryBytes)} MB`);
    kill.disabled = Boolean(process.hasEnded);
    killer.label(kill, `${process.name}, process ${process.pid}`);
  }

  return { element, update };
}

/** The user may have left in the meantime. */
function checkSoon() {
  if (view) refresh();
}

/* --------------------------------------------------------------- Helpers */

/** Leaves the page alone if nothing has changed. */
function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function percentage(value) {
  return `${Math.round(value)}%`;
}

function megabytes(bytes) {
  return Math.round(bytes / MIB).toLocaleString('en-US');
}

function describeUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  if (days) return `${days}d ${hours}h ${minutes}m`;
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** For Home: the numbers that change. */
function glance(show) {
  let isOver = false;
  let next = null;
  const tell = () => {
    const { cpu, memory, battery } = snapshot;
    show({
      text: `CPU ${percentage(cpu.usagePercent)}, memory ${percentage((memory.usedBytes / memory.totalBytes) * 100)}`,
      detail: battery ? `Battery ${battery.percent}%` : '',
    });
  };
  const ask = async () => {
    clearTimeout(next);
    if (document.hidden) return;
    try {
      snapshot = await invoke('system_get_snapshot', { sortBy, watch: [], brief: true });
      if (!isOver) tell();
    } catch (error) {
      if (!isOver) show({ text: String(error) });
    }
    clearTimeout(next);
    if (!isOver) next = setTimeout(ask, GLANCE_MS);
  };
  if (snapshot) tell();
  document.addEventListener('visibilitychange', ask);
  ask();
  return () => {
    isOver = true;
    clearTimeout(next);
    document.removeEventListener('visibilitychange', ask);
  };
}

export const system = {
  id: 'system',
  title: 'System',
  icon: ICONS.system,
  mount,
  unmount,
  render,
  glance,
};
