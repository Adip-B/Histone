// An enzyme at work: sucrase cuts table sugar into glucose and fructose.
//
// Sugar drifts into the gap between the enzyme's two halves, which close around it. A
// molecule of water takes the place of the bond between the two rings, the halves open
// again and both parts drift away.

import { TURN, add, clamp, during, ease, mix, rotation } from './space.js';
import { BODY, BODY_2, COPY, LABEL, TWIN } from './stage.js';

const ROUND_SECONDS = 9;
// When things happen, in seconds from the start of a round.
const ARRIVED = 2.8;
const CLOSED = 3.9;
const CUT = 5;
const OPEN = 5.7;
const REOPENED = 6.8;

/** Where the sugar is cut. */
const SITE = [0.2, 0.05, 0.35];

/* -------------------------------------------------------------- Molecules */

/** `count` atoms in a ring, slightly folded as in the real one. */
const ringOf = (count, radius, from) =>
  Array.from({ length: count }, (_, index) => {
    const angle = from + (index / count) * TURN;
    return [Math.cos(angle) * radius, Math.sin(angle) * radius, index % 2 ? 0.1 : -0.1];
  });

/** An atom that hangs on another one, away from the middle of the ring. */
const outside = ([x, y, z], times, up = 0) => [x * times, y * times, z + up];

/** Both sugars as { atoms: [[letter, point]], bonds: [[index, index]] }. */
const GLUCOSE = (() => {
  const ring = ringOf(6, 0.52, 0); // C1, O5, C5, C4, C3, C2
  const c6 = outside(ring[2], 1.85, 0.1);
  return {
    atoms: [
      ...ring.map((point, index) => [index === 1 ? 'O' : 'C', point]),
      ['C', c6],
      ['O', [c6[0] + 0.42, c6[1] + 0.2, c6[2] + 0.15]],
      ['O', outside(ring[3], 1.85)],
      ['O', outside(ring[4], 1.85)],
      ['O', outside(ring[5], 1.85)],
    ],
    bonds: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 0], [2, 6], [6, 7], [3, 8], [4, 9], [5, 10]],
  };
})();
const FRUCTOSE = (() => {
  const ring = ringOf(5, 0.46, Math.PI); // C2, C3, C4, C5, O5
  const c1 = [ring[0][0] - 0.12, ring[0][1] + 0.52, 0.2];
  const c6 = outside(ring[3], 1.95, 0.1);
  return {
    atoms: [
      ...ring.map((point, index) => [index === 4 ? 'O' : 'C', point]),
      ['C', c1],
      ['O', [c1[0] + 0.35, c1[1] + 0.32, 0.3]],
      ['C', c6],
      ['O', [c6[0] + 0.15, c6[1] + 0.45, c6[2]]],
      ['O', outside(ring[1], 1.95)],
      ['O', outside(ring[2], 1.95)],
      // The one that holds both sugars together, and stays here.
      ['O', [ring[0][0] - 0.42, ring[0][1] - 0.12, 0]],
    ],
    bonds: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 0], [0, 5], [5, 6], [3, 7], [7, 8], [1, 9], [2, 10], [0, 11]],
  };
})();
const APART = 0.92; // From the cut to the middle of each ring
const BRIDGE = add(FRUCTOSE.atoms[11][1], [APART, 0, 0]);
/** Where the water's oxygen ends up: on the glucose, in place of the bond. */
const NEW_ARM = [0.93, 0.12, 0.05];

/* ------------------------------------------------------------- The enzyme */

/** Balls all over an egg shape, which make it lumpy like a real protein. */
function eggOf([x, y, z], [wide, high, deep], count, seed) {
  const balls = [[x, y, z, Math.min(wide, high, deep) * 0.8]];
  for (let index = 0; index < count; index += 1) {
    const up = 1 - (2 * (index + 0.5)) / count;
    const around = index * 2.399963 + seed;
    const out = Math.sqrt(1 - up * up);
    const radius = 0.5 + 0.22 * Math.abs(Math.sin(index * 5.3 + seed));
    balls.push([
      x + Math.cos(around) * out * (wide - radius * 0.7),
      y + up * (high - radius * 0.7),
      z + Math.sin(around) * out * (deep - radius * 0.7),
      radius,
    ]);
  }
  return balls;
}
const LOWER = [
  ...eggOf([-0.5, -1.65, -0.7], [2.2, 1.15, 1.5], 24, 1),
  ...eggOf([-1.9, -0.3, -1.3], [0.95, 1.4, 1], 10, 2),
];
const UPPER = eggOf([-0.1, 1.55, -0.7], [2, 0.95, 1.4], 22, 4);
/** The upper half turns around this point. */
const HINGE = [-2.1, 0.5, -1];
const GAPE = 0.46;

/** It closes in this many steps, each of which is worked out when it is first needed. */
const POSES = 10;
let lower;
let uppers = [];

function upperAt(stage, closed) {
  const pose = Math.round(closed * (POSES - 1));
  if (!uppers[pose]) {
    const angle = GAPE * (1 - pose / (POSES - 1)) - 0.05;
    const turn = rotation({ roll: angle, pitch: -angle * 0.5 });
    uppers[pose] = stage.mould(
      UPPER.map(([x, y, z, radius]) => [...add(turn(add([x, y, z], HINGE, -1)), HINGE), radius]),
    );
  }
  return uppers[pose];
}

/* --------------------------------------------------------------- One round */

let time = 0.8; // The first one is on its way already
let cuts = 0;

/** A sugar at `place`, turned. Returns where its points are, to hang something on. */
function drawSugar(stage, { atoms, bonds }, owner, place, turn, shift) {
  const at = (point) => add(turn(add(point, shift)), place);
  const points = atoms.map(([, point]) => at(point));
  for (const [from, to] of bonds) stage.stick(points[from], points[to], 0.07, owner);
  atoms.forEach(([letter], index) => stage.ball(points[index], letter === 'C' ? 0.17 : 0.19, owner, letter));
  return at;
}

function drawWater(stage, oxygen, hydrogens) {
  for (const hydrogen of hydrogens) {
    stage.stick(oxygen, hydrogen, 0.06, LABEL);
    stage.ball(hydrogen, 0.12, LABEL, 'H');
  }
  stage.ball(oxygen, 0.19, LABEL, 'O');
}

/** Everything that belongs to one molecule of sugar, `now` seconds after it came in. */
function drawRound(stage, now) {
  const isCut = now >= CUT;
  const arrived = during(now, 0, ARRIVED);
  const spin = (1 - arrived) * 2.4;
  const wobble = 0.06 * Math.sin(now * 2.1);

  if (!isCut) {
    const way = add(mix([8, 3.6, 3], SITE, arrived), [0, 0.6 * Math.sin(arrived * Math.PI), 0]);
    const turn = rotation({ yaw: spin + wobble, pitch: spin * 0.6 + 0.2, roll: -spin * 0.5 - 0.12 });
    stage.dim(during(now, 0, 0.8));
    drawSugar(stage, GLUCOSE, TWIN, way, turn, [-APART, 0, 0]);
    drawSugar(stage, FRUCTOSE, COPY, way, turn, [APART, 0, 0]);
    // The bond that is about to go is stretched.
    const strain = during(now, CLOSED, CUT);
    const from = add(way, turn([-APART + 0.52, 0, -0.1]));
    const to = add(way, turn(BRIDGE));
    if (strain < 0.6 || Math.floor(now * 12) % 2) stage.stick(from, to, 0.07 * (1 - 0.5 * strain), TWIN);

    const near = during(now, ARRIVED - 1.2, CUT);
    const oxygen = mix([2.6, 3.4, 3.5], add(way, turn([-APART + 0.75, 0.42, 0.3])), near);
    const swing = now * 1.5;
    if (near > 0) {
      stage.dim(ease(near * 4));
      drawWater(stage, oxygen, [
        add(oxygen, [0.26 * Math.cos(swing), 0.26 * Math.sin(swing), 0.1]),
        add(oxygen, [0.26 * Math.cos(swing + 1.82), 0.26 * Math.sin(swing + 1.82), 0.1]),
      ]);
    }
    stage.dim(1);
    return;
  }

  // Each part keeps one half of the water.
  const free = clamp((now - OPEN) / 5);
  const leaving = free * free * (2 - free);
  const settle = 0.25 * during(now, CUT, CUT + 0.5);
  const base = { yaw: wobble, pitch: 0.2, roll: -0.12 };
  stage.dim(1 - during(now, 10.4, 11.4));

  const glucoseAt = add(add(SITE, [-settle, 0.05, 0.1]), [-7.6 * leaving, 2.4 * leaving, 3.4 * ease(free * 3)]);
  const glucoseTurn = rotation({ yaw: base.yaw - 2 * leaving, pitch: base.pitch + leaving, roll: base.roll + 1.6 * leaving });
  const onGlucose = drawSugar(stage, GLUCOSE, TWIN, glucoseAt, glucoseTurn, [-APART, 0, 0]);
  const arm = onGlucose(NEW_ARM);
  stage.stick(onGlucose(GLUCOSE.atoms[0][1]), arm, 0.07, TWIN);
  drawWater(stage, arm, [onGlucose(add(NEW_ARM, [0.2, 0.2, 0.1]))]);

  const fructoseAt = add(add(SITE, [settle, -0.05, 0.1]), [7.4 * leaving, -3.4 * leaving, 1.6 * ease(free * 3)]);
  const fructoseTurn = rotation({ yaw: base.yaw + 2.2 * leaving, pitch: base.pitch - leaving, roll: base.roll - 1.4 * leaving });
  const onFructose = drawSugar(stage, FRUCTOSE, COPY, fructoseAt, fructoseTurn, [APART, 0, 0]);
  const bridge = FRUCTOSE.atoms[11][1];
  const hydrogen = onFructose(add(bridge, [-0.12, 0.26, 0.1]));
  stage.stick(onFructose(bridge), hydrogen, 0.06, LABEL);
  stage.ball(hydrogen, 0.12, LABEL, 'H');
  stage.dim(1);
}

export const enzyme = {
  id: 'enzyme',
  view: { yaw: 0.22, pitch: 0.12, roll: 0.05, wide: 9.4, high: 6.6, middle: [0.52, 0.51] },
  words: ['H2O'],
  count: 16,

  prepare(stage) {
    lower = stage.mould(LOWER);
    uppers = [];
  },

  rest() {
    time = CLOSED - 0.6;
  },

  advance(seconds) {
    const before = time % ROUND_SECONDS;
    time += seconds;
    const now = time % ROUND_SECONDS;
    if (before < CUT && now >= CUT) cuts += 1;
  },

  draw(stage) {
    const now = time % ROUND_SECONDS;
    const closed = during(now, ARRIVED - 0.1, CLOSED) * (1 - during(now, OPEN, REOPENED));
    const work = Math.exp(-Math.abs(now - CUT) * 2.2);
    const glow = { point: SITE, strength: 0.6 * work };
    stage.stamp(lower, [0, 0, 0], BODY, time, glow);
    stage.stamp(upperAt(stage, closed), [0, 0, 0], BODY_2, time, glow);
    drawRound(stage, now);
    // The parts of the one before are still on their way.
    if (time > ROUND_SECONDS && now + ROUND_SECONDS < 11.4) drawRound(stage, now + ROUND_SECONDS);
    stage.spark(add(SITE, [-0.2, 0.05, 0.6]), (now - CUT) / 0.7);
    stage.drift(time);
  },

  caption: () => (cuts ? `Sucrase cutting sugar, ${cuts} done` : 'Sucrase cutting sugar'),
};
