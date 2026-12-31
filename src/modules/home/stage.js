// A canvas full of characters, and what can be drawn there: tubes, balls, letters and
// lumps of protein.
//
// Everything is in units that each scene chooses, with x to the right, y up and z toward
// the viewer. Every character remembers how near its thing is, so whatever is in front
// covers the rest. The graphics chip puts the characters on the screen, all in one go.

import { readColor } from '../shared/colors.js';
import { dotsPerPixel } from '../shared/zoom.js';
import { createPrinter } from './printer.js';
import { TURN, clamp, dot, rotation, toLength } from './space.js';

const FONT = 'ui-monospace, Menlo, monospace';
const CELL = { width: 5, height: 9, font: 8.4 };
/**
 * In larger windows, characters grow instead of becoming more, so that a full screen is no
 * more work than this many pixels.
 */
const ENOUGH = 1000 * 700;
const LARGEST = 2.2;
const RATIO = CELL.width / CELL.height;
const RAMP = '.:-=+*#%@';
const GLYPHS = `${RAMP}ACGTUOHP124567=≡`;
const SHADES = 12;

/** How far away the viewer is. */
const DISTANCE = 15;
const LIGHT = toLength([-0.5, 0.62, 0.6]);

/** What something is made of, which decides its color. */
export const [STRAND, TWIN, COPY, BODY, BODY_2, FAINT, LABEL] = [0, 1, 2, 3, 4, 5, 6];

/** Half as wide as a base. */
const PLANK = 0.075;

/** Cosine and sine from one side of a tube to the other, by the number of steps. */
const halfTurns = [];
function halfTurn(steps) {
  return (halfTurns[steps] ??= Float64Array.from({ length: 2 * steps + 2 }, (_, index) => {
    const angle = ((index >> 1) / steps - 0.5) * Math.PI;
    return index % 2 ? Math.sin(angle) : Math.cos(angle);
  }));
}

/** The higher, the less the balls of a lump melt into each other. */
const MELT = 4.2;

export function createStage() {
  const element = document.createElement('canvas');
  element.className = 'home-picture';
  element.ariaHidden = 'true';
  const printer = createPrinter(element);

  let room = null; // What there is: { width, height, above, below }
  let size = null; // { columns, lines, grown, scale, free: [line, line], middle: [column, line] }
  let depth;
  let cells; // Glyph and tone of each character, + 1; 0 for none
  let shown; // The same, as they are on the canvas
  let order; // When each character changes to the next scene, from 0 to 1
  let atlas = null;
  let isPrinted = false; // Whether the canvas shows what is in `shown`
  let fade = 1;

  let turn; // From the scene's directions to the viewer's
  let [ax, ay, az] = [[], [], []]; // Where x, y and z point, as the viewer sees it

  /* ----------------------------------------------------------------- View */

  /**
   * Sets the angles it is seen from, and how much has to fit: at least `wide` by `high`
   * units, with the scene's 0 at `middle`, a part of the free width and height.
   */
  function aim({ wide, high, middle, ...angles }) {
    turn = rotation(angles);
    [ax, ay, az] = [turn([1, 0, 0]), turn([0, 1, 0]), turn([0, 0, 1])];

    const { width, height, above, below } = room;
    const free = height - above - below;
    const { columns, lines } = size;
    size.scale = clamp(Math.min(free / high, width / wide) / size.grown, 34, 170) / CELL.width;
    size.middle = [columns * middle[0], ((above + free * middle[1]) / height) * lines];
    size.free = [Math.ceil((above / height) * lines), Math.floor((1 - below / height) * lines)];
  }

  /** `above` and `below` are how much of the height something else needs. */
  function resize(width, height, { above = 0, below = 0 } = {}) {
    const ratio = dotsPerPixel();
    const grown = clamp(Math.sqrt((width * height) / ENOUGH), 1, LARGEST);
    const cell = [CELL.width, CELL.height].map((side) => Math.round(side * grown * ratio));
    const columns = Math.ceil((width * ratio) / cell[0]);
    const lines = Math.ceil((height * ratio) / cell[1]);
    room = { width, height, above, below };
    size = { columns, lines, grown };
    depth = new Float32Array(columns * lines);
    cells = new Uint16Array(columns * lines);
    shown = new Uint16Array(columns * lines);
    order = Float32Array.from(cells, (_, at) => 0.65 * ((at % columns) / columns) + 0.35 * Math.random());
    element.width = columns * cell[0];
    element.height = lines * cell[1];
    isPrinted = false;
    element.style.width = `${element.width / ratio}px`;
    element.style.height = `${element.height / ratio}px`;
    if (atlas?.cell.join() !== cell.join()) atlas = null;
  }

  /** After the colors have changed. */
  function repaint() {
    atlas = null;
    shown.fill(0);
    isPrinted = false;
  }

  /* ----------------------------------------------------------- Characters */

  function clear() {
    atlas ??= createAtlas(size.grown);
    depth.fill(-Infinity);
    cells.fill(0);
    fade = 1;
  }

  // Where a point of the scene is as the viewer sees it. `turn` does all three, but gives
  // back a list, and there are too many points for that.
  const seenX = (x, y, z) => x * ax[0] + y * ay[0] + z * az[0];
  const seenY = (x, y, z) => x * ax[1] + y * ay[1] + z * az[1];
  const seenZ = (x, y, z) => x * ax[2] + y * ay[2] + z * az[2];

  /**
   * Which character a point is in, as the viewer sees it, if nothing is in front of it
   * there. Otherwise -1.
   */
  function reach(x, y, near) {
    const zoom = (DISTANCE / (DISTANCE - near)) * size.scale;
    const column = Math.floor(size.middle[0] + x * zoom);
    if (column < 0 || column >= size.columns) return -1;
    const line = Math.floor(size.middle[1] - y * zoom * RATIO);
    if (line < 0 || line >= size.lines) return -1;
    const at = line * size.columns + column;
    if (near <= depth[at]) return -1;
    depth[at] = near;
    return at;
  }

  /** `glyph` is -1 for a surface, which gets the character that fits its shade. */
  function put(at, light, owner, glyph = -1) {
    // What is further away fades into the background.
    const fog = clamp(1 + depth[at] * 0.085, 0.12, 1.1) * fade;
    // On paper, shadows are what stands out. A lump would become a solid block.
    const isInk = atlas.isLight && owner !== BODY && owner !== BODY_2;
    const strength = clamp((isInk ? 1 - 0.62 * light : 0.12 + 0.88 * light) * fog);
    const shade = Math.round(strength * (SHADES - 1));
    const index = glyph < 0 ? Math.min(RAMP.length - 1, Math.floor(strength * RAMP.length)) : glyph;
    cells[at] = 1 + index + GLYPHS.length * (shade + SHADES * owner);
  }

  /** The same for a character that is known already. */
  function putNear(at, near, light, owner) {
    if (near <= depth[at]) return;
    depth[at] = near;
    put(at, light, owner);
  }

  /* --------------------------------------------------------------- Shapes */

  /** Whether nothing within `radius` of a point the viewer sees can be in the picture. */
  function isOutside(x, y, near, radius) {
    const zoom = (DISTANCE / (DISTANCE - near)) * size.scale;
    const margin = 2 * radius * zoom + 4;
    const column = size.middle[0] + x * zoom;
    if (column < -margin || column > size.columns + margin) return true;
    const line = size.middle[1] - y * zoom * RATIO;
    return line < -margin || line > size.lines + margin;
  }

  /**
   * The visible half of a tube at one point. It is drawn as `owner`, with its light times
   * `strength`, or its characters and their light go to `each`.
   */
  function ring(point, along, radius, owner, strength = 1, each = null) {
    const [px, py, pz] = point;
    const x = seenX(px, py, pz);
    const y = seenY(px, py, pz);
    const z = seenZ(px, py, pz);
    if (isOutside(x, y, z, radius)) return;
    const [lx, ly, lz] = along;
    const wx = seenX(lx, ly, lz);
    const wy = seenY(lx, ly, lz);
    const wz = seenZ(lx, ly, lz);
    // Straight out of the tube: toward the viewer (f), and to the side (s, whose z is 0).
    const wide = Math.sqrt(wx * wx + wy * wy) || 1;
    const fx = (-wz * wx) / wide;
    const fy = (-wz * wy) / wide;
    const sx = wy / wide;
    const sy = -wx / wide;
    const lightF = fx * LIGHT[0] + fy * LIGHT[1] + wide * LIGHT[2];
    const lightS = sx * LIGHT[0] + sy * LIGHT[1];
    const steps = Math.ceil(radius * size.scale * 3.4) + 2;
    const turns = halfTurn(steps);
    for (let step = 0; step <= steps; step += 1) {
      const c = turns[2 * step];
      const s = turns[2 * step + 1];
      const at = reach(x + (fx * c + sx * s) * radius, y + (fy * c + sy * s) * radius, z + wide * c * radius);
      if (at < 0) continue;
      const light = 0.3 + 0.75 * Math.max(0, lightF * c + lightS * s);
      if (each) each(at, light);
      else put(at, light * strength, owner);
    }
  }

  /** How far apart the rings of a tube may be. */
  const step = () => 0.62 / size.scale;

  /** A straight tube. */
  function stick(from, to, radius, owner) {
    const way = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
    const length = Math.hypot(way[0], way[1], way[2]);
    const along = toLength(way);
    for (let out = 0; out <= length; out += step()) {
      const point = [from[0] + along[0] * out, from[1] + along[1] * out, from[2] + along[2] * out];
      ring(point, along, radius, owner, 0.8);
    }
  }

  /** A ball, full of `letter` if there is one. */
  function ball(center, radius, owner, letter = null) {
    const glyph = letter ? GLYPHS.indexOf(letter) : -1;
    const [x, y, z] = turn(center);
    const zoom = (DISTANCE / (DISTANCE - z)) * size.scale;
    const [column, line] = [size.middle[0] + x * zoom, size.middle[1] - y * zoom * RATIO];
    const wide = radius * zoom;
    const last = Math.min(size.lines - 1, Math.round(line + wide * RATIO));
    for (let down = Math.max(0, Math.round(line - wide * RATIO)); down <= last; down += 1) {
      const ny = (line - down - 0.5) / RATIO / wide;
      const right = Math.min(size.columns - 1, Math.round(column + wide));
      for (let over = Math.max(0, Math.round(column - wide)); over <= right; over += 1) {
        const nx = (over + 0.5 - column) / wide;
        const rest = 1 - nx * nx - ny * ny;
        if (rest < 0) continue;
        const nz = Math.sqrt(rest);
        const at = down * size.columns + over;
        const near = z + nz * radius;
        if (near <= depth[at]) continue;
        depth[at] = near;
        const facing = Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);
        put(at, 0.3 + 0.7 * facing, owner, glyph);
      }
    }
  }

  /** A base: a flat piece full of its letter, from the strand toward its partner. */
  function plank(from, way, along, length, letter, owner, light, half = PLANK) {
    const [px, py, pz] = from;
    const x = seenX(px, py, pz);
    const y = seenY(px, py, pz);
    const z = seenZ(px, py, pz);
    if (isOutside(x, y, z, length + half)) return;
    const [wx, wy, wz] = turn(way);
    const [lx, ly, lz] = turn(along);
    const glyph = GLYPHS.lastIndexOf(letter);
    const steps = Math.ceil(length * size.scale * 1.2);
    const sides = Math.ceil(half * 2 * size.scale * 1.6);
    for (let out = 0; out <= steps; out += 1) {
      const far = (out / steps) * length;
      for (let side = 0; side <= sides; side += 1) {
        const off = (side / sides - 0.5) * 2 * half;
        const at = reach(x + wx * far + lx * off, y + wy * far + ly * off, z + wz * far + lz * off);
        if (at >= 0) put(at, light, owner, glyph);
      }
    }
  }

  /** Words, with their middle at `point`. */
  function write(text, point, light, owner) {
    const [x, y, z] = turn(point);
    const zoom = (DISTANCE / (DISTANCE - z)) * size.scale;
    const line = Math.floor(size.middle[1] - y * zoom * RATIO);
    const left = Math.floor(size.middle[0] + x * zoom - text.length / 2);
    if (line < 0 || line >= size.lines) return;
    [...text].forEach((letter, index) => {
      const column = left + index;
      const at = line * size.columns + column;
      if (column < 0 || column >= size.columns || z <= depth[at]) return;
      depth[at] = z;
      put(at, light, owner, GLYPHS.indexOf(letter));
    });
  }

  /** The moment something breaks or joins: stars that fly apart, for `part` from 0 to 1. */
  function spark(point, part) {
    if (part <= 0 || part >= 1) return;
    const star = GLYPHS.indexOf('*');
    for (let index = 0; index < 14; index += 1) {
      const angle = (index / 14) * TURN + (index % 3);
      const far = (0.15 + 0.75 * part) * (0.7 + 0.3 * (index % 2));
      const [x, y, z] = turn([point[0] + Math.cos(angle) * far, point[1] + Math.sin(angle) * far, point[2] + 0.5]);
      const at = reach(x, y, z);
      if (at >= 0) put(at, atlas.isLight ? part : 1 - part, LABEL, star);
    }
  }

  /* ---------------------------------------------------------------- Lumps */

  /** The distance to where the balls' surfaces melt into one. */
  function surface(balls, x, y, z) {
    let sum = 0;
    for (const [bx, by, bz, radius] of balls) {
      const [dx, dy, dz] = [x - bx, y - by, z - bz];
      sum += Math.exp(-MELT * (Math.sqrt(dx * dx + dy * dy + dz * dz) - radius));
    }
    const bumps = Math.sin(4.7 * x + 1) * Math.sin(4.3 * y) * Math.sin(4.9 * z);
    return -Math.log(sum) / MELT + 0.09 * bumps;
  }

  /**
   * A protein, from balls that are [x, y, z, radius]. This takes a few milliseconds, so
   * it is done once: the result can be put anywhere with `stamp`, but not turned.
   */
  function mould(balls) {
    const turned = balls.map(([x, y, z, radius]) => [...turn([x, y, z]), radius]);
    const bounds = [Infinity, -Infinity, Infinity, -Infinity];
    for (const [x, y, z, radius] of turned) {
      const zoom = (DISTANCE / (DISTANCE - z)) * size.scale;
      const wide = (radius + 0.3) * zoom;
      bounds[0] = Math.min(bounds[0], x * zoom - wide);
      bounds[1] = Math.max(bounds[1], x * zoom + wide);
      bounds[2] = Math.min(bounds[2], -(y * zoom + wide) * RATIO);
      bounds[3] = Math.max(bounds[3], -(y * zoom - wide) * RATIO);
    }
    const [left, right, top, bottom] = bounds.map(Math.round);
    const spots = [];
    for (let line = top; line <= bottom; line += 1) {
      for (let column = left; column <= right; column += 1) {
        const [rx, ry, rz] = toLength([
          (column + 0.5) / size.scale,
          -(line + 0.5) / RATIO / size.scale,
          -DISTANCE,
        ]);
        // Only the balls that this line of sight comes close to matter.
        let far = Infinity;
        const close = turned.filter(([x, y, z, radius]) => {
          const [dx, dy, dz] = [x, y, z - DISTANCE];
          const along = dx * rx + dy * ry + dz * rz;
          const wide = radius + 0.45;
          if (dx * dx + dy * dy + dz * dz - along * along > wide * wide) return false;
          far = Math.min(far, along - wide);
          return true;
        });
        if (!close.length) continue;
        const end = far + 6;
        let isHit = false;
        for (let tries = 0; tries < 24 && far < end && !isHit; tries += 1) {
          const distance = surface(close, rx * far, ry * far, DISTANCE + rz * far);
          isHit = distance < 0.04;
          if (!isHit) far += distance * 0.92;
        }
        if (!isHit) continue;
        const [x, y, z] = [rx * far, ry * far, DISTANCE + rz * far];
        const own = surface(close, x, y, z);
        const normal = toLength([
          surface(close, x + 0.05, y, z) - own,
          surface(close, x, y + 0.05, z) - own,
          surface(close, x, y, z + 0.05) - own,
        ]);
        const light = 0.06 + 0.62 * Math.max(0, dot(normal, LIGHT)) ** 1.3;
        spots.push({ column, line, x, y, near: z, light, beat: x * 1.7 - y * 1.1 });
      }
    }
    return spots;
  }

  /** `glow` lights up what is around a point: { point, strength }. */
  function stamp(spots, place, owner, time, glow = null) {
    const [x, y, z] = turn(place);
    const zoom = (DISTANCE / (DISTANCE - z)) * size.scale;
    const [left, top] = [Math.floor(size.middle[0] + x * zoom), Math.floor(size.middle[1] - y * zoom * RATIO)];
    const lamp = glow?.strength > 0.01 ? turn(glow.point) : null;
    for (const spot of spots) {
      const column = left + spot.column;
      const line = top + spot.line;
      if (column < 0 || column >= size.columns || line < 0 || line >= size.lines) continue;
      const at = line * size.columns + column;
      const near = z + spot.near;
      if (near <= depth[at]) continue;
      depth[at] = near;
      // It shimmers a little.
      let light = spot.light + 0.05 * Math.sin(spot.beat - time * 1.3);
      if (lamp) {
        const [dx, dy] = [x + spot.x - lamp[0], y + spot.y - lamp[1]];
        light += glow.strength * Math.exp(-(dx * dx + dy * dy) * 0.9);
      }
      put(at, clamp(light), owner);
    }
  }

  /* --------------------------------------------------------- Around it all */

  let drifting = [];

  /** Chooses `count` of these words to float around. */
  function scatter(words, count) {
    drifting = Array.from({ length: count }, (_, index) => ({
      at: [Math.random(), Math.random()],
      way: [Math.random() - 0.5, Math.random() - 0.5],
      word: words[index % words.length],
      phase: Math.random() * TURN,
    }));
  }

  /** Only where nothing else is, and not between the letters of the title bar. */
  function drift(time) {
    const [top, bottom] = size.free;
    for (const { at, way, word, phase } of drifting) {
      const [x, y] = at.map((value, axis) => {
        const moved = value + way[axis] * time * 0.012;
        return moved - Math.floor(moved);
      });
      const first = (top + Math.floor(y * (bottom - top))) * size.columns;
      const left = Math.floor(x * (size.columns - word.length + 1));
      const spots = [...word].map((_, index) => first + left + index);
      if (spots.some((spot) => depth[spot] > -Infinity)) continue;
      const light = atlas.isLight ? 0.9 : 0.2 + 0.1 * Math.sin(time * 0.5 + phase);
      spots.forEach((spot, index) => {
        depth[spot] = -4;
        put(spot, light, FAINT, GLYPHS.indexOf(word[index]));
      });
    }
  }

  /**
   * Shows what was drawn. While one scene takes over from another, `part` says how many
   * characters may change already.
   */
  function paint(part = 1) {
    let isNew = !isPrinted;
    for (let at = 0; at < cells.length; at += 1) {
      if (cells[at] === shown[at] || order[at] > part) continue;
      shown[at] = cells[at];
      isNew = true;
    }
    if (!isNew) return;
    isPrinted = true;
    printer.print(shown, size.columns, size.lines, atlas);
  }

  return {
    element,
    aim,
    resize,
    repaint,
    clear,
    paint,
    put,
    putNear,
    ring,
    step,
    stick,
    ball,
    plank,
    write,
    spark,
    mould,
    stamp,
    scatter,
    drift,
    /** How near the thing in a character is. */
    nearAt: (at) => depth[at],
    /** How many units there are from the middle to the far side. */
    halfWidth: () => Math.max(size.middle[0], size.columns - size.middle[0]) / size.scale,
    /** What is drawn from now on is this strong. */
    dim(strength) {
      fade = strength;
    },
    isReady: () => Boolean(size),
    /** Lets go of the picture for good. */
    close: printer.close,
  };
}

/** Every character in every color it can have, to copy from. */
function createAtlas(grown) {
  const ratio = grown * dotsPerPixel();
  const cell = [CELL.width, CELL.height].map((side) => Math.round(side * ratio));
  const read = (name) => readColor(name).slice(0, 3);
  const ground = read('--ground');
  const isLight = ground[0] + ground[1] + ground[2] > 380;
  const blend = (a, b, part) => a.map((value, index) => value + (b[index] - value) * part);

  const [thread, core] = ['thread', 'core'].map((part) => {
    const [dark, light] = [read(`--dna-${part}-dark`), read(`--dna-${part}-light`)];
    // From what hardly shows to what stands out most.
    return isLight ? [light, dark] : [dark, light];
  });
  const [text, faint] = [read('--text'), read('--text-3')];
  /** `most` is how much a color may stand out from the background. */
  const steps = ([weak, strong], most) => (part) => {
    const color = part < 0.45 ? blend(ground, weak, part / 0.45) : blend(weak, strong, (part - 0.45) / 0.55);
    return blend(ground, color, most);
  };
  const colors = {
    [STRAND]: steps(thread, 0.8),
    [TWIN]: steps(thread, 1),
    [COPY]: steps(core, 1),
    [BODY]: steps(core, isLight ? 0.7 : 0.55),
    [BODY_2]: steps(thread, isLight ? 0.6 : 0.45),
    [FAINT]: steps([faint, faint], 0.8),
    [LABEL]: steps([text, text], 1),
  };

  const canvas = document.createElement('canvas');
  canvas.width = GLYPHS.length * cell[0];
  canvas.height = Object.keys(colors).length * SHADES * cell[1];
  const context = canvas.getContext('2d');
  context.font = `600 ${CELL.font * ratio}px ${FONT}`;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  for (const [owner, colorOf] of Object.entries(colors)) {
    for (let shade = 0; shade < SHADES; shade += 1) {
      context.fillStyle = `rgb(${colorOf(shade / (SHADES - 1)).map(Math.round).join(' ')})`;
      const y = (owner * SHADES + shade + 0.5) * cell[1];
      [...GLYPHS].forEach((glyph, index) => context.fillText(glyph, (index + 0.5) * cell[0], y));
    }
  }
  return { canvas, cell, isLight, glyphs: GLYPHS.length };
}
