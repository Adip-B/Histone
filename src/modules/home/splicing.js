// A spliceosome at work: it cuts the part out of an RNA that doesn't belong into the
// message, and joins the rest.
//
// U1 and U2 find both ends of that part, the intron. U4, U5 and U6 join them and pull it
// into a loop. One end is cut and tied to an A near the other one, which makes a lasso;
// then the other end is cut and the exons on both sides become one. In a cell, all five
// are RNA with proteins around it, and some hundred more proteins help.

import { RISE, lengthOf } from './bases.js';
import { BRANCH, EXON, INTRON } from './globin.js';
import { TURN, add, during, mix, toLength } from './space.js';
import { BODY, BODY_2, COPY, LABEL, TWIN } from './stage.js';

const ROUND_SECONDS = 19;

/* ---------------------------------------------------------------- The RNA */

const LENGTH = INTRON.length * RISE;
const TIED = (BRANCH + 0.5) * RISE; // How far along the A is
const EXON_LENGTH = EXON.length * RISE;
const AXIS = -1.55; // How high the exons are
const FLAT = LENGTH * 0.965; // From end to end, before anything happens
const CLOSE = 0.5; // And when the loop is ready
const TAIL = LENGTH - TIED;

/** Half the angle of an arc that is `LENGTH` long and spans `chord`. */
function arcFor(chord) {
  let [low, high] = [0.001, Math.PI];
  for (let tries = 0; tries < 24; tries += 1) {
    const half = (low + high) / 2;
    if (Math.sin(half) / half > chord / LENGTH) low = half;
    else high = half;
  }
  return low;
}

/** The intron as an arc over its two ends. */
function onArc(along, chord, half) {
  const radius = LENGTH / (2 * half);
  const angle = -half + along / radius;
  return [radius * Math.sin(angle), AXIS + radius * (Math.cos(angle) - Math.cos(half)), 0];
}

/** And as a lasso: a loop tied to the A, whose tail goes down to the other end. */
const LOOP = TIED / TURN;
const KNOT = [0.55, AXIS + TAIL * 0.96, 0.1];
const KNOT_ANGLE = -1.25;
function onLasso(along, end) {
  if (along > TIED) {
    const part = (along - TIED) / TAIL;
    const bend = 0.22 * Math.sin(part * Math.PI);
    return add(mix(KNOT, end, part), [bend, 0, 0]);
  }
  const angle = KNOT_ANGLE - along / LOOP;
  const center = add(KNOT, [Math.cos(KNOT_ANGLE), Math.sin(KNOT_ANGLE), 0], -LOOP);
  return add(center, [Math.cos(angle), Math.sin(angle), 0], LOOP);
}

/* --------------------------------------------------------------- The rest */

/** Its parts, as balls around a middle. */
const PARTS = {
  U1: [[0, 0, 0, 0.75], [-0.6, 0.35, -0.1, 0.5], [0.5, 0.45, -0.1, 0.5], [-0.35, -0.55, 0, 0.45], [0.5, -0.4, -0.2, 0.5], [-0.2, 0.85, -0.2, 0.4]],
  U2: [[0, 0, 0, 0.85], [0.7, 0.3, -0.1, 0.55], [-0.5, 0.6, -0.1, 0.5], [0.45, -0.6, 0, 0.55], [-0.65, -0.35, -0.2, 0.5], [0.3, 0.9, -0.2, 0.5], [1.05, -0.2, -0.3, 0.4]],
  U4: [[0, 0, 0, 0.6], [-0.5, 0.35, 0, 0.45], [0.45, 0.4, -0.1, 0.4], [-0.3, -0.5, -0.1, 0.4]],
  U5: [[0, 0, 0, 0.8], [-0.9, 0.15, -0.1, 0.65], [0.9, 0.1, -0.1, 0.65], [-0.45, -0.5, 0, 0.55], [0.5, -0.5, 0, 0.55], [-1.5, 0.35, -0.3, 0.45], [1.5, 0.3, -0.3, 0.45]],
  U6: [[0, 0, 0, 0.7], [0.55, 0.4, -0.1, 0.5], [-0.55, 0.3, -0.1, 0.5], [0, -0.65, 0, 0.45], [0.1, 0.75, -0.2, 0.45]],
};
const OWNERS = { U1: BODY_2, U2: BODY, U4: BODY, U5: BODY_2, U6: BODY };
/** Where their names go, in front of the RNA but not over it. */
const NAMES = { U1: [-0.7, 0.55], U2: [0.75, 0.75], U4: [-0.55, 0.6], U5: [0, -0.35], U6: [0, 0] };

let moulds = {};
let time = 0;

const STEPS = [
  // Until when, and what is going on
  [4.2, 'Spliceosome finding an intron'],
  [9.6, 'Spliceosome looping the intron'],
  [12, 'Spliceosome cutting one end'],
  [13.8, 'Spliceosome joining the exons'],
  [ROUND_SECONDS, 'Spliceosome letting go'],
];
const [CUT_1, TIE, CUT_2] = [10, 11.6, 12.6];

/** Where every part is `now`, or nothing while it is out of sight. */
function partsAt(now, start, branch, away) {
  const glide = (from, to, part) => mix(from, to, part);
  const together = during(now, 5.4, 7.4);
  const gone = during(now, 8.4, 10.4);
  const lifted = (place) => add(place, away);
  return {
    U1: now < 10.4 && glide(add([-7, 5, -1], [0, 0, 0]), add(start, [-0.25, 0.75, -1.25]), during(now, 2, 3.8)).map(
      (value, axis) => value + [-7, 3.5, -3][axis] * gone,
    ),
    U2: lifted(glide([7, 5, -1], add(branch, [0.75, 0.35, -1.2]), during(now, 2.6, 4.4))),
    U4: now < 10.4 && add(glide([-2, 8, -2], [-1.15, AXIS + 2.5, -1.7], together), [-4, 6, -3], gone),
    U5: lifted(glide([1.5, 9, -2], [0, AXIS - 0.75, -1.25], together)),
    U6: lifted(glide([0, 8.5, -2], [-0.35, AXIS + 1.35, -1.5], together)),
  };
}

/** A piece of RNA. `place` says where it is at each point, and `letterAt` what is there. */
function drawPiece(stage, place, length, letterAt, owner, radius) {
  const step = stage.step();
  const sideAt = (along) => {
    const [x, y] = add(place(along + 0.03), place(along - 0.03), -1);
    return toLength([-y, x, 0.35 * Math.hypot(x, y)]);
  };
  let last = place(-step);
  for (let along = 0; along <= length; along += step) {
    const point = place(along);
    stage.ring(point, toLength(add(point, last, -1)), radius, (at, light) => stage.put(at, light, owner));
    last = point;
  }
  for (let index = 0; (index + 0.5) * RISE < length; index += 1) {
    const along = (index + 0.5) * RISE;
    const letter = letterAt(index);
    const point = place(along);
    const ahead = toLength(add(place(along + 0.03), place(along - 0.03), -1));
    stage.plank(point, sideAt(along), ahead, lengthOf(letter) * 0.8, letter, owner, 0.8);
  }
}

export const splicing = {
  id: 'splicing',
  view: { yaw: 0.2, pitch: 0.1, roll: 0.04, wide: 10.5, high: 6.6, middle: [0.52, 0.5] },
  words: ['ATP'], // What it runs on
  count: 14,

  prepare(stage) {
    moulds = Object.fromEntries(Object.entries(PARTS).map(([name, balls]) => [name, stage.mould(balls)]));
  },

  rest() {
    time = TIE + 0.6;
  },

  advance(seconds) {
    time += seconds;
  },

  draw(stage) {
    const now = time % ROUND_SECONDS;
    const reach = stage.halfWidth() * 1.2;
    // The next intron is pulled in from the right.
    const shift = (EXON_LENGTH + FLAT / 2) * (1 - during(now, 0, 3));
    const chord = FLAT + (CLOSE - FLAT) * during(now, 5.8, 9.2);
    const gap = chord * (1 - during(now, CUT_2 - 0.2, CUT_2 + 0.4));
    const free = during(now, 13.6, 18);
    const away = [-1.5 * free, 7.5 * free, -4 * free];

    const wave = (x, from) => 0.13 * Math.sin(x * 0.8 - time * 0.9) * during(Math.abs(from), 0.2, 2.5);
    const left = (along) => [shift - gap / 2 - along, AXIS + wave(shift - gap / 2 - along, along), 0];
    const right = (along) => [shift + gap / 2 + along, AXIS + wave(shift + gap / 2 + along, along), 0];

    const half = arcFor(chord);
    const tied = during(now, CUT_1, TIE);
    const end = [chord / 2, AXIS, 0];
    const intron = (along) => {
      const point = mix(onArc(along, chord, half), onLasso(along, end), tied);
      // Between the cut and the knot, the loose end comes forward.
      const lift = 0.7 * Math.sin(tied * Math.PI) * Math.max(0, 1 - along / 3);
      return add(add(point, [shift, 0, lift]), away);
    };

    // Written from left to right, so the left exon is drawn from its beginning.
    const size = EXON.length;
    const leftCount = Math.max(0, Math.ceil((reach + shift - gap / 2) / RISE));
    const leftLength = leftCount * RISE;
    drawPiece(
      stage,
      (along) => left(leftLength - along),
      leftLength,
      (index) => EXON[(((index - leftCount) % size) + size) % size],
      TWIN,
      0.15,
    );
    const rightLength = Math.max(0, Math.ceil((reach - shift - gap / 2) / RISE) * RISE);
    drawPiece(stage, right, rightLength, (index) => EXON[index % size], TWIN, 0.15);
    // Toward the end, it is out of sight.
    if (free < 1) {
      stage.dim(1 - 0.6 * free);
      drawPiece(stage, intron, LENGTH, (index) => INTRON[index], COPY, 0.11);
      stage.dim(1);
    }

    const start = [shift - gap / 2, AXIS, 0];
    const branch = add(intron(TIED), away, -1);
    for (const [name, place] of Object.entries(partsAt(now, start, branch, away))) {
      if (!place || (name !== 'U1' && now < 2.6)) continue;
      const isWorking = (now > CUT_1 && now < TIE) || Math.abs(now - CUT_2) < 0.5;
      stage.stamp(moulds[name], place, OWNERS[name], time, isWorking && { point: [0, AXIS, 0], strength: 0.35 });
      stage.write(name, add(place, [...NAMES[name], 1.6]), 0.75, LABEL);
    }
    stage.spark([-CLOSE / 2, AXIS, 0.2], (now - CUT_1) / 0.7);
    stage.spark(KNOT, (now - TIE + 0.1) / 0.7);
    stage.spark([0, AXIS, 0.2], (now - CUT_2) / 0.8);
    stage.drift(time);
  },

  caption: () => STEPS.find(([until]) => time % ROUND_SECONDS < until)[1],
};
