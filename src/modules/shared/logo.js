// The logo: DNA wrapped around a histone, in the shape of the app icon but in the
// colors of the accent, see tokens.css. Where it is large enough to read, its letters are a sequence
// that histones are known to hold on to, and they can run along the thread.

import { readColor } from './colors.js';
import { dotsPerPixel } from './zoom.js';

/** "Widom 601", as long as the DNA around one histone core. */
const SEQUENCE =
  'ATCGAGAATCCCGGTGCCGAGGCCGCTCAATTGGTCGTAGACAGCTCTAGCACCGCTTAAACGCACGTACGCGCTG' +
  'TCCCCCGCGTTTTAACCGCCAAGGGGATTACTCCCTAGTCTCCAGGCACGTGTCAGATATATACATCCGAT';

// The shape, as in src-tauri/icons/icon.svg. The middle of the core is at 0, 0, and up
// is positive. The thread goes around the core, then bends the other way and ends flat.
const CORE = 0.56;
const THREAD = 0.2; // Half as thick as it is
const WRAP = 0.9; // From the middle of the core to the middle of the thread
const BEND = 0.3;
const FOOT = 0.25;
const WRAPPED = Math.PI - 0.6; // How far around it goes on each side, from the top
const BEND_X = (WRAP + BEND) * Math.sin(WRAPPED);
const BEND_Y = (WRAP + BEND) * Math.cos(WRAPPED);
const TOP = WRAP + THREAD;
const BOTTOM = BEND_Y - BEND - THREAD;

const LIGHT = [-0.44, 0.635, 0.635];
const SHADES = 12;
/** How much taller than wide a character's cell is. */
const CELL = 1.6;
/** Letters in cells narrower than this would only be noise. In pixels. */
const READABLE = 3;

const FRAME_MS = 66;
const START = 20; // Letters a second
const FRICTION = 0.9;

const isStill = matchMedia('(prefers-reduced-motion: reduce)');

/**
 * `size` is its height in pixels, `columns` says how many characters fit into that.
 * The `colors` are "dna" on the app's own background, "logo" on that of the icon.
 */
export function createLogo({ size, columns, colors = 'dna' }) {
  const element = document.createElement('canvas');
  element.className = 'logo';
  element.ariaHidden = 'true';
  element.style.width = `${size}px`;
  element.width = element.height = Math.round(size * dotsPerPixel());
  const context = element.getContext('2d');

  const pixels = element.width;
  const scale = (pixels - 2) / (TOP - BOTTOM); // Leaves room for smooth edges
  const cell = { width: pixels / columns, height: (pixels / columns) * CELL };
  const isReadable = size / columns >= READABLE;

  let picture = null; // Without its letters
  let letters = [];
  let travelled = 0;
  let speed = 0;
  let timer = null;

  /** Where a point of the canvas is in the shape. */
  const locate = (x, y) => [
    (x - pixels / 2) / scale,
    (TOP + BOTTOM) / 2 - (y - pixels / 2) / scale,
  ];

  function paint() {
    const [thread, core] = ['thread', 'core'].map((part) => readShades(`--${colors}-${part}`));
    const image = context.createImageData(pixels, pixels);
    const lines = Math.ceil(pixels / cell.height);
    // The light is the same all over a cell, so each part needs it once per cell.
    const lit = new Map([thread, core].map((part) => [part, new Array(columns * lines)]));
    letters = [];

    const shadeOf = (part, at) =>
      (lit.get(part)[at] ??= (() => {
        const line = Math.floor(at / columns);
        const [x, y] = locate(((at % columns) + 0.5) * cell.width, (line + 0.5) * cell.height);
        const [outX, outY] = part === core ? [x / CORE, y / CORE] : lean(nearest(x, y));
        return part.shades[Math.round(brightness(outX, outY) * (SHADES - 1))];
      })());

    for (let row = 0; row < pixels; row += 1) {
      for (let column = 0; column < pixels; column += 1) {
        const [x, y] = locate(column + 0.5, row + 0.5);
        const toCore = Math.hypot(x, y) - CORE;
        const toThread = Math.abs(nearest(x, y).across) - THREAD;
        const cover = 0.5 - Math.min(toCore, toThread) * scale;
        if (cover <= 0) continue;
        const at = Math.floor(row / cell.height) * columns + Math.floor(column / cell.width);
        const color = shadeOf(toCore < toThread ? core : thread, at);
        image.data.set([...color, Math.min(1, cover) * 255], (row * pixels + column) * 4);
      }
    }
    picture = image;

    if (!isReadable) return;
    for (let at = 0; at < columns * lines; at += 1) {
      const [column, line] = [at % columns, Math.floor(at / columns)];
      const [left, top] = [(column + 0.5) * cell.width, (line + 0.5) * cell.height];
      const [x, y] = locate(left, top);
      const { across, along } = nearest(x, y);
      const isCore = Math.hypot(x, y) < CORE;
      // Letters that hang over an edge are cut off there.
      if (!isCore && Math.abs(across) > THREAD + cell.width / scale / 2) continue;
      const count = (length) => Math.round((length * scale) / cell.width);
      const place = isCore ? line * 37 + column : count(along) + count(across) * 31;
      letters.push({ left, top, place, ink: (isCore ? core : thread).ink });
    }
  }

  function draw() {
    // Not before it is on the page, where the theme is known.
    if (!picture) paint();
    context.globalCompositeOperation = 'source-over';
    context.putImageData(picture, 0, 0);
    if (!isReadable) return;
    context.globalCompositeOperation = 'source-atop';
    context.font = `600 ${cell.width * 1.45}px ui-monospace, Menlo, monospace`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    const run = Math.floor(travelled);
    for (const { left, top, place, ink } of letters) {
      const at = (((place - run) % SEQUENCE.length) + SEQUENCE.length) % SEQUENCE.length;
      context.fillStyle = ink;
      context.fillText(SEQUENCE[at], left, top);
    }
  }

  function tick() {
    if (document.hidden || !element.isConnected) {
      rest();
      return;
    }
    const seconds = FRAME_MS / 1000;
    speed *= Math.exp(-FRICTION * seconds);
    travelled += speed * seconds;
    if (speed < 1.5) rest();
    draw();
  }

  function rest() {
    clearInterval(timer);
    timer = null;
  }

  /** Lets the letters run along the thread until they come to rest by themselves. */
  function run() {
    if (!isReadable || isStill.matches || document.hidden) return;
    speed = START;
    timer ??= setInterval(tick, FRAME_MS);
  }

  /** After the theme has changed. */
  function repaint() {
    picture = null;
    if (element.isConnected) draw();
  }

  return { element, draw, repaint, run };
}

/**
 * Where a point is, seen from the middle of the thread at its closest: how far `across`,
 * with a sign for the side, how far `along` from the top, and which way across is.
 */
function nearest(x, y) {
  const side = x < 0 ? -1 : 1; // Both halves are the same
  const right = Math.abs(x);
  let best = null;
  const consider = (across, along, outX, outY) => {
    if (best && Math.abs(across) >= Math.abs(best.across)) return;
    best = { across, along: along * side, outX: outX * side, outY };
  };

  const reach = Math.hypot(right, y) || 1;
  const angle = Math.atan2(right, y); // Clockwise from the top
  if (angle <= WRAPPED) consider(reach - WRAP, angle * WRAP, right / reach, y / reach);

  const [bentX, bentY] = [right - BEND_X, y - BEND_Y];
  const bent = Math.hypot(bentX, bentY) || 1;
  // Counterclockwise from where the thread leaves the core.
  const turn = Math.atan2(bentY, bentX) - Math.atan2(-BEND_Y, -BEND_X);
  const turned = (turn + 4 * Math.PI) % (2 * Math.PI);
  if (turned <= WRAPPED) {
    consider(bent - BEND, WRAPPED * WRAP + turned * BEND, bentX / bent, bentY / bent);
  }

  const foot = Math.max(BEND_X, Math.min(BEND_X + FOOT, right));
  const [footX, footY] = [right - foot, y - (BEND_Y - BEND)];
  const away = (Math.hypot(footX, footY) || 1e-6) * (footY < 0 ? -1 : 1);
  consider(away, WRAPPED * (WRAP + BEND) + foot - BEND_X, footX / away, footY / away);
  return best;
}

/** Which way the round surface of the thread faces there. */
function lean({ across, outX, outY }) {
  return [(outX * across) / THREAD, (outY * across) / THREAD];
}

/** How bright a round surface is that leans by `x` and `y`. */
function brightness(x, y) {
  const steep = Math.hypot(x, y);
  const [flatX, flatY] = steep > 0.95 ? [(x / steep) * 0.95, (y / steep) * 0.95] : [x, y];
  const facing = Math.sqrt(1 - flatX * flatX - flatY * flatY);
  return 0.3 + 0.7 * Math.max(0, flatX * LIGHT[0] + flatY * LIGHT[1] + facing * LIGHT[2]);
}

/** The steps from shadow to light, and the color of the letters. */
function readShades(prefix) {
  const read = (name) => readColor(`${prefix}-${name}`).slice(0, 3);
  const [dark, light] = [read('dark'), read('light')];
  const shades = Array.from({ length: SHADES }, (_, step) =>
    dark.map((value, index) => value + ((light[index] - value) * step) / (SHADES - 1)),
  );
  return { shades, ink: `rgb(${read('ink').join(' ')} / 0.6)` };
}
