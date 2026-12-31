// xterm.js, set up the way every terminal here needs it.

export const SCROLLBACK_LINES = 2000;

/** `options` has the look and the theme. */
export function createTerminal(options) {
  return new window.Terminal({
    ...options,
    lineHeight: 1.15,
    // Rescues text a program prints in nearly the background's color, such as white on a
    // light background.
    minimumContrastRatio: 3,
    scrollback: SCROLLBACK_LINES,
    // For marks on lines, which xterm still counts as new.
    allowProposedApi: true,
  });
}

/** Resolves once `text` and everything before it is on the screen. */
export function write(term, text) {
  return new Promise((resolve) => term.write(text, resolve));
}
