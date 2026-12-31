// The lyrics of the song in the main player. They follow the music if someone has
// timed the words, and a click on a line jumps there.
//
// A song is only looked up while the panel is open and can be seen.

import { clock } from './time.js';

const { invoke } = window.__TAURI__.core;

/** A new song's details can arrive in several steps. */
const SETTLE_MS = 400;
/** After scrolling by hand, the text stays where it is for this long. */
const HANDS_OFF_MS = 4000;
/** A line lights up slightly early, because it is read before it is sung. */
const LEAD_SECONDS = 0.2;
const REMEMBERED = 10;

const isStill = matchMedia('(prefers-reduced-motion: reduce)');
const known = new Map(); // The last few answers, by song. null if there are no lyrics.
let isOpen = false; // Until Histone quits, also while another module is on stage

/** `onJump` gets a position in seconds. */
export function createLyrics({ onJump }) {
  const element = document.createElement('section');
  element.className = 'card lyrics';
  element.id = 'lyrics';
  element.setAttribute('aria-label', 'Lyrics');
  element.innerHTML = `
    <h3 class="frame-title">Lyrics</h3>
    <span class="frame-note"></span>
    <div class="lyrics-view" tabindex="0"></div>
  `;
  const note = element.querySelector('.frame-note');
  const view = element.querySelector('.lyrics-view');

  let song = null; // The name of what is on show or on its way
  let lines = []; // { at, element }, only if they are timed
  let now = -1;
  let touched = -Infinity;
  let settling = null;

  for (const event of ['wheel', 'pointerdown', 'keydown']) {
    view.addEventListener(event, () => (touched = performance.now()), { passive: true });
  }
  view.addEventListener('click', ({ target }) => {
    const line = lines.find((line) => line.element === target.closest('button'));
    if (!line) return;
    touched = -Infinity;
    onJump(line.at);
  });

  /** `track` is what the main player shows, or null. */
  function show(track) {
    element.hidden = !isOpen;
    if (!isOpen || !track || document.hidden) return;
    const { title, artist, album, duration } = track;
    const wanted = JSON.stringify([title, artist, album, Math.round(duration ?? 0)]);
    if (wanted === song) return;
    song = wanted;
    clearTimeout(settling);
    if (known.has(song)) {
      draw(known.get(song));
      return;
    }
    clear();
    view.innerHTML = '<div class="bead"></div>';
    settling = setTimeout(() => find(wanted, { title, artist, album, duration }), SETTLE_MS);
  }

  async function find(wanted, details) {
    try {
      const lyrics = await invoke('lyrics_find', details);
      known.set(wanted, lyrics);
      if (known.size > REMEMBERED) known.delete(known.keys().next().value);
      if (song === wanted) draw(lyrics);
    } catch (error) {
      if (song !== wanted) return;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'text-button';
      retry.textContent = 'Try Again';
      retry.addEventListener('click', () => {
        view.innerHTML = '<div class="bead"></div>';
        find(wanted, details);
      });
      say(String(error), retry);
    }
  }

  function clear() {
    lines = [];
    now = -1;
    note.textContent = '';
    view.replaceChildren();
    view.scrollTop = 0;
  }

  function say(text, ...more) {
    clear();
    const message = document.createElement('p');
    message.className = 'lyrics-message';
    message.textContent = text;
    view.append(message, ...more);
  }

  function draw(lyrics) {
    if (!lyrics) return say('No lyrics found for this one.');
    if (!lyrics.lines.length) return say('This one is instrumental.');
    clear();
    note.textContent = lyrics.isSynced ? 'lrclib.net' : 'not timed, lrclib.net';
    // The words come from strangers, so they are only ever text.
    const elements = lyrics.lines.map(({ at, text }) => {
      const line = document.createElement(lyrics.isSynced ? 'button' : 'p');
      line.className = 'lyrics-line';
      line.textContent = text || (lyrics.isSynced ? '...' : '\u00a0');
      if (lyrics.isSynced) {
        line.type = 'button';
        line.title = `Jump to ${clock(at)}`;
        // The arrow keys scroll, and every line would be a stop for Tab.
        line.tabIndex = -1;
        lines.push({ at, element: line });
      }
      return line;
    });
    view.append(...elements);
  }

  function follow(seconds) {
    if (!isOpen || !lines.length) return;
    const next = lines.findLastIndex(({ at }) => at <= seconds + LEAD_SECONDS);
    const isResting = performance.now() - touched < HANDS_OFF_MS;
    if (next === now) return;
    lines[now]?.element.removeAttribute('aria-current');
    lines[next]?.element.setAttribute('aria-current', 'true');
    const isFirst = now < 0;
    now = next;
    if (isResting) return;
    const line = lines[Math.max(next, 0)].element;
    view.scrollTo({
      top: line.offsetTop - (view.clientHeight - line.offsetHeight) / 2,
      behavior: isFirst || isStill.matches ? 'auto' : 'smooth',
    });
  }

  function toggle() {
    isOpen = !isOpen;
    return isOpen;
  }

  return { element, show, follow, toggle, isOpen: () => isOpen };
}
