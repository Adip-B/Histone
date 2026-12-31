// The size of the Terminal's text, in percent. The backend accepts the same range.

export const NORMAL = 100;
export const LEAST = 70;
export const MOST = 200;
const STEP = 10;

/** So many steps larger, or smaller if negative. */
export function zoomBy(zoom, steps) {
  return Math.min(MOST, Math.max(LEAST, zoom + steps * STEP));
}
