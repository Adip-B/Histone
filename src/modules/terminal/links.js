// Web addresses and files in a terminal. They open with ⌘ held, so that a click still
// only clicks.

import { filesIn } from './files.js';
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

/**
 * What xterm asks for links: web addresses, and files that are really there. A link is
 * { url } or { path, line, column }.
 *
 *   find    (names) => where these files are, or null for each that isn't there
 *   hover   gets what is below the pointer, in words, or nothing
 *   open    gets the link that was clicked
 */
export function createLinkProvider(term, { find, hover, open }) {
  async function filesOf(text, links) {
    const files = filesIn(text).filter(({ index, length }) =>
      links.every((link) => index >= link.index + link.length || link.index >= index + length),
    );
    if (!files.length) return [];
    const paths = await find(files.map(({ name }) => name)).catch(() => []);
    return files.map((file, at) => ({ ...file, path: paths[at] })).filter(({ path }) => path);
  }

  return {
    async provideLinks(number, callback) {
      const { text, cells } = lineAt(term.buffer.active, number - 1);
      const urls = linksIn(text);
      const found = [...urls, ...(await filesOf(text, urls))].map((link) => {
        const { index, length, url, path } = link;
        const [startRow, startColumn] = cells[index];
        const [endRow, endColumn, width] = cells[index + length - 1];
        const name = url ?? `${path.replace(/^\/Users\/[^/]+/, '~')}${link.line ? `:${link.line}` : ''}`;
        return {
          text: name,
          range: {
            start: { x: startColumn + 1, y: startRow + 1 },
            end: { x: endColumn + width, y: endRow + 1 },
          },
          activate: (event) => event.metaKey && open(link),
          hover: () => hover(name),
          leave: () => hover(''),
        };
      });
      callback(found.length ? found : undefined);
    },
  };
}
