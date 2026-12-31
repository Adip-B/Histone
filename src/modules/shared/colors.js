// The colors in tokens.css, for what isn't drawn by CSS.

const context = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext(
  '2d',
  { willReadFrequently: true },
);

/** Red, green, blue and opacity, each from 0 to 255, of a color such as "--text". */
export function readColor(name) {
  // An element's own color comes with all variables and sums worked out.
  const probe = document.createElement('i');
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  context.clearRect(0, 0, 1, 1);
  context.fillStyle = getComputedStyle(probe).color;
  probe.remove();
  context.fillRect(0, 0, 1, 1);
  return [...context.getImageData(0, 0, 1, 1).data];
}

export const toHex = (channels) =>
  `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
