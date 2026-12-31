// Points and directions in space, as [x, y, z].

export const TURN = Math.PI * 2;

export const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value));

/** From 0 to 1 with a soft start and end. */
export const ease = (part) => {
  const within = clamp(part);
  return within * within * (3 - 2 * within);
};

/** How far `time` is between two moments, with a soft start and end. */
export const during = (time, from, to) => ease((time - from) / (to - from));

export const add = (a, b, times = 1) => [a[0] + b[0] * times, a[1] + b[1] * times, a[2] + b[2] * times];
export const mix = (a, b, part) => a.map((value, axis) => value + (b[axis] - value) * part);
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

export const toLength = (a, length = 1) => {
  const factor = length / (Math.hypot(a[0], a[1], a[2]) || 1);
  return [a[0] * factor, a[1] * factor, a[2] * factor];
};

/** `a` without the part of it that points along `along`. */
export const across = (a, along) => toLength(add(a, along, -dot(a, along)));

/** Turns around y, then around x, then around z. */
export function rotation({ yaw = 0, pitch = 0, roll = 0 }) {
  const [sy, cy, sp, cp, sr, cr] = [yaw, pitch, roll].flatMap((angle) => [Math.sin(angle), Math.cos(angle)]);
  return ([x, y, z]) => {
    const [x1, z1] = [x * cy + z * sy, -x * sy + z * cy];
    const [y2, z2] = [y * cp - z1 * sp, y * sp + z1 * cp];
    return [x1 * cr - y2 * sr, x1 * sr + y2 * cr, z2];
  };
}
