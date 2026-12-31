// What a dot on a tab says about the server or the build in it.

/** Commands that go on until they are stopped, and usually open a port. */
const SERVER =
  /\b(?:dev|develop|serve|server|start|watch|preview|runserver|http\.server|nodemon|vite|next|nuxt|astro|uvicorn|gunicorn|hypercorn|puma|caddy|nginx|live-server|browser-sync|webpack-dev-server|storybook|up)\b|\b(?:flask|cargo|go|deno|bun|air)\s+run\b|\brails\s+s\b|\bphp\s+-S\b|\bmanage\.py\b/i;
/** Commands that end by themselves, with a result. */
const BUILD =
  /\b(?:build|compile|bundle|test|tests|install|ci|deploy|release|lint|typecheck|make|cmake|ninja|tsc|webpack|rollup|esbuild|gradle|gradlew|mvn|xcodebuild|cargo|pytest|jest|vitest|docker)\b/i;
/** Looking at such a file, or for it, is neither. */
const READER = /^\s*(?:cat|less|more|head|tail|vi|vim|nvim|nano|emacs|code|open|ls|cd|echo|man|which|grep|rg|find|git|ssh|kill|pkill|rm|cp|mv|mkdir|touch)\b/;

/** "server", "build" or nothing. */
export function kindOf(command) {
  if (READER.test(command)) return '';
  if (SERVER.test(command)) return 'server';
  return BUILD.test(command) ? 'build' : '';
}

const PHASES = [
  ['failed', /\bfailed to (?:compile|build)\b|\bbuild failed\b|\bcompil(?:ation|ed with \d+) (?:failed|errors?)\b|\bfound [1-9]\d* errors?\b/gi],
  ['done', /\b(?:compiled|recompiled|rebuilt|built|bundled|ready|started|listening|serving|running)\b(?! with \d+ errors?)|\bfound 0 errors\b|\bhmr update\b/gi],
  ['busy', /\b(?:re)?(?:compiling|building|bundling|starting|restarting)\b/gi],
];

/** They would stick to the words. */
const COLORS = /\x1b\[[\d;:]*m/g;

/** What a server last said it was doing: "busy", "done", "failed", or nothing new. */
export function phaseIn(printed) {
  const text = printed.replace(COLORS, '');
  let latest = '';
  let place = -1;
  for (const [phase, words] of PHASES) {
    for (const { index } of text.matchAll(words)) {
      if (index > place) [latest, place] = [phase, index];
    }
  }
  return latest;
}

/** Ended by the user or by macOS shutting down: ⌃C, a hangup, SIGQUIT or SIGTERM. */
const STOPPED = [129, 130, 131, 143];
/** Something else that took this long and then failed is worth a mark as well. */
const LONG_MS = 10_000;

/** Whether it was the user who ended it, here or with ⌃C. */
export const isStopped = ({ code, wasStopped }) => Boolean(wasStopped || STOPPED.includes(code));

/**
 * Whether a command that ended has to be looked at. `wasStopped` if Histone itself
 * ended it, `hadPorts` if it was a server at some time.
 */
export function hasCrashed({ text, code, duration, wasStopped, hadPorts, wasFullScreen }) {
  if (!code || wasFullScreen || isStopped({ code, wasStopped })) return false;
  return hadPorts || Boolean(kindOf(text)) || (duration >= LONG_MS && !READER.test(text));
}

/** Shorter commands are over before a dot could be seen. */
export const BUSY_AFTER_MS = 700;

/**
 * "live", "busy", "failed" or nothing.
 *
 *   ports    that its programs listen on
 *   command  the one that runs: { text, age, phase, isFullScreen }, or null
 *   last     the one before: { hasCrashed }, or null
 */
export function stateOf({ ports, command, last }) {
  if (command?.isFullScreen) return ports.length ? 'live' : '';
  if (ports.length) return ['busy', 'failed'].includes(command?.phase) ? command.phase : 'live';
  if (!command) return last?.hasCrashed ? 'failed' : '';
  if (command.phase === 'failed') return 'failed';
  return kindOf(command.text) && command.age >= BUSY_AFTER_MS ? 'busy' : '';
}

/** In words, for the tooltip. */
export function describeState(state, { ports, command, last }) {
  if (state === 'live') return `listening on ${ports.map((port) => `:${port}`).join(', ')}`;
  if (state === 'busy') return ports.length ? 'building again' : `${kindOf(command.text) === 'server' ? 'starting' : 'running'}, no port open`;
  if (state !== 'failed') return '';
  return command ? 'its last build failed' : `stopped with an error (exit ${last.code})`;
}

/** The one that needs the most attention, for several at once. */
export function worstOf(states) {
  return ['failed', 'busy', 'live'].find((state) => states.includes(state)) ?? '';
}

/** "0.4s", "12.3s", "3m 05s" or "1h 12m". */
export function formatDuration(ms) {
  const seconds = ms / 1000;
  if (seconds < 59.95) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  const pad = (number) => String(number).padStart(2, '0');
  if (whole < 3600) return `${Math.floor(whole / 60)}m ${pad(whole % 60)}s`;
  return `${Math.floor(whole / 3600)}h ${pad(Math.floor((whole % 3600) / 60))}m`;
}
