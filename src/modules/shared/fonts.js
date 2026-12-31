// Fonts whose letters are all equally wide, as everything here sits on a grid.

const KNOWN = [
  'Andale Mono',
  'Cascadia Code',
  'Courier New',
  'Fira Code',
  'Geist Mono',
  'Hack',
  'IBM Plex Mono',
  'Iosevka',
  'JetBrains Mono',
  'Menlo',
  'Monaco',
  'PT Mono',
  'Source Code Pro',
];

let found = null;

/** Those this Mac has. A missing one gives its place to the next, which shows in the width. */
export function installedFonts() {
  if (found) return found;
  const context = document.createElement('canvas').getContext('2d');
  const widthIn = (fonts) => {
    context.font = `40px ${fonts}`;
    return context.measureText('Will it fit? iiiiMMMM').width;
  };
  const isThere = (name) =>
    ['serif', 'sans-serif'].every((next) => widthIn(`'${name}', ${next}`) !== widthIn(next));
  return (found = KNOWN.filter(isThere));
}
