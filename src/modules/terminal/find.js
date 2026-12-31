// The bar that finds text in the terminal in front. It starts with the latest place and
// goes up from there, because what one looks for has usually just scrolled away.

import { ICONS } from '../shared/icons.js';
import { lineAt } from './lines.js';

/** Rows at the top that the bar may cover. */
const COVERED = 2;

const TEMPLATE = `
  <input class="find-field" type="text" aria-label="Find" placeholder="Find" spellcheck="false" autocomplete="off" />
  <span class="find-count" role="status"></span>
  <button class="terminal-button" type="button" aria-label="Previous" title="Previous (↩)">${ICONS.up}</button>
  <button class="terminal-button" type="button" aria-label="Next" title="Next (⇧↩)">${ICONS.down}</button>
  <button class="terminal-button" type="button" aria-label="Close" title="Close (esc)">${ICONS.close}</button>
`;

/** Every place `wanted` is at, from the top, in capitals or not: { row, column, length }. */
export function findAll(term, wanted) {
  const buffer = term.buffer.active;
  const needle = wanted.toLowerCase();
  const places = [];
  if (!needle) return places;
  for (let row = 0; row < buffer.length; ) {
    const { text, cells, end } = lineAt(buffer, row);
    const lower = text.toLowerCase();
    // A few letters change their length with their case. Then only the exact text counts.
    const [hay, straw] = lower.length === text.length ? [lower, needle] : [text, wanted];
    for (let at = hay.indexOf(straw); at >= 0; at = hay.indexOf(straw, at + straw.length)) {
      const [startRow, column] = cells[at];
      const [endRow, endColumn, width] = cells[at + straw.length - 1];
      const length = (endRow - startRow) * term.cols + endColumn + width - column;
      places.push({ row: startRow, column, length });
    }
    row = Math.max(end, row + 1);
  }
  return places;
}

/** `getTerm` gives the terminal to look in, `onClose` is told when the bar has gone. */
export function createFinder(container, { getTerm, onClose }) {
  const bar = document.createElement('div');
  bar.className = 'find';
  bar.hidden = true;
  bar.role = 'search';
  bar.innerHTML = TEMPLATE;
  container.append(bar);
  const [field, count, up, down, close] = bar.children;
  let place = null; // The one that is shown

  function open() {
    bar.hidden = false;
    field.focus();
    field.select();
    look();
  }

  function shut({ refocus = true } = {}) {
    if (bar.hidden) return;
    bar.hidden = true;
    place = null;
    if (refocus) onClose();
  }

  /** From the end of the text, for something new. */
  function look() {
    place = null;
    step(-1);
  }

  /** Up with -1, down with 1, and around at the ends. */
  function step(by) {
    const term = getTerm();
    if (!term) return;
    // Again each time, as there may be more text by now.
    const places = findAll(term, field.value);
    const isEmpty = !field.value;
    up.disabled = down.disabled = !places.length;
    if (!places.length) {
      place = null;
      term.clearSelection();
      count.textContent = isEmpty ? '' : 'Not found';
      return;
    }
    const isAfter = ({ row, column }) =>
      row > place.row || (row === place.row && column > place.column);
    const isBefore = ({ row, column }) =>
      row < place.row || (row === place.row && column < place.column);
    let index;
    if (by < 0) index = place ? places.findLastIndex(isBefore) : places.length - 1;
    else index = place ? places.findIndex(isAfter) : 0;
    if (index < 0) index = by < 0 ? places.length - 1 : 0;
    place = places[index];
    count.textContent = `${index + 1} of ${places.length}`;
    show(term, place);
  }

  function show(term, { row, column, length }) {
    term.select(column, row, length);
    const { viewportY } = term.buffer.active;
    if (row < viewportY + COVERED || row >= viewportY + term.rows) {
      term.scrollToLine(Math.max(0, row - Math.floor(term.rows / 2)));
    }
  }

  field.addEventListener('input', look);
  up.addEventListener('click', () => step(-1));
  down.addEventListener('click', () => step(1));
  close.addEventListener('click', () => shut());
  bar.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') shut();
    else if (event.key === 'Enter' && event.target === field) step(event.shiftKey ? 1 : -1);
    else return;
    event.preventDefault();
  });

  return { open, close: shut };
}
