// The spool: a histone with DNA wound around it, drawn with characters. It is the
// app's logo, only that this one can move.
//
// When something happens in the app, the thread runs through and turns the core,
// and then it comes to rest by itself. While it rests, nothing runs. The thread is
// made of real letters: a sequence that histones are known to hold on to, or
// whatever `feed` puts on it.

/** The "Widom 601" sequence, as long as the DNA around one histone core. */
import { readColor } from './colors.js';

const RESTING =
  'ATCGAGAATCCCGGTGCCGAGGCCGCTCAATTGGTCGTAGACAGCTCTAGCACCGCTTAAACGCACGTACGCGCTG' +
  'TCCCCCGCGTTTTAACCGCCAAGGGGATTACTCCCTAGTCTCCAGGCACGTGTCAGATATATACATCCGAT';

const FRAME_MS = 66;
const TURN = Math.PI * 2;
const TOP_SPEED = 3; // Radians a second
const FRICTION = 0.9;
const SHADES = 9;

// Shape, in units of the core's radius, as in the app icon.
const PATH = 1.2;
const THREAD = 0.235;
const DROP = 1; // From one time around to the next
const LEAVING = 1.5; // The stretch over which the thread straightens
const SAGGING = 2; // The stretch over which it starts to slope
const CORE_HALF = 1.1;
const TILT = 0.5;
/** How much taller than wide a character's cell is. */
const CELL = 1.62;

const LIGHT = [-0.62, 0.42, 0.66];
const [CORE, TOP, STRAND] = [1, 2, 3];

/** Letters in cells narrower than this would only be noise. In pixels. */
const READABLE = 3;

const TAPE = 1024; // Letters, in a loop

const isStill = matchMedia('(prefers-reduced-motion: reduce)');

const ease = (part) => {
  const within = Math.max(0, Math.min(1, part));
  return within * within * (3 - 2 * within);
};

/**
 * The way of the thread, up to `reach` from the middle, followed from the back of the core to the right edge. The
 * left half is the same, turned upside down. It bends less and less where it leaves
 * the core, so there is no corner anywhere.
 */
function findRoute({ reach, slope }) {
  const step = 0.03;
  const leaves = PATH * Math.PI - LEAVING / 2;
  const level = DROP / (TURN * PATH);
  const half = [];
  let [x, y, z, heading] = [0, 0, -PATH, Math.PI];
  for (let along = 0; x < reach + 0.3 || along < leaves; along += step) {
    half.push({ x, y, z, sideX: Math.sin(heading), sideZ: Math.cos(heading) });
    heading += ((1 - ease((along - leaves) / LEAVING)) / PATH) * step;
    x += Math.cos(heading) * step;
    z -= Math.sin(heading) * step;
    const sag = ease((along - leaves - LEAVING * 0.35) / SAGGING);
    y -= (level + (slope - level) * sag) * step;
  }
  const other = half
    .slice(1)
    .reverse()
    .map((point) => ({ ...point, x: -point.x, y: -point.y, sideX: -point.sideX }));
  const points = [...other, ...half];
  return { points, length: points.length * step };
}

/**
 * Any module can wind text onto the spool in the sidebar when something happens.
 * `push` is how hard that turns it.
 */
export function wind(text, push = 1) {
  document.dispatchEvent(new CustomEvent('spool:wind', { detail: { text, push } }));
}

export function onWind(handle) {
  document.addEventListener('spool:wind', ({ detail }) => handle(detail));
}

/** Two bits for each letter, so four letters are one character of text. */
export function toBases(text) {
  let bases = '';
  for (const byte of new TextEncoder().encode(text)) {
    for (let shift = 6; shift >= 0; shift -= 2) bases += 'ACGT'[(byte >> shift) & 3];
  }
  return bases;
}

/**
 * `width` and `height` are in pixels, `columns` says how many characters fit into
 * the width. The thread runs from one side to the other; `reach` is how far that is
 * from the middle, in units of the core's radius, and `slope` how steep it gets. As
 * it is, the picture is the one in the app icon. The colors come from tokens.css.
 */
export function createSpool({ width, height = width * 0.8, columns, reach = 2.24, slope = 0.42 }) {
  const cell = width / columns;
  const lines = Math.round(height / (cell * CELL));
  const element = document.createElement('canvas');
  element.className = 'spool';
  element.ariaHidden = 'true';
  element.width = width * devicePixelRatio;
  element.height = lines * cell * CELL * devicePixelRatio;
  element.style.width = `${width}px`;
  const context = element.getContext('2d');

  const depth = new Float32Array(columns * lines);
  const owners = new Uint8Array(columns * lines);
  const lights = new Float32Array(columns * lines);
  const places = new Uint16Array(columns * lines); // Along the thread
  const scale = columns / 2 / reach;
  const route = findRoute({ reach, slope });
  const letters = Math.round(route.length * scale); // On all of the thread
  // The first letter to come in is the last one on the tape.
  route.points.forEach((point, index) => {
    point.place = Math.floor((1 - index / route.points.length) * letters);
  });
  const [sin, cos] = [Math.sin(TILT), Math.cos(TILT)];

  let colors = null;
  const tape = Array.from({ length: TAPE }, (_, at) => RESTING[at % RESTING.length]);
  let fedUntil = 0; // Where on the tape the next letters go
  let angle = 0;
  let speed = 0;
  let timer = null;

  /** Puts a point of a surface on the screen, if nothing is in front of it. */
  function plot(x, y, z, nx, ny, nz, owner, place) {
    const up = y * cos - z * sin;
    const near = y * sin + z * cos;
    const column = Math.floor(columns / 2 + x * scale);
    const line = Math.floor(lines / 2 - (up * scale) / CELL);
    if (column < 0 || column >= columns || line < 0 || line >= lines) return;
    const at = line * columns + column;
    if (near <= depth[at]) return;
    depth[at] = near;
    owners[at] = owner;
    places[at] = place;
    lights[at] =
      nx * LIGHT[0] + (ny * cos - nz * sin) * LIGHT[1] + (ny * sin + nz * cos) * LIGHT[2];
  }

  function trace() {
    depth.fill(-Infinity);
    owners.fill(0);

    const around = Math.ceil(scale * 7.2);
    const turned = Math.round((angle / TURN) * around);
    for (let step = 0; step < around; step += 1) {
      const turn = (step / around) * TURN;
      const [nx, nz] = [Math.cos(turn), Math.sin(turn)];
      const place = step + turned;
      for (let up = 0; up <= lines; up += 1) {
        plot(nx, ((up / lines) * 2 - 1) * CORE_HALF, nz, nx, 0, nz, CORE, place + up * 7);
      }
      for (let out = 0; out < scale * 1.1; out += 1) {
        const radius = out / (scale * 1.1);
        plot(nx * radius, CORE_HALF, nz * radius, 0, 1, 0, TOP, place + out * 5);
      }
    }

    const run = threadAt();
    const sides = Math.ceil(TURN * THREAD * scale * 1.6); // Leaves no holes
    for (const { x, y, z, sideX, sideZ, place } of route.points) {
      for (let side = 0; side < sides; side += 1) {
        const tilt = (side / sides) * TURN;
        const [out, up] = [Math.cos(tilt), Math.sin(tilt)];
        const [nx, nz] = [sideX * out, sideZ * out];
        if (up * sin + nz * cos < 0) continue; // Faces away
        const letter = run + place + Math.round((side / sides) * 8) * 31;
        plot(x + nx * THREAD, y + up * THREAD, z + nz * THREAD, nx, up, nz, STRAND, letter);
      }
    }
  }

  /** How many letters have run through so far. */
  function threadAt() {
    return Math.floor(angle * PATH * scale);
  }

  function draw() {
    // Not before it is on the page, where the theme is known.
    colors ??= readColors();
    trace();
    context.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    context.clearRect(0, 0, width, lines * cell * CELL);
    context.font = `600 ${cell * 1.5}px ui-monospace, Menlo, monospace`;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    for (let at = 0; at < owners.length; at += 1) {
      const owner = owners[at];
      if (!owner) continue;
      const x = (at % columns) * cell;
      const y = Math.floor(at / columns) * cell * CELL;
      const shades = colors[owner];
      const shade = Math.round(Math.max(0, Math.min(1, lights[at])) * (SHADES - 1));
      context.fillStyle = shades[shade];
      // A little over the edge, so that no seams show.
      context.fillRect(x, y, cell + 0.4, cell * CELL + 0.4);
      if (cell < READABLE) continue;
      context.fillStyle = colors.ink[owner];
      const letter = tape[places[at] % TAPE];
      context.fillText(letter, x + cell / 2, y + (cell * CELL) / 2);
    }
  }

  function tick() {
    if (document.hidden || !element.isConnected) {
      rest();
      return;
    }
    const seconds = FRAME_MS / 1000;
    speed *= Math.exp(-FRICTION * seconds);
    angle += speed * seconds;
    if (speed < 0.12) rest();
    draw();
  }

  function rest() {
    clearInterval(timer);
    timer = null;
    speed = 0;
  }

  /** Gives it a push. Pushes add up. */
  function spin(push = 1) {
    if (isStill.matches || document.hidden) return;
    speed = Math.min(TOP_SPEED, speed + push);
    timer ??= setInterval(tick, FRAME_MS);
  }

  /** Text for the thread, written as DNA. It comes in from the left. */
  function feed(text) {
    const entry = threadAt() + letters;
    fedUntil = Math.max(fedUntil, entry);
    for (const base of toBases(text.slice(-32))) {
      if (fedUntil - entry > TAPE - 2 * letters) return;
      tape[fedUntil % TAPE] = base;
      fedUntil += 1;
    }
  }

  /** After the theme has changed. */
  function repaint() {
    colors = null;
    if (element.isConnected) draw();
  }

  return { element, draw, repaint, spin, feed };
}

/** The steps from shadow to light for each part. */
function readColors() {
  const read = (name) => readColor(`--spool-${name}`).slice(0, 3);
  const blend = (dark, light) =>
    Array.from({ length: SHADES }, (_, step) => {
      const part = step / (SHADES - 1);
      const mixed = dark.map((value, index) => Math.round(value + (light[index] - value) * part));
      return `rgb(${mixed.join(' ')})`;
    });
  return {
    [CORE]: blend(read('core-dark'), read('core-light')),
    [TOP]: blend(read('top'), read('top')),
    [STRAND]: blend(read('thread-dark'), read('thread-light')),
    ink: {
      [CORE]: `rgb(${read('core-ink').join(' ')})`,
      [TOP]: `rgb(${read('core-ink').join(' ')})`,
      [STRAND]: `rgb(${read('thread-ink').join(' ')})`,
    },
  };
}
