// Now Playing: what the apps on this Mac are playing, with controls.
//
// The app that started first gets the main player, the others a row each. The
// backend decides the order; this file only draws it.

import { createLyrics } from './now-playing/lyrics.js';
import { clock, parseTime } from './now-playing/time.js';
import { drawPicture } from './shared/ascii.js';
import { ICONS } from './shared/icons.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const TICK_MS = 250;
/** How finely the bars are drawn: no step is wider than one of the screen's pixels. */
const BAR_STEPS = { main: 4000, mini: 280 };
const ERROR_MS = 4000;
const KEY_STEP_SECONDS = 5;
const STEP_SECONDS = 15;
const OUT_OF_REACH = 'macOS only passes controls on to the app that played last';

/** How wide a character of the typed artwork is, in pixels. */
const ART_CELL = 5;

const TEMPLATE = `
  <div class="now-playing" data-view="player" hidden>
    <article class="card player" data-ref="player">
      <button class="player-art" data-ref="artBox" type="button" aria-label="Album art as ASCII" title="Switch between picture and ASCII" aria-pressed="false">
        <img data-ref="art" alt="" draggable="false" hidden />
        <canvas data-ref="typed" hidden></canvas>
        <span data-ref="noArt">${ICONS.nowPlaying}</span>
      </button>
      <div class="player-text">
        <button class="badge player-source" data-ref="source" type="button"></button>
        <h3 class="player-title" data-ref="title"></h3>
        <p class="player-artist" data-ref="artist"></p>
        <p class="player-album" data-ref="album"></p>
      </div>
      <div class="player-transport">
        <input class="slider" data-ref="slider" type="range" min="0" step="any" aria-label="Position" />
        <div class="player-times">
          <span data-ref="elapsed"></span>
          <span data-ref="duration"></span>
        </div>
        <div class="player-controls">
          <button class="control" type="button" data-action="previous" aria-label="Previous">${ICONS.previous}</button>
          <button class="control" type="button" data-step="-${STEP_SECONDS}" aria-label="Back ${STEP_SECONDS} seconds">-${STEP_SECONDS}</button>
          <button class="control control-main" type="button" data-action="toggle-play-pause" data-ref="toggle"></button>
          <button class="control" type="button" data-step="${STEP_SECONDS}" aria-label="Forward ${STEP_SECONDS} seconds">+${STEP_SECONDS}</button>
          <button class="control" type="button" data-action="next" aria-label="Next">${ICONS.next}</button>
        </div>
      </div>
      <div class="player-extras">
        <span class="select player-speaker" data-ref="speaker" title="Where this Mac's sound goes" hidden>
          ${ICONS.speaker}<select data-ref="speakers" aria-label="Speaker"></select>${ICONS.down}
        </span>
        <form class="player-jump" data-ref="jump">
          <input class="field" data-ref="jumpTime" type="text" placeholder="1:30" aria-label="Time to jump to" autocomplete="off" spellcheck="false" hidden />
          <button class="text-button" data-ref="jumpOpen" type="button">${ICONS.jump}Jump to</button>
        </form>
        <button class="text-button" data-ref="lyricsToggle" type="button" aria-controls="lyrics" title="Looks the song up on lrclib.net">${ICONS.lyrics}Lyrics</button>
      </div>
      <p class="player-error" data-ref="error" role="status"></p>
    </article>
    <section class="others" data-ref="others" aria-labelledby="others-label" hidden>
      <h3 class="frame-title" id="others-label" data-ref="othersLabel"></h3>
      <ul class="card" data-ref="rows"></ul>
    </section>
  </div>

  <div class="notice" data-view="idle" hidden>
    ${ICONS.nowPlaying}
    <h3>Nothing playing</h3>
    <p>Play something in any app and it shows up here.</p>
  </div>

  <div class="notice" data-view="install" hidden>
    ${ICONS.ports}
    <h3>One helper is missing</h3>
    <p>Install media-control with Homebrew. Histone picks it up by itself.</p>
    <code class="command">brew install media-control</code>
  </div>

  <div class="notice" data-view="stopped" hidden>
    ${ICONS.ports}
    <h3>Can't read what's playing</h3>
    <p>Trying again on its own.</p>
    <code data-ref="reason"></code>
  </div>
`;

// Everything below is null or empty while the module is not on stage.
let view = null; // { container, refs, listeners, showCover, sizes, lyrics, title }
let track = null; // The main player's NowPlayingState from the backend
let others = []; // The other apps' states
let status = null; // BridgeStatus from the backend
let ticker = null;
let errorTimer = null;

const rows = new Map(); // By app
// Playback position by app: `seconds` as of `at` on this machine's monotonic
// clock, worked out from the update that arrived at `from`.
const anchors = new Map();
let scrubbing = false;
let pendingSeek = null;
let seeking = false;

/* ------------------------------------------------------------- Lifecycle */

let glances = 0; // Lines about it on Home
let watched = null;

/**
 * Tells the backend how much can be seen. Every time it asks about an app in the
 * background, that starts a small program, so it leaves out what nobody looks at.
 */
function tellWatch() {
  const watch = document.hidden ? 'none' : view ? 'all' : glances ? 'main' : 'none';
  if (watch === watched) return;
  watched = watch;
  invoke('now_playing_watch', { watch }).catch(console.error);
}
document.addEventListener('visibilitychange', tellWatch);

function mount(container) {
  container.innerHTML = TEMPLATE;
  const refs = {};
  for (const element of container.querySelectorAll('[data-ref]')) {
    refs[element.dataset.ref] = element;
  }
  const mounted = {
    container,
    refs,
    listeners: [],
    showCover: createCover(refs.art, refs.noArt, (isShown) => {
      refs.artBox.disabled = !isShown;
      drawArtwork();
    }),
    sizes: new ResizeObserver(drawArtwork),
    lyrics: createLyrics({ onJump: (seconds) => canSeek() && seekTo(seconds) }),
  };
  view = mounted;
  refs.player.after(mounted.lyrics.element);
  mounted.sizes.observe(refs.artBox);
  refs.art.addEventListener('load', drawArtwork);
  refs.artBox.addEventListener('click', () => {
    const change = new CustomEvent('settings:change', { detail: { asciiArtwork: !isTyped() } });
    document.dispatchEvent(change);
    drawArtwork();
  });

  for (const button of container.querySelectorAll('[data-action]')) {
    button.addEventListener('click', () => send(button.dataset.action, track));
  }
  for (const button of container.querySelectorAll('[data-step]')) {
    button.addEventListener('click', () => seekBy(Number(button.dataset.step)));
  }
  refs.source.addEventListener('click', () => {
    invoke('media_open_app', { bundleIdentifier: track.bundleIdentifier }).catch(showError);
  });
  refs.speakers.addEventListener('change', chooseSpeaker);
  refs.jumpOpen.addEventListener('click', () => showJump(true));
  refs.jumpTime.addEventListener('blur', () => showJump(false));
  refs.jumpTime.addEventListener('keydown', ({ key }) => key === 'Escape' && showJump(false));
  refs.jump.addEventListener('submit', onJump);
  refs.lyricsToggle.addEventListener('click', () => {
    mounted.lyrics.toggle();
    render();
    if (mounted.lyrics.isOpen()) mounted.lyrics.element.scrollIntoView({ block: 'nearest' });
  });
  refs.slider.addEventListener('input', onScrub);
  refs.slider.addEventListener('change', onScrubEnd);
  refs.slider.addEventListener('keydown', onSliderKey);
  document.addEventListener('visibilitychange', onVisibility);

  tellWatch();
  connect(mounted);
}

/** Listens first and asks second, so no change can fall in between. */
async function connect(mounted) {
  const subscribe = async (event, handler) => {
    const stop = await listen(event, ({ payload }) => view === mounted && handler(payload));
    if (view === mounted) mounted.listeners.push(stop);
    else stop();
  };
  let newer = false;
  await Promise.all([
    subscribe('now-playing:update', (next) => {
      newer = true;
      setSnapshot(next);
    }),
    subscribe('now-playing:status', setStatus),
    subscribe('audio-output:changed', listSpeakers),
  ]);
  listSpeakers();

  const [current, bridge] = await Promise.all([
    invoke('get_now_playing'),
    invoke('get_media_bridge_status'),
  ]);
  if (view !== mounted) return;
  status = bridge;
  if (!newer) setSnapshot(current);
  else render();
}

function unmount() {
  for (const stop of view?.listeners ?? []) stop();
  view?.sizes.disconnect();
  document.removeEventListener('visibilitychange', onVisibility);
  clearInterval(ticker);
  clearTimeout(errorTimer);
  view = track = status = ticker = errorTimer = pendingSeek = null;
  others = [];
  rows.clear();
  anchors.clear();
  scrubbing = false;
  tellWatch();
}

/** Nobody can see the bars move while the window is covered or hidden. */
function onVisibility() {
  render();
}

/* ----------------------------------------------------------------- State */

function setSnapshot({ primary, secondary }) {
  const sameApp = track?.bundleIdentifier === primary?.bundleIdentifier;
  const sameTrack = sameApp && track?.title === primary?.title && track?.artist === primary?.artist;
  const promoted = !sameApp && track && primary;
  track = primary;
  others = secondary;
  if (!sameTrack) {
    scrubbing = false;
    pendingSeek = null;
  }

  const states = track ? [track, ...others] : [];
  const apps = new Set(states.map((state) => state.bundleIdentifier));
  for (const app of anchors.keys()) if (!apps.has(app)) anchors.delete(app);
  for (const state of states) {
    // An update about one app must not move the others, least of all while a
    // seek is on its way and they still carry the old position.
    const isNews = anchors.get(state.bundleIdentifier)?.from !== state.lastUpdatedAt;
    if (isNews && !(seeking && sameTrack && state === track)) anchorTo(state);
  }
  render();
  if (promoted) fadeIn(view?.refs.player);
}

function setStatus(next) {
  status = next;
  render();
}

/**
 * `elapsedTime` was measured at `timestamp`, which can be minutes ago if
 * nothing has changed since. Timestamps are cut off to whole seconds, so half
 * a second is the best guess for the missing part.
 */
function anchorTo({ bundleIdentifier, lastUpdatedAt, playing, elapsedTime, playbackRate, timestamp }) {
  let seconds = elapsedTime ?? 0;
  const measured = Date.parse(timestamp ?? '');
  if (playing && !Number.isNaN(measured)) {
    const age = Math.max(0, (Date.now() - measured) / 1000 - 0.5);
    seconds += age * (playbackRate ?? 1);
  }
  anchors.set(bundleIdentifier, { seconds, at: performance.now(), from: lastUpdatedAt });
}

function positionOf({ bundleIdentifier, playing, playbackRate, duration }) {
  const anchor = anchors.get(bundleIdentifier);
  const passed = playing ? ((performance.now() - anchor.at) / 1000) * (playbackRate ?? 1) : 0;
  return Math.min(Math.max(0, anchor.seconds + passed), duration || Infinity);
}

/* ------------------------------------------------------------- Rendering */

function render() {
  if (!view || !status) return;

  const showing = !status.available
    ? status.installed
      ? 'stopped'
      : 'install'
    : track
      ? 'player'
      : 'idle';
  for (const element of view.container.querySelectorAll('[data-view]')) {
    element.hidden = element.dataset.view !== showing;
  }

  clearInterval(ticker);
  ticker = null;

  const { refs, showCover } = view;
  if (showing === 'stopped') refs.reason.textContent = status.reason ?? '';
  if (!track) {
    // Pictures stay in memory for as long as an element has them.
    showCover(null);
    renderRows();
  }
  if (showing !== 'player') return;

  const source = sourceName(track.bundleIdentifier);
  setText(refs.source, source);
  refs.source.title = `Open ${source}`;
  setText(refs.title, track.title);
  setText(refs.artist, track.artist);
  setText(refs.album, track.album);
  refs.title.title = track.title;
  showCover(track);

  renderToggle(refs.toggle, track);
  for (const button of view.container.querySelectorAll('.player [data-action]')) {
    button.disabled = !track.canControl;
    button.title = track.canControl ? '' : OUT_OF_REACH;
  }

  // Live streams have no length, so there is nothing to seek in.
  refs.slider.disabled = refs.jumpOpen.disabled = !canSeek();
  for (const button of view.container.querySelectorAll('[data-step]')) {
    button.disabled = !canSeek();
    button.title = refs.slider.disabled ? '' : button.ariaLabel;
  }
  refs.slider.max = track.duration || 1;
  refs.duration.textContent = track.duration ? clock(track.duration) : '--:--';

  if (!errorTimer) showNote();

  refs.lyricsToggle.ariaExpanded = String(view.lyrics.isOpen());
  view.lyrics.show(track);

  renderRows();
  renderPositions();
  if (!document.hidden && [track, ...others].some(({ playing }) => playing)) {
    ticker = setInterval(renderPositions, TICK_MS);
  }
}

function renderToggle(button, { playing }) {
  const label = playing ? 'Pause' : 'Play';
  if (button.ariaLabel === label) return;
  button.ariaLabel = label;
  button.innerHTML = playing ? ICONS.pause : ICONS.play;
}

function renderPositions() {
  renderPosition();
  for (const row of rows.values()) row.renderPosition();
}

function renderPosition() {
  if (scrubbing) return;
  const seconds = positionOf(track);
  const { slider } = view.refs;
  const value = track.duration ? seconds : 0;
  if (Math.abs(slider.valueAsNumber - value) > slider.max / BAR_STEPS.main) slider.value = value;
  drawPosition(seconds);
  view.lyrics.follow(seconds);
}

/** Fills a bar up to `part`. It is left alone if nobody could see the difference. */
function fill(bar, part, steps) {
  const filled = `${(Math.round(part * steps) / steps) * 100}%`;
  if (bar.style.getPropertyValue('--filled') !== filled) bar.style.setProperty('--filled', filled);
}

function drawPosition(seconds) {
  const { slider, elapsed } = view.refs;
  const { duration } = track;
  const time = clock(seconds);
  const spoken = duration ? `${time} of ${clock(duration)}` : time;
  if (slider.ariaValueText !== spoken) slider.ariaValueText = spoken;
  if (elapsed.textContent !== time) elapsed.textContent = time;
  fill(slider, duration ? seconds / duration : 0, BAR_STEPS.main);
}

/** Whether the artwork should be characters. A setting, which a click on it changes. */
const isTyped = () => document.documentElement.hasAttribute('data-ascii-artwork');

/** Lays the artwork in characters over the real one, if that is wanted. */
function drawArtwork() {
  if (!view) return;
  const { typed, art, artBox } = view.refs;
  artBox.ariaPressed = String(isTyped());
  typed.hidden = !isTyped() || art.hidden;
  if (typed.hidden) typed.width = 0; // Lets go of the last one
  else if (art.complete) {
    drawPicture(typed, art, { columns: Math.round(artBox.clientWidth / ART_CELL) });
  }
}

/**
 * Returns a function that shows an app's artwork in `image`, or `placeholder` if
 * there is none. Updates only name the picture; it is fetched when it is a new one,
 * and nothing but the image keeps it. `changed` hears whether there is one.
 */
function createCover(image, placeholder, changed = () => {}) {
  let shown = null; // The name of the picture on show or on its way
  const set = (url) => {
    image.hidden = !url;
    placeholder.hidden = Boolean(url);
    changed(Boolean(url));
    if (url) image.src = url;
    else image.removeAttribute('src');
  };
  image.addEventListener('error', () => set(null));

  return async (state) => {
    const wanted = state?.artworkId ?? null;
    if (wanted === shown) return;
    shown = wanted;
    if (!wanted) {
      set(null);
      return;
    }
    const { bundleIdentifier } = state;
    const artwork = await invoke('get_artwork', { bundleIdentifier }).catch(() => null);
    // There may be a newer picture by now, or none.
    if (shown !== wanted) return;
    set(artwork && artworkUrl(artwork));
    // It can already be the next track's. Without any, the next update retries.
    shown = artwork?.id ?? null;
  };
}

/* Rows for the other apps. They are kept, so that an update doesn't disturb the
   pointer, the focus or a picture that is already there. */

function renderRows() {
  const { refs } = view;
  const isFirst = !rows.size;
  refs.others.hidden = !others.length;
  refs.othersLabel.textContent = others.some(({ playing }) => playing) ? 'Also Playing' : 'Other Apps';

  const apps = new Set(others.map(({ bundleIdentifier }) => bundleIdentifier));
  for (const [app, row] of rows) {
    if (apps.has(app)) continue;
    row.element.remove();
    rows.delete(app);
  }
  others.forEach((state, index) => {
    const app = state.bundleIdentifier;
    const isNew = !rows.has(app);
    if (isNew) rows.set(app, createRow());
    const { element, update } = rows.get(app);
    update(state);
    if (refs.rows.children[index] !== element) {
      refs.rows.insertBefore(element, refs.rows.children[index] ?? null);
    }
    if (isNew && !isFirst) fadeIn(element);
  });
}

function createRow() {
  const element = document.createElement('li');
  element.className = 'mini';
  element.innerHTML = `
    <div class="mini-art"><img alt="" draggable="false" hidden /><span>${ICONS.nowPlaying}</span></div>
    <div class="mini-text">
      <p class="mini-title"></p>
      <p class="mini-artist"><span class="badge"></span><span></span></p>
    </div>
    <div class="mini-progress meter"></div>
    <button class="control" type="button"></button>
    <button class="control mini-dismiss" type="button" title="Dismiss">${ICONS.close}</button>
  `;
  const art = element.querySelector('img');
  const title = element.querySelector('.mini-title');
  const [badge, artist] = element.querySelectorAll('.mini-artist span');
  const showCover = createCover(art, element.querySelector('.mini-art span'));
  const progress = element.querySelector('.mini-progress');
  const [toggle, dismiss] = element.querySelectorAll('button');
  let state = null;

  toggle.addEventListener('click', () => send('toggle-play-pause', state));
  dismiss.addEventListener('click', () => {
    invoke('media_dismiss', { bundleIdentifier: state.bundleIdentifier }).catch(showError);
  });

  function update(next) {
    state = next;
    showCover(state);
    title.textContent = title.title = state.title;
    setText(badge, sourceName(state.bundleIdentifier));
    setText(artist, state.artist);
    renderToggle(toggle, state);
    toggle.disabled = !state.canControl;
    toggle.title = state.canControl ? '' : OUT_OF_REACH;
    dismiss.ariaLabel = `Dismiss ${state.title}`;
    // Hidden rather than removed, so the rows stay lined up.
    dismiss.style.visibility = state.playing ? 'hidden' : '';
    progress.style.visibility = state.duration ? '' : 'hidden';
  }

  function renderPosition() {
    fill(progress, state.duration ? positionOf(state) / state.duration : 0, BAR_STEPS.mini);
  }

  return { element, update, renderPosition };
}

function fadeIn(element) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  element?.animate([{ opacity: 0.3 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
}

function setText(element, text) {
  element.textContent = text ?? '';
  element.hidden = !text;
}

function artworkUrl({ data, mimeType }) {
  const type = /^image\/[\w.+-]+$/.test(mimeType ?? '') ? mimeType : 'image/jpeg';
  return `data:${type};base64,${data}`;
}

/* -------------------------------------------------------------- Commands */

async function send(action, { bundleIdentifier }) {
  try {
    await invoke('media_command', { action, bundleIdentifier });
  } catch (error) {
    showError(error);
  }
}

function onScrub() {
  scrubbing = true;
  drawPosition(view.refs.slider.valueAsNumber);
}

function onScrubEnd() {
  scrubbing = false;
  seekTo(view.refs.slider.valueAsNumber);
}

function onSliderKey(event) {
  const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
  if (!step || !track.duration) return;
  event.preventDefault();
  seekBy(step * KEY_STEP_SECONDS);
}

const canSeek = () => Boolean(track?.duration && track.canControl);

function seekBy(seconds) {
  if (canSeek()) seekTo(Math.min(Math.max(0, positionOf(track) + seconds), track.duration));
}

/** The button makes room for a field, and the other way around. */
function showJump(isAsking) {
  const { jumpOpen, jumpTime } = view.refs;
  if (jumpTime.hidden !== isAsking) return;
  // Hiding the field takes the focus away, which calls this again.
  jumpTime.hidden = !isAsking;
  jumpOpen.hidden = isAsking;
  jumpTime.value = '';
  if (isAsking) jumpTime.focus();
}

function onJump(event) {
  event.preventDefault();
  const seconds = parseTime(view.refs.jumpTime.value);
  if (!canSeek()) showJump(false);
  else if (seconds === null || seconds > track.duration) {
    showError(`Enter a time up to ${clock(track.duration)}, such as 1:30`);
  } else {
    showJump(false);
    seekTo(seconds);
  }
}

/** Moves the bar at once, then sends one seek at a time, newest wins. */
async function seekTo(seconds) {
  const { bundleIdentifier } = track;
  anchors.set(bundleIdentifier, { ...anchors.get(bundleIdentifier), seconds, at: performance.now() });
  renderPosition();
  pendingSeek = seconds;
  if (seeking) return;

  seeking = true;
  try {
    while (pendingSeek !== null) {
      const target = pendingSeek;
      pendingSeek = null;
      await invoke('media_seek', { position: target, bundleIdentifier });
    }
  } catch (error) {
    pendingSeek = null;
    showError(error);
    // Go back to where the player really is.
    if (track) anchorTo(track);
    if (view && track) render();
  } finally {
    seeking = false;
  }
}

/** The Mac's outputs. They can also be changed elsewhere, and headphones come and go. */
async function listSpeakers() {
  const mounted = view;
  const outputs = await invoke('audio_outputs').catch(() => []);
  if (view !== mounted || !mounted) return;
  const { speaker, speakers } = mounted.refs;
  speaker.hidden = !outputs.length;
  speakers.replaceChildren(
    ...outputs.map(({ id, name, isCurrent }) => new Option(name, id, isCurrent, isCurrent)),
  );
}

async function chooseSpeaker() {
  try {
    await invoke('audio_set_output', { id: Number(view.refs.speakers.value) });
  } catch (error) {
    showError(error);
    listSpeakers();
  }
}

function showError(error) {
  if (!view) return;
  view.refs.error.textContent = String(error);
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    errorTimer = null;
    showNote();
  }, ERROR_MS);
}

/** What stands in the error's place when there is none. */
function showNote() {
  view.refs.error.textContent = !track || track.canControl ? '' : `${OUT_OF_REACH}.`;
}

/* ---------------------------------------------------------------- Source */

const SOURCES = {
  'com.spotify.client': 'Spotify',
  'com.apple.Music': 'Music',
  'com.apple.podcasts': 'Podcasts',
  'com.apple.TV': 'TV',
  'com.apple.QuickTimePlayerX': 'QuickTime Player',
  'com.apple.Safari': 'Safari',
  'com.apple.WebKit.GPU': 'Safari',
  'com.google.Chrome': 'Chrome',
  'org.mozilla.firefox': 'Firefox',
  'company.thebrowser.Browser': 'Arc',
  'company.thebrowser.dia': 'Dia',
  'com.brave.Browser': 'Brave',
  'com.microsoft.edgemac': 'Edge',
  'com.operasoftware.Opera': 'Opera',
  'com.vivaldi.Vivaldi': 'Vivaldi',
  'org.videolan.vlc': 'VLC',
  'com.colliderli.iina': 'IINA',
  'com.tidal.desktop': 'TIDAL',
  'com.deezer.deezer-desktop': 'Deezer',
  'com.hnc.Discord': 'Discord',
};

// Last parts of bundle identifiers that say nothing about the app.
const GENERIC = /^(app|client|desktop|electron|helper|mac|macos|osx|player)$/i;

function sourceName(id) {
  if (!id || id === 'unknown') return null;
  // Web apps and helpers add to their browser's identifier.
  const known = Object.keys(SOURCES).find((key) => id === key || id.startsWith(`${key}.`));
  if (known) return SOURCES[known];

  const parts = id.split('.');
  const name = parts.findLast((part) => !GENERIC.test(part)) ?? id;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** For Home: the main player, with its button. */
function glance(show) {
  let isOver = false;
  let isNews = false; // Newer than any answer still on its way
  const stops = [];
  const tell = ({ primary: main }) => {
    if (isOver) return;
    if (!main) {
      show({ text: 'Nothing playing' });
      return;
    }
    const { title, artist, playing, canControl, bundleIdentifier } = main;
    show({
      text: title,
      detail: artist || sourceName(bundleIdentifier),
      action: canControl && {
        icon: playing ? ICONS.pause : ICONS.play,
        label: playing ? 'Pause' : 'Play',
        run: () => invoke('media_command', { action: 'toggle-play-pause', bundleIdentifier }),
      },
    });
  };
  const ask = async () => {
    const [{ available, installed }, playing] = await Promise.all([
      invoke('get_media_bridge_status'),
      invoke('get_now_playing'),
    ]);
    if (isOver) return;
    if (!available) show({ text: installed ? "Can't read what's playing" : 'One helper is missing' });
    else if (!isNews) tell(playing);
  };
  for (const [event, handle] of [
    [
      'now-playing:update',
      ({ payload }) => {
        isNews = true;
        tell(payload);
      },
    ],
    ['now-playing:status', ask],
  ]) {
    listen(event, handle).then((stop) => (isOver ? stop() : stops.push(stop)));
  }
  glances += 1;
  tellWatch();
  ask();
  return () => {
    isOver = true;
    glances -= 1;
    tellWatch();
    for (const stop of stops) stop();
  };
}

export const nowPlaying = {
  id: 'now-playing',
  title: 'Now Playing',
  icon: ICONS.nowPlaying,
  mount,
  unmount,
  render,
  glance,
};
