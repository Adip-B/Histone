// How fast a network is.

/** Such as ["3.4", "MB/s"]. Networks count in units of 1000. */
export function describeRate(rate) {
  if (rate < 999_500) return [String(Math.round(rate / 1e3)), 'KB/s'];
  if (rate < 999.5e6) return [(rate / 1e6).toFixed(rate < 99.5e6 ? 1 : 0), 'MB/s'];
  return [(rate / 1e9).toFixed(2), 'GB/s'];
}
