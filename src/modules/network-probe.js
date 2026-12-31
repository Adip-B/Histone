// Network Probe: what stands between this Mac and the internet.
//
// Nothing runs by itself; tests start with a click and end on their own. The last
// results stay in memory, so they are still there after a visit to another module.
//
// Hosts, certificates and headers come from the network, so everything goes into
// the page as text, never as HTML.

import { ICONS } from './shared/icons.js';

const { invoke } = window.__TAURI__.core;

const TEMPLATE = `
  <div class="probe">
    <div class="probe-top">
      <div class="probe-pills" data-ref="pills"></div>
      <span class="probe-time" data-ref="time"></span>
      <button class="text-button probe-clear" data-ref="clear" type="button" title="Forget these results" hidden>Clear</button>
      <button class="text-button is-strong probe-run" data-ref="run" type="button"></button>
    </div>
    <div class="bead" data-ref="bead" hidden></div>
    <p class="probe-signals" data-ref="signals" hidden></p>
    <form class="card probe-custom" data-ref="form">
      <input class="field" data-ref="target" type="text" placeholder="Test a domain or address" aria-label="Domain or address" spellcheck="false" autocomplete="off" autocapitalize="off" />
      <input class="field probe-port" data-ref="port" type="text" inputmode="numeric" maxlength="5" placeholder="Port" aria-label="Port" autocomplete="off" />
      <button class="text-button is-strong probe-run" data-ref="test" type="submit">Test</button>
    </form>
    <div data-ref="custom" role="status"></div>
    <div class="probe-grid" data-ref="cards"></div>
  </div>
`;

// Kept between visits.
let report = null;
let failure = null;
let isRunning = false;
const NOTHING_TESTED = { target: '', port: '', result: null, error: null, isRunning: false };
const custom = { ...NOTHING_TESTED };

let refs = null; // Only while on the stage
let onGlance = null; // Only while Home is

/* ------------------------------------------------------------- Lifecycle */

function mount(container) {
  container.innerHTML = TEMPLATE;
  refs = {};
  for (const element of container.querySelectorAll('[data-ref]')) {
    refs[element.dataset.ref] = element;
  }
  refs.target.value = custom.target;
  refs.port.value = custom.port;
  refs.target.addEventListener('input', () => {
    custom.target = refs.target.value;
  });
  refs.port.addEventListener('input', () => {
    custom.port = refs.port.value;
  });
  refs.run.addEventListener('click', runAll);
  refs.clear.addEventListener('click', clear);
  refs.form.addEventListener('submit', (event) => {
    event.preventDefault();
    runCustom();
  });
  render();
}

function unmount() {
  refs = null;
}

/* --------------------------------------------------------------- Testing */

async function runAll() {
  if (isRunning) return;
  isRunning = true;
  failure = null;
  renderRunning();
  try {
    report = await invoke('network_run_full_probe');
  } catch (error) {
    failure = String(error);
  }
  isRunning = false;
  render();
  onGlance?.();
}

async function runCustom() {
  if (custom.isRunning || !custom.target.trim()) return;
  const port = custom.port.trim();
  custom.result = null;
  custom.error = null;
  if (port && !(/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
    custom.error = 'Ports go from 1 to 65535';
    renderCustom();
    return;
  }
  custom.isRunning = true;
  renderCustom();
  try {
    custom.result = await invoke('network_probe_custom', {
      target: toAscii(custom.target.trim()),
      port: port ? Number(port) : null,
    });
  } catch (error) {
    custom.error = String(error);
  }
  custom.isRunning = false;
  renderCustom();
}

/** Back to how the page was before the first test. */
function clear() {
  report = null;
  failure = null;
  Object.assign(custom, NOTHING_TESTED);
  refs.target.value = refs.port.value = '';
  render();
  // The button that was pressed is gone.
  refs.run.focus();
  onGlance?.();
}

/** Names with other letters have a second form, which DNS uses. */
function toAscii(text) {
  if (/^[\x00-\x7f]*$/.test(text)) return text;
  const hasScheme = text.includes('://');
  try {
    const { href } = new URL(hasScheme ? text : `http://${text}`);
    return hasScheme ? href : href.slice('http://'.length);
  } catch {
    return text;
  }
}

/* --------------------------------------------------------------- Drawing */

function render() {
  if (!refs) return;
  renderRunning();
  renderCustom();
  renderSummary();
  if (report) {
    refs.cards.replaceChildren(
      tlsCard(report.tls),
      webCard(report.web),
      dnsCard(report.dns),
      gatewayCard(report.gateway, report.systemProxy),
      portsCard(report.ports),
    );
  } else {
    refs.cards.replaceChildren(introCard());
  }
}

function renderRunning() {
  if (!refs) return;
  refs.run.classList.toggle('is-running', isRunning);
  refs.run.ariaDisabled = String(isRunning);
  refs.bead.hidden = !isRunning;
  refs.run.textContent = isRunning ? 'Testing…' : 'Run All Tests';
  refs.time.textContent = failure ?? (report ? `Last run ${clock(report.finishedAt)}` : '');
  renderClear();
}

/** Only there while there is something to clear, and nothing on its way. */
function renderClear() {
  refs.clear.hidden = !(report || failure || custom.result || custom.error);
  refs.clear.disabled = isRunning || custom.isRunning;
}

function renderSummary() {
  const guards = report?.detectedGuards ?? [];
  const signals = report?.guardSignals ?? [];
  refs.pills.replaceChildren(...(report ? summaryPills(report) : []));
  refs.signals.hidden = !guards.length;
  refs.signals.textContent = `Seen in: ${signals.map(({ signal }) => signal).join('; ')}`;
}

function summaryPills({ tls, web, dns, gateway, detectedGuards: guards }) {
  const has = (checks, status) => checks.some((check) => check.status === status);
  const isOffline = !web.some((check) => check.httpCode);
  const guard = guards.length ? guards.map(shortGuard).join(', ') : isOffline ? 'Unknown' : 'None Detected';

  const inspected = has(tls, 'inspected');
  const filtered = has(web, 'filtered') || has(web, 'blocked');
  const changed = has(dns.comparisons, 'filtered');
  const ping = gateway.gatewayPing?.averageMs;
  return [
    pill('Guard', guard, guards.length ? 'bad' : isOffline ? '' : 'good', 'is-guard'),
    pill(
      'TLS',
      inspected ? 'Inspected' : has(tls, 'clear') ? 'Clear' : 'No Answer',
      inspected ? 'bad' : has(tls, 'clear') ? 'good' : '',
    ),
    pill(
      'Web Filter',
      isOffline ? 'No Answer' : filtered ? 'Active' : 'Clear',
      isOffline ? '' : filtered ? 'bad' : 'good',
    ),
    pill(
      'DNS',
      changed ? 'Filtered' : has(dns.comparisons, 'clear') ? 'Clear' : has(dns.comparisons, 'differs') ? 'Differs' : 'No Answer',
      changed ? 'bad' : has(dns.comparisons, 'clear') ? 'good' : '',
    ),
    pill('Gateway', ping == null ? 'No Reply' : `${Math.round(ping)} ms`, ping == null ? '' : 'good'),
  ];
}

const pill = (name, value, tone, extra = '') =>
  h('span', { class: `probe-pill ${extra}` }, mark(tone), h('span', {}, `${name}: `, h('b', {}, value)));

/* ----------------------------------------------------------------- Cards */

function introCard() {
  return h(
    'section',
    { class: 'card probe-card is-wide probe-intro' },
    introIcon(),
    h('p', {}, 'See whether this network inspects, filters or blocks your connections.'),
    h(
      'p',
      {},
      'Tests only run when you start them. They contact example.com, github.com, 1.1.1.1 and test pages of Fortinet, Sophos and Cisco, which a network administrator may see in their logs.',
    ),
  );
}

function introIcon() {
  const element = h('span', { class: 'probe-icon' });
  element.innerHTML = ICONS.networkProbe;
  return element;
}

function card(title, ...content) {
  return h(
    'section',
    { class: 'card probe-card' },
    h('h3', { class: 'frame-title' }, title),
    ...content,
  );
}

const TLS_LABELS = { clear: 'Clear', inspected: 'Inspected', unverified: 'Private', error: 'No Answer' };
const WEB_LABELS = { clear: 'Clear', filtered: 'Filtered', blocked: 'Blocked', error: 'No Answer' };
const DNS_LABELS = { clear: 'Clear', filtered: 'Filtered', differs: 'Differs', error: 'No Answer' };
const BAD = ['inspected', 'filtered', 'blocked'];

/** What was tested, its result, and who is behind it. */
function row(title, check, labels, ...details) {
  const tone = check.status === 'clear' ? 'good' : BAD.includes(check.status) ? 'bad' : '';
  return h(
    'div',
    { class: 'probe-row' },
    h(
      'div',
      { class: 'probe-line' },
      h('span', { class: 'probe-name', title }, title),
      check.vendor && h('span', { class: 'badge is-vendor' }, check.vendor),
      h('span', { class: 'probe-status' }, labels[check.status], mark(tone)),
    ),
    ...details,
  );
}

const detail = (text, title = text) => h('p', { class: 'probe-detail', title }, text);

function tlsCard(checks) {
  return card(
    'SSL/TLS Inspection',
    ...checks.map((check) =>
      row(check.host, check, TLS_LABELS, detail(check.issuerName ?? check.reason, check.issuer ?? check.reason)),
    ),
  );
}

function webCard(checks) {
  return card(
    'Web Filter & Captive Portal',
    ...checks.map((check) => row(check.label, check, WEB_LABELS, detail(describePage(check), check.url))),
  );
}

const describePage = ({ httpCode, reason }) => (httpCode ? `HTTP ${httpCode}: ${reason}` : reason);

function dnsCard({ servers, comparisons }) {
  return card(
    'DNS Comparison',
    ...comparisons.map((check) =>
      row(
        check.domain,
        check,
        DNS_LABELS,
        h(
          'div',
          { class: 'probe-compare', title: check.reason },
          answers('Your DNS', check.localAnswers),
          answers('1.1.1.1', check.dohAnswers),
        ),
        check.reason !== 'Same answer' && detail(check.reason),
      ),
    ),
    h(
      'p',
      { class: 'probe-foot', title: servers.join('\n') },
      'DNS server ',
      h('code', {}, servers[0] ?? 'unknown'),
      servers.length > 1 && ` and ${servers.length - 1} more`,
    ),
  );
}

function answers(title, addresses) {
  return h(
    'div',
    { title: addresses.join('\n') },
    h('span', {}, title),
    h('code', {}, addresses[0] ?? 'No address'),
    addresses.length > 1 && h('span', {}, `+${addresses.length - 1}`),
  );
}

function gatewayCard(health, proxy) {
  const { interface: device, interfaceName, gateway, gatewayPing, internetPing } = health;
  const proxies = [
    ['PAC', proxy.pacUrl],
    ['HTTP', proxy.httpProxy],
    ['HTTPS', proxy.httpsProxy],
    ['SOCKS', proxy.socksProxy],
  ].filter(([, address]) => address);
  return card(
    'Gateway & Latency',
    fact('Interface', interfaceName ? `${interfaceName} (${device})` : (device ?? 'None')),
    fact('Gateway', gateway ?? 'None'),
    fact('Gateway latency', ...describePing(gatewayPing)),
    fact('1.1.1.1 latency', ...describePing(internetPing)),
    proxies.length === 0 && fact('System proxy', 'None'),
    ...proxies.map(([kind, address]) => fact(`System proxy, ${kind}`, address)),
    gatewayPing?.lossPercent === 100 &&
      h(
        'p',
        { class: 'probe-foot is-text' },
        'Some routers ignore pings. macOS can also hide the router from Histone: see Local Network in Privacy & Security.',
      ),
    proxies.length > 0 &&
      h('p', { class: 'probe-foot is-text' }, 'Browsers use the proxy. These tests connect without it.'),
  );
}

function describePing(ping) {
  if (!ping) return ['No Answer'];
  const loss = `${Math.round(ping.lossPercent)}% loss`;
  return ping.averageMs == null ? [loss] : [`${ping.averageMs.toFixed(1)} ms`, loss];
}

/** Any second value is quieter. */
const fact = (name, value, extra) =>
  h(
    'div',
    { class: 'probe-fact' },
    h('span', {}, name),
    h('code', { title: value }, value),
    extra && h('code', { class: 'is-quiet' }, extra),
  );

const PORT_LABELS = { open: 'Open', blocked: 'Blocked', unknown: 'No Answer' };
const PORT_HINTS = {
  open: 'Packets leave your network. A firewall may still recognise and stop the VPN itself.',
  blocked: 'Packets to this port don’t leave your network.',
  unknown: 'No router on the way reported anything, so this can’t be told.',
};

function portsCard(ports) {
  const element = card(
    'Outbound Ports',
    h(
      'ul',
      { class: 'probe-ports' },
      ...ports.map(({ port, protocol, label, status, latencyMs }) =>
        h(
          'li',
          { title: latencyMs == null && protocol === 'UDP' && port > 1000 ? PORT_HINTS[status] : null },
          mark(status === 'open' ? 'good' : status === 'blocked' ? 'bad' : ''),
          h('code', {}, `${port}/${protocol}`),
          h('span', {}, label),
          h('code', { class: 'is-quiet' }, latencyMs == null ? PORT_LABELS[status] : `${Math.round(latencyMs)} ms`),
        ),
      ),
    ),
  );
  element.classList.add('is-wide');
  return element;
}

/* -------------------------------------------------------- A single target */

function renderCustom() {
  if (!refs) return;
  refs.test.classList.toggle('is-running', custom.isRunning);
  refs.test.ariaDisabled = String(custom.isRunning);
  renderClear();
  const { result, error } = custom;
  if (custom.isRunning) refs.custom.replaceChildren(h('div', { class: 'bead' }));
  else if (error) refs.custom.replaceChildren(h('p', { class: 'card probe-error' }, error));
  else if (result) refs.custom.replaceChildren(customCard(result));
  else refs.custom.replaceChildren();
}

function customCard({ host, port, url, dns, tls, web, reachable, latencyMs, detectedGuards: guards, guardSignals }) {
  const connection = {
    status: reachable ? 'clear' : 'error',
    vendor: null,
  };
  return h(
    'section',
    { class: 'card probe-card probe-result' },
    h(
      'h3',
      { class: 'frame-title', title: url },
      h('code', {}, `${host}:${port}`),
    ),
    h(
      'span',
      { class: 'frame-note', title: guardSignals.map(({ signal }) => signal).join('\n') },
      `Guard: ${guards.length ? guards.map(shortGuard).join(', ') : 'None Detected'}`,
    ),
    h(
      'div',
      { class: 'probe-results' },
      dns
        ? row('DNS', dns, DNS_LABELS, detail(dns.reason), detail(dns.localAnswers.join(', ') || 'No address'))
        : row('DNS', { status: 'none' }, { none: 'Not Needed' }, detail('This is already an address')),
      tls
        ? row('Certificate', tls, TLS_LABELS, detail(tls.issuerName ?? tls.reason, tls.issuer ?? ''), tls.issuerName && detail(tls.reason))
        : row('Certificate', { status: 'none' }, { none: 'None' }, detail('Not an HTTPS address')),
      row('Page', web, WEB_LABELS, detail(describePage(web)), web.location && detail(`To ${web.location}`)),
      row(
        'Connection',
        connection,
        { clear: 'Open', error: 'No Answer' },
        detail(reachable ? `${latencyMs.toFixed(1)} ms to port ${port}` : `Nothing answered on port ${port}`),
      ),
    ),
  );
}

/* --------------------------------------------------------------- Helpers */

/** Makes an element. Skips empty children, and adds all others as text. */
function h(tag, attributes, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value) element.setAttribute(name, value);
  }
  element.append(...children.filter((child) => child || child === 0));
  return element;
}

/** tone: "good", "bad" or nothing if it isn't known. The words next to it say the same. */
function mark(tone) {
  const element = h('span', { class: `mark ${tone ? `is-${tone}` : ''}` });
  element.innerHTML = ICONS[tone || 'unknown'];
  return element;
}

const shortGuard = (guard) => (guard === 'Custom / Unknown MITM' ? 'Custom CA' : guard);

const clock = (time) =>
  new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** For Home: what the last run found. */
function glance(show) {
  const tell = () => {
    if (isRunning) show({ text: 'Running' });
    else if (failure) show({ text: failure });
    else if (!report) show({ text: 'Not run yet' });
    else {
      const guards = report.detectedGuards;
      show({
        text: guards.length ? `Guard: ${guards.map(shortGuard).join(', ')}` : 'No guard detected',
        detail: `Last run ${clock(report.finishedAt)}`,
      });
    }
  };
  onGlance = tell;
  tell();
  return () => {
    onGlance = null;
  };
}

export const networkProbe = {
  id: 'network-probe',
  title: 'Network Probe',
  icon: ICONS.networkProbe,
  mount,
  unmount,
  render,
  glance,
};
