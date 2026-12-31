// DNA being transcribed.
//
// The DNA runs through an RNA polymerase from right to left. In there, its strands
// come apart and one of them is copied into RNA, which leaves at the top. The shape
// of the helix stands still while its bases move along it, because the DNA turns as
// it is pulled through. That is how it works in a cell, and it keeps the picture calm.
// It also saves a lot of work: whatever stands still is worked out only once.

import { GROOVE, PURINE, PYRIMIDINE, RISE, TWIST, bondOf, lengthOf } from './bases.js';
import { GENE, PAIRS, ROUND, START, toRna } from './gene.js';
import { TURN, across, add, clamp, cross, ease, toLength } from './space.js';
import { BODY, COPY, STRAND, TWIN } from './stage.js';

const SPEED = 1.8; // Bases a second. In a cell it is about 30.
const HURRY = 9; // How much faster it starts, for a moment

// Where the strands are apart. The place where the RNA grows is at 0.
const HYBRID = 5; // Bases of RNA that still hold on to the DNA
const OPEN_FROM = -(HYBRID + 1.5) * RISE;
const OPEN_TO = 1.2 * RISE;
const OPENING = 2.8 * RISE;
const OPEN_RADIUS = 1.6;

const THICK = 0.145;
const REACH = 16; // As far as anything is drawn, to both sides

/** The polymerase, as balls that melt into each other: [x, y, z, radius]. */
const BALLS = [
  // Behind the DNA
  [-0.9, 0.4, -2.5, 1.5],
  [0.8, -0.3, -2.5, 1.3],
  [-2.4, -0.4, -2.4, 1.1],
  [0.3, 1.5, -2.2, 1],
  // Above it
  [-0.6, 2.5, -0.6, 0.8],
  [0.6, 2.7, -1, 0.75],
  [1.6, 1.9, -1.4, 0.7],
  [-1.8, 2.6, -1, 0.75],
  [-2.8, 1.7, -1.5, 0.65],
  [-0.9, 3.3, -1.3, 0.55],
  // Below it
  [-1, -2.45, -0.5, 0.8],
  [0.3, -2.65, -0.7, 0.7],
  [1.5, -2, -1.1, 0.7],
  [-2.2, -2.2, -1, 0.7],
  [-3, -1.4, -1.6, 0.6],
  [1.1, -3.05, -1.3, 0.5],
];

/** The way of the RNA, from where it grows to where nobody sees it anymore. */
const WAY = [
  [0, 0, 0.1],
  [-0.9, 0, 0.1],
  [-1.7, 0, 0.15],
  [-2.35, 0.4, 0.9],
  [-2.9, 1.4, 1.5],
  [-3.6, 2.25, 1.5],
  [-4.8, 2.6, 1.1],
  [-6.4, 2.35, 0.7],
  [-8.2, 2.3, 0.5],
  [-10.2, 2.9, 0.2],
  [-12.6, 2.5, 0],
  [-16, 2.9, 0],
  [-20, 2.6, 0],
];

const baseAt = (index) => ROUND[((index % ROUND.length) + ROUND.length) % ROUND.length];

/** 1 where the strands are apart, 0 where they are wound around each other. */
const openness = (x) =>
  ease((x - OPEN_FROM + OPENING) / OPENING) * (1 - ease((x - OPEN_TO) / OPENING));

/** The angle of the template strand along the DNA. It is up where the DNA is open. */
const ANGLE_STEP = 0.04;
const ANGLES = (() => {
  const count = Math.round((2 * REACH) / ANGLE_STEP) + 1;
  const angles = new Float32Array(count);
  const middle = Math.round((REACH + (OPEN_FROM + OPEN_TO) / 2) / ANGLE_STEP);
  const slope = (at) => TWIST * (1 - openness(at * ANGLE_STEP - REACH)) * ANGLE_STEP;
  for (let at = middle + 1; at < count; at += 1) angles[at] = angles[at - 1] + slope(at);
  for (let at = middle - 1; at >= 0; at -= 1) angles[at] = angles[at + 1] - slope(at);
  return angles;
})();

/** A point on one of the strands. `isTemplate` is the one that is copied. */
function strandAt(x, isTemplate) {
  const at = clamp((x + REACH) / ANGLE_STEP, 0, ANGLES.length - 2);
  const below = Math.floor(at);
  const open = openness(x);
  const angle =
    ANGLES[below] +
    (ANGLES[below + 1] - ANGLES[below]) * (at - below) +
    (isTemplate ? 0 : GROOVE + (Math.PI - GROOVE) * open);
  const radius = 1 + (OPEN_RADIUS - 1) * open;
  return [x, Math.cos(angle) * radius, Math.sin(angle) * radius];
}

/** The RNA's way in steps of equal length, each with a direction for its bases. */
const WAY_STEP = 0.05;
const WAY_POINTS = (() => {
  const curve = (points, part) => {
    const [a, b, c, d] = points;
    return a.map((_, axis) => {
      const [p, q, r, s] = [a[axis], b[axis], c[axis], d[axis]];
      return (
        q + 0.5 * part * (r - p + part * (2 * p - 5 * q + 4 * r - s + part * (3 * (q - r) + s - p)))
      );
    });
  };
  const steps = [];
  let last = WAY[0];
  let left = 0;
  for (let at = 0; at < WAY.length - 1; at += 1) {
    const around = [WAY[Math.max(0, at - 1)], WAY[at], WAY[at + 1], WAY[Math.min(WAY.length - 1, at + 2)]];
    for (let part = 0; part < 1; part += 0.002) {
      const point = curve(around, part);
      left += Math.hypot(...add(point, last, -1));
      last = point;
      if (left < WAY_STEP && steps.length) continue;
      left = 0;
      steps.push({ point });
    }
  }
  let side = [0, 1, 0];
  steps.forEach((step, index) => {
    const next = steps[Math.min(index + 1, steps.length - 1)].point;
    const before = steps[Math.max(index - 1, 0)].point;
    step.along = toLength(add(next, before, -1));
    side = across(side, step.along);
    step.side = side;
  });
  return steps;
})();

/** Where it had got to on the last visit. */
let progress = START + 1;
let speed = SPEED;
let time = 0;

let reach; // How much of the DNA can be seen, to both sides
let strands; // Every character they are in, as they never move
let polymerase;

function prepare(stage) {
  reach = Math.min(REACH - 1, stage.halfWidth() * 1.55);
  const spots = new Map();
  stage.clear();
  for (const isTemplate of [true, false]) {
    const owner = isTemplate ? TWIN : STRAND;
    let last = strandAt(-reach - stage.step(), isTemplate);
    for (let x = -reach; x < reach; ) {
      const point = strandAt(x, isTemplate);
      const along = toLength(add(point, last, -1));
      stage.ring(point, along, THICK, (at, light) => {
        spots.set(at, { at, near: stage.nearAt(at), light, owner, beat: x / RISE });
      });
      last = point;
      x += stage.step() * Math.max(0.25, along[0]);
    }
  }
  strands = [...spots.values()];
  polymerase = stage.mould(BALLS);
}

function drawBases(stage) {
  const first = Math.ceil(progress - reach / RISE);
  const end = Math.floor(progress + reach / RISE);
  const along = [1, 0, 0];
  for (let index = first; index <= end; index += 1) {
    const x = (index - progress) * RISE;
    const [coding, template] = [strandAt(x, false), strandAt(x, true)];
    const letter = baseAt(index);
    const partner = PAIRS[letter];
    const gap = add(template, coding, -1);
    const distance = Math.hypot(...gap);
    const way = toLength(gap);
    const isPaired = distance < PURINE + PYRIMIDINE + 0.45;
    const share = isPaired ? distance / (PURINE + PYRIMIDINE) : 1;
    const own = lengthOf(letter) * share;
    const lit = (point) => 0.52 + 0.16 * point[2];
    stage.plank(coding, way, along, own, letter, STRAND, lit(coding));
    stage.plank(template, toLength(way, -1), along, lengthOf(partner) * share, partner, TWIN, lit(template));
    if (!isPaired) continue;
    const bond = add(add(coding, way, own), [0, 0, 0.05]);
    stage.plank(bond, way, along, 0.01, bondOf(letter), STRAND, 0.95);
  }
}

/** The point `along` the RNA's way. It moves a little, more so where it is free. */
function wayAt(along) {
  const at = Math.round(along / WAY_STEP);
  if (at >= WAY_POINTS.length) return null;
  const { point, along: ahead, side } = WAY_POINTS[Math.max(0, at)];
  const free = ease((along - 3) / 4);
  const wave = Math.sin(along * 0.9 - time * 0.7) * 0.16 * free;
  return { point: [point[0], point[1] + wave, point[2] + wave * 0.6], along: ahead, side };
}

function drawRna(stage) {
  const rounds = Math.floor(progress / ROUND.length);
  for (const round of [rounds - 1, rounds]) {
    const first = round * ROUND.length + START;
    const last = (round + 1) * ROUND.length - 1;
    const newest = Math.min(last, Math.floor(progress));
    if (newest < first) continue;
    // Let go at the end of the gene, it leaves faster.
    const slip = 2.6 * Math.max(0, progress - last - 1);
    const toWay = (index) => (progress - index + slip) * RISE;

    const end = toWay(first);
    for (let along = toWay(newest); along <= end; along += stage.step()) {
      const place = wayAt(along);
      if (!place) break;
      // Its first base carries a cap.
      const cap = 0.14 * ease(1 - Math.abs(end - along - 0.12) / 0.2);
      stage.ring(place.point, place.along, 0.12 + cap, (at, light) => stage.put(at, light, COPY));
    }

    for (let index = newest; index >= first; index -= 1) {
      const along = toWay(index);
      const place = wayAt(along);
      if (!place) break;
      // They hold on to the template, and turn around the strand once they are free.
      const turned = Math.max(0, along - HYBRID * RISE) * 0.8;
      const other = cross(place.along, place.side);
      const way = add(toLength(place.side, Math.cos(turned)), other, Math.sin(turned));
      const letter = toRna(baseAt(index));
      // The newest one is still finding its place.
      const grown = ease(progress - index);
      stage.plank(place.point, way, place.along, lengthOf(letter) * grown, letter, COPY, 0.8);
    }
  }
}

export const transcription = {
  id: 'transcription',
  // The left end is closer.
  view: { yaw: 0.42, pitch: 0.1, roll: 0.17, wide: 10, high: 6.9, middle: [0.62, 0.52] },
  words: ['A', 'C', 'G', 'U'], // What the RNA is made from
  count: 34,
  prepare,

  enter() {
    speed = SPEED + HURRY;
  },

  rest() {
    progress = START + 18;
  },

  advance(seconds) {
    time += seconds;
    speed += (SPEED - speed) * Math.min(1, seconds * 1.6);
    progress += speed * seconds;
  },

  draw(stage) {
    // One lighter spot for each base shows how the strands move.
    for (const { at, near, light, owner, beat } of strands) {
      stage.putNear(at, near, clamp(light + 0.13 * Math.cos(TURN * (beat + progress))), owner);
    }
    drawBases(stage);
    drawRna(stage);
    stage.stamp(polymerase, [0, 0, 0], BODY, time);
    stage.drift(time);
  },

  caption() {
    const base = Math.floor(progress) - Math.floor(progress / ROUND.length) * ROUND.length - START + 1;
    return base > 0 ? `Copying histone H4, base ${base} of ${GENE.length}` : 'On the way to the next gene';
  },
};
