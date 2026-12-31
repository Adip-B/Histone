// Web addresses in a terminal. They open with ⌘ held, so that a click still only clicks.

import { lineAt } from './lines.js';

const LINK =
  /\bhttps?:\/\/[^\s"'<>`{}|\\^]+|(?<![\w.:/@-])(?:localhost|127\.0\.0\.1):\d{2,5}\b(?:\/[^\s"'<>`{}|\\^]*)?/gi;

const PAIRS = { ')': '(', ']': '[' };

/** The addresses in a text: where they are, and what to open. */
export function linksIn(text) {
  return [...text.matchAll(LINK)].map(({ 0: found, index }) => {
    const address = withoutEnd(found);
    return { index, length: address.length, url: toOpen(address) };
  });
}

/** Leaves out what belongs to the sentence around it, such as a full stop. */
function withoutEnd(address) {
  for (;;) {
    const last = address.at(-1);
    const opening = PAIRS[last];
    const count = (letter) => address.split(letter).length;
    if (!/[.,;:!?*]/.test(last) && !(opening && count(last) > count(opening))) return address;
    address = address.slice(0, -1);
  }
}

/** Servers that listen everywhere say so with an address that isn't one to go to. */
function toOpen(address) {
  const url = /^https?:/i.test(address) ? address : `http://${address}`;
  return url.replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])(?=[:/]|$)/i, '$1localhost');
}

/** What xterm asks for links. `hover` gets the address below the pointer, or nothing. */
export function createLinkProvider(term, { hover, open }) {
  return {
    provideLinks(number, callback) {
      const { text, cells } = lineAt(term.buffer.active, number - 1);
      const links = linksIn(text).map(({ index, length, url }) => {
        const [startRow, startColumn] = cells[index];
        const [endRow, endColumn, width] = cells[index + length - 1];
        return {
          text: url,
          range: {
            start: { x: startColumn + 1, y: startRow + 1 },
            end: { x: endColumn + width, y: endRow + 1 },
          },
          activate: (event) => event.metaKey && open(url),
          hover: () => hover(url),
          leave: () => hover(''),
        };
      });
      callback(links.length ? links : undefined);
    },
  };
}
