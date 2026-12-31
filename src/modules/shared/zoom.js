// Sizes that can be changed in steps, in percent: of the Terminal's text and of the whole
// interface. The backend accepts the same ranges.

export const NORMAL = 100;
const STEP = 10;
const RANGES = {
  terminalZoom: [70, 200],
  interfaceZoom: [90, 150],
};

/** So many steps larger, or smaller if negative. */
export function zoomBy(key, zoom, steps) {
  const [least, most] = RANGES[key];
  return Math.min(most, Math.max(least, zoom + steps * STEP));
}

/** The steps that Cmd with +, - or 0 asks for: a number, "normal", or nothing. */
export function stepsOf({ key }) {
  // On many keyboards, + is only there with Shift, and = is on the same key.
  if (key === '+' || key === '=') return 1;
  if (key === '-') return -1;
  return key === '0' ? 'normal' : null;
}

/** The size after that. */
export const zoomAfter = (key, zoom, steps) => (steps === 'normal' ? NORMAL : zoomBy(key, zoom, steps));

/**
 * How many dots of the screen there are to a pixel of the page. WebKit leaves the size of
 * the interface out of `devicePixelRatio`.
 */
export const dotsPerPixel = () =>
  devicePixelRatio * (Number(document.documentElement.dataset.interfaceZoom ?? NORMAL) / 100);
