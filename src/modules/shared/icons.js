// The app's icons, drawn the way characters are: straight strokes of one width that
// stop short of the corners, like "-" and "|" next to each other, and square dots.
//
// 16 x 16, in currentColor. To add one, keep strokes on quarter pixels (.25 or .75),
// so that they stay sharp.

/** `strokes` and `solid` are SVG paths. */
const icon = (strokes, solid = '') =>
  `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true">${strokes && `<path d="${strokes}"/>`}${
    solid && `<path class="solid" d="${solid}"/>`
  }</svg>`;

export const ICONS = {
  // Modules
  home: icon('m2.25 7.75 5.75-5 5.75 5M3.75 9.25v3M12.25 9.25v3M5 13.25h6', 'M7 8.75h2v2.5H7z'),
  nowPlaying: icon('M6.25 4v8M7.5 3.25h5M13.75 4v6', 'M3 11h2.5v3H3zM10.5 9H13v3h-2.5z'),
  terminal: icon('m2.75 3.75 4.25 4.25-4.25 4.25M8.5 12.25h5'),
  system: icon('M2.75 14V9.5M6.25 14V5M9.75 14V8M13.25 14V2'),
  networkProbe: icon('M4.5 2.75h7M2.75 4v4.5M13.25 4v4.5M3.75 10.5 8 13.75l4.25-3.25', 'M7 6.5h2v2H7z'),
  settings: icon('M2 4.75h5.5M12.5 4.75H14M2 11.25h1.5M8.5 11.25H14', 'M8.75 3h2.5v3.5h-2.5zM4.75 9.5h2.5V13h-2.5z'),

  // Playback
  play: icon('', 'M4.5 2.5 13 8l-8.5 5.5z'),
  pause: icon('', 'M4 3h2.5v10H4zM9.5 3H12v10H9.5z'),
  previous: icon('', 'M13 3v10L6 8zM3 3h1.5v10H3z'),
  next: icon('', 'M3 3v10l7-5zM11.5 3H13v10h-1.5z'),

  speaker: icon('M11.25 6v4M13.75 4v8', 'M2 6h3v4H2zM6 5.75 9 3.5v9l-3-2.25z'),
  jump: icon('M2 8h7.5M6.5 4.5 10 8l-3.5 3.5M13.25 3v10'),
  lyrics: icon('M2 3.75h9M2 8h12M2 12.25h6'),

  // Terminal
  ports: icon('M5.25 2v3M10.75 2v3M3 6.25h10M4.25 7.5V10M11.75 7.5V10M5.5 11.25h5M8 12.5V15'),
  workspaces: icon('M3.5 2.75h9M3.5 13.25h9M2.25 4v8M13.75 4v8M3.5 6.25h9M6.75 7.5V12'),
  split: icon('M3.5 2.75h9M3.5 13.25h9M2.25 4v8M13.75 4v8M8 4v8'),
  open: icon('M6.5 3.75H4.25M2.75 5v7M4 13.25h7M12.25 12V9.5M9 2.75h3.25M13.25 3.75V7M11.75 4.25 7.25 8.75'),
  restart: icon('M13.25 8.25v3.25M12 12.75H4M2.75 11.5v-7M4 3.25h7.25M9.25 1l2.25 2.25L9.25 5.5'),
  stop: icon('', 'M4.5 4.5h7v7h-7z'),
  trash: icon('M2.5 4.25h11M6 2.25h4M4.25 6v6.5M11.75 6v6.5M5.5 13.75h5M8 6.5v5'),

  // Everywhere
  plus: icon('M8 3v10M3 8h10'),
  close: icon('m4 4 8 8M12 4l-8 8'),
  up: icon('m3.5 10 4.5-4.5L12.5 10'),
  down: icon('m3.5 6 4.5 4.5L12.5 6'),
  back: icon('M10 3.5 5.5 8l4.5 4.5'),
  handle: icon('', 'M5 3h2v2H5zM9 3h2v2H9zM5 7h2v2H5zM9 7h2v2H9zM5 11h2v2H5zM9 11h2v2H9z'),
  good: icon('m2.75 8.5 3.25 3.25 7.25-7.5'),
  bad: icon('M8 2.5V10', 'M7 11.5h2v2H7z'),
  unknown: icon('M4 8h8'),
};
