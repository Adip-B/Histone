// Times as people read and type them.

/** 83 becomes "1:23". */
export function clock(seconds) {
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const rest = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

/** "1:23", "1:02:03" or just seconds, as a number of seconds. Otherwise null. */
export function parseTime(text) {
  if (!/^\d{1,5}(:[0-5]?\d){0,2}$/.test(text.trim())) return null;
  return text.split(':').reduce((total, part) => total * 60 + Number(part), 0);
}
