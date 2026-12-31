// DNA on its own, slowly turning.

import { GROOVE, PURINE, PYRIMIDINE, RISE, TWIST, bondOf, lengthOf } from './bases.js';
import { PAIRS, ROUND } from './gene.js';
import { add, toLength } from './space.js';
import { COPY, STRAND, TWIN } from './stage.js';

const SPIN = 0.55; // A second, in radians

let time = 0;
let pairs; // As many as can be seen, to both sides

const strandAt = (x, isTwin) => {
  const angle = TWIST * x + time * SPIN + (isTwin ? GROOVE : 0);
  return [x, Math.cos(angle), Math.sin(angle)];
};

/** Which way a strand runs, which is the same all along but for its angle. */
const alongAt = ([, y, z]) => toLength([1, -z * TWIST, y * TWIST]);

function drawStrand(stage, isTwin) {
  const end = pairs * RISE;
  const step = stage.step() / Math.hypot(1, TWIST);
  for (let x = -end; x <= end; x += step) {
    const point = strandAt(x, isTwin);
    stage.ring(point, alongAt(point), 0.1, (at, light) => stage.put(at, light * 0.9, isTwin ? TWIN : STRAND));
  }
}

export const helix = {
  id: 'helix',
  view: { yaw: 0.5, pitch: 0.08, roll: 0.24, wide: 7.4, high: 4.2, middle: [0.5, 0.53] },
  words: ['A', 'C', 'G', 'T'],
  count: 16,

  prepare(stage) {
    pairs = Math.min(44, Math.ceil((stage.halfWidth() * 1.7) / RISE));
  },

  rest() {},

  advance(seconds) {
    time += seconds;
  },

  draw(stage) {
    drawStrand(stage, false);
    drawStrand(stage, true);
    const along = [1, 0, 0];
    for (let index = -pairs; index <= pairs; index += 1) {
      const x = index * RISE;
      const [own, other] = [strandAt(x, false), strandAt(x, true)];
      // The phosphates, which hold a strand together.
      stage.ball(own, 0.17, STRAND);
      stage.ball(other, 0.17, TWIN);

      const letter = ROUND[index + pairs];
      const gap = add(other, own, -1);
      const way = toLength(gap);
      const share = Math.hypot(...gap) / (PURINE + PYRIMIDINE);
      const length = lengthOf(letter) * share;
      // A and T in one color, C and G in the other.
      const owner = letter === 'A' || letter === 'T' ? TWIN : COPY;
      const lit = (point) => 0.56 + 0.2 * point[2];
      stage.plank(own, way, along, length, letter, owner, lit(own), 0.09);
      stage.plank(other, toLength(way, -1), along, lengthOf(PAIRS[letter]) * share, PAIRS[letter], owner, lit(other), 0.09);
      stage.plank(add(add(own, way, length), [0, 0, 0.05]), way, along, 0.01, bondOf(letter), TWIN, 0.95, 0.09);
    }
    stage.drift(time);
  },

  caption: () => 'DNA, one turn every 10.5 base pairs',
};
