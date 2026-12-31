// The background of the Home page: molecules at work, one scene at a time.
//
// A scene is an object with
//   id        what it is remembered by
//   view      how it is seen, see `aim` in stage.js
//   words     what floats around it, `count` of them
//   prepare   (stage) => what has to be worked out for each size of the window
//   enter     optional; it comes into view
//   rest      goes to a moment that makes a good picture, for those who want no motion
//   advance   (seconds) => moves on
//   draw      (stage) => draws this moment
//   caption   () => what is going on right now

import { enzyme } from './enzyme.js';
import { helix } from './helix.js';
import { splicing } from './splicing.js';
import { createStage } from './stage.js';
import { transcription } from './transcription.js';

const SCENES = [transcription, helix, enzyme, splicing];
const REMEMBERED = 'home-scene';

const FRAME_MS = 50;
const CHANGE_SECONDS = 0.7;

const wantsLessMotion = matchMedia('(prefers-reduced-motion: reduce)');

const following = (scene) => SCENES[(SCENES.indexOf(scene) + 1) % SCENES.length];

/**
 * `kind` is "last" for the scene that was there last, "new" for the one after it, or
 * "still" for a picture. `onCaption` hears what is going on, whenever that is something else.
 */
export function createPicture({ kind = 'last', onCaption = () => {} } = {}) {
  const stage = createStage();
  const isStill = () => kind === 'still' || wantsLessMotion.matches;
  let scene = SCENES.find(({ id }) => id === localStorage.getItem(REMEMBERED));
  if (scene && kind === 'new') scene = following(scene);
  scene ??= SCENES[0];
  localStorage.setItem(REMEMBERED, scene.id);
  let changed = 1; // How far it has taken over from the one before
  let caption = null;
  let timer = null;
  let before = 0;

  function setUp() {
    stage.aim(scene.view);
    scene.prepare(stage);
    stage.scatter(scene.words, scene.count);
  }

  function draw() {
    if (!stage.isReady()) return;
    stage.clear();
    scene.draw(stage);
    stage.paint(changed);
    const now = scene.caption();
    if (now !== caption) onCaption((caption = now));
  }

  function resize(width, height, covered) {
    if (!width || !height) return;
    stage.resize(width, height, covered);
    changed = 1;
    setUp();
    draw();
  }

  function tick() {
    const now = performance.now();
    const seconds = Math.min(0.2, (now - before) / 1000);
    before = now;
    changed = Math.min(1, changed + seconds / CHANGE_SECONDS);
    scene.advance(seconds);
    draw();
  }

  /** Runs until `stop`, unless it is only a picture. */
  function start() {
    if (timer || document.hidden) return;
    if (isStill()) {
      scene.rest();
      draw();
      return;
    }
    scene.enter?.();
    before = performance.now();
    timer = setInterval(tick, FRAME_MS);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  /** Goes on to the next scene, one character after the other. */
  function next() {
    scene = following(scene);
    localStorage.setItem(REMEMBERED, scene.id);
    setUp();
    if (isStill()) {
      scene.rest();
      changed = 1;
    } else {
      scene.enter?.();
      changed = 0;
    }
    draw();
  }

  /** After the colors have changed. */
  function repaint() {
    if (!stage.isReady()) return;
    stage.repaint();
    changed = 1;
    draw();
  }

  /** Stops for good. */
  function close() {
    stop();
    stage.close();
  }

  return { element: stage.element, resize, start, stop, next, repaint, close };
}
