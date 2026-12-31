// Things made of characters: the way titles appear, and pictures.

import { dotsPerPixel } from './zoom.js';

const isStill = matchMedia('(prefers-reduced-motion: reduce)');

const FRAME_MS = 28;
const FRAMES = 8;
const BASES = 'ACGT';
const decoding = new WeakMap(); // Element -> its timer

/** Shows a title by reading it out of DNA letters, from left to right. */
export function decode(element, text) {
  clearInterval(decoding.get(element));
  // What a screen reader says, whatever the letters are at the moment.
  element.ariaLabel = text;
  if (isStill.matches || document.hidden) {
    element.textContent = text;
    return;
  }
  let frame = 0;
  const draw = () => {
    frame += 1;
    const read = Math.ceil((frame / FRAMES) * text.length);
    const rest = text.slice(read).replace(/\S/g, () => BASES[Math.floor(Math.random() * 4)]);
    element.textContent = text.slice(0, read) + rest;
    if (frame >= FRAMES) clearInterval(timer);
  };
  const timer = setInterval(draw, FRAME_MS);
  decoding.set(element, timer);
  draw();
}

const RAMP = ' .:-=+*#%@';

/**
 * Draws a picture with characters, each in the color of what it covers. `canvas`
 * has to be on the page, because its size decides how many fit.
 */
export function drawPicture(canvas, image, { columns }) {
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !image.naturalWidth) return;
  const cell = width / columns;
  const lines = Math.round(height / (cell * 1.8));
  const line = height / lines;

  // One pixel for each character. The browser works out the averages.
  const small = new OffscreenCanvas(columns, lines).getContext('2d', { willReadFrequently: true });
  small.imageSmoothingQuality = 'high';
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  const left = (image.naturalWidth - side) / 2;
  const top = (image.naturalHeight - side) / 2;
  small.drawImage(image, left, top, side, side, 0, 0, columns, lines);
  const { data } = small.getImageData(0, 0, columns, lines);

  const dots = dotsPerPixel();
  canvas.width = width * dots;
  canvas.height = height * dots;
  const context = canvas.getContext('2d');
  context.scale(dots, dots);
  context.font = `600 ${cell * 1.62}px ui-monospace, Menlo, monospace`;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  for (let index = 0; index < columns * lines; index += 1) {
    const [r, g, b] = data.subarray(index * 4, index * 4 + 3);
    const light = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    const x = (index % columns) * cell;
    const y = Math.floor(index / columns) * line;
    // A darker shade behind each character keeps the picture recognizable.
    context.fillStyle = `rgb(${r * 0.42} ${g * 0.42} ${b * 0.42})`;
    context.fillRect(x, y, cell + 0.5, line + 0.5);
    const boost = 1.15 + 0.25 * (1 - light);
    context.fillStyle = `rgb(${r * boost + 14} ${g * boost + 14} ${b * boost + 14})`;
    context.fillText(RAMP[Math.min(9, Math.floor(light * 10))], x + cell / 2, y + line / 2);
  }
}
