// The bar that finds text in the terminal in front. It starts with the latest place and
// goes up from there, because what one looks for has usually just scrolled away. Beside
// it are the two filters for the logs of servers, see filters.js.

import { ICONS } from '../shared/icons.js';
import { lineAt } from './lines.js';

/** Rows at the top that the bar may cover. */
const COVERED = 2;
/** While something keeps printing, requests and places are counted this often. */
const REFRESH_MS = 400;

const TEMPLATE = `
  <input class="find-field" type="text" aria-label="Find" placeholder="Find" spellcheck="false" autocomplete="off" />
  <span class="find-count" role="status"></span>
  <button class="terminal-button" type="button" aria-label="Previous" title="Previous (↩)">${ICONS.up}</button>
  <button class="terminal-button" type="button" aria-label="Next" title="Next (⇧↩)">${ICONS.down}</button>
  <span class="find-toggles">
    <button type="button" data-setting="hideNotModified" data-counted="notModified" title="Hide requests answered with 304, Not Modified">hide 304<span class="count"></span></button>
    <button type="button" data-setting="markErrors" data-counted="errors" title="Highlight requests that failed, answered with 4xx or 5xx">mark 4xx/5xx<span class="count"></span></button>
  </span>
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

/**
 *   getShell  () => the shell to look in
 *   onToggle  (setting, isOn) => void, for the buttons about the logs of servers
 *   onClose   told when the bar has gone
 */
export function createFinder({ getShell, onToggle, onClose }) {
  const bar = document.createElement('div');
  bar.className = 'find';
  bar.hidden = true;
  bar.role = 'search';
  bar.innerHTML = TEMPLATE;
  const [field, count, up, down, , close] = bar.children;
  const toggles = [...bar.querySelectorAll('[data-setting]')];
  let place = null; // The one that is shown
  let searched = null; // The terminal it is in

  const getTerm = () => getShell()?.shown;

  function open() {
    const shell = getShell();
    if (!shell) return;
    shell.element.append(bar);
    bar.hidden = false;
    drawToggles();
    field.focus();
    field.select();
    look();
  }

  function shut({ refocus = true } = {}) {
    if (bar.hidden) return;
    bar.hidden = true;
    bar.remove();
    place = searched = null;
    if (refocus) onClose();
  }

  let timer = null;

  /** There is more text, or the settings have changed. */
  function refresh() {
    if (bar.hidden) return;
    timer ??= setTimeout(() => {
      timer = null;
      drawToggles();
      recount();
    }, REFRESH_MS);
  }

  function drawToggles() {
    const shell = getShell();
    if (bar.hidden || !shell) return;
    const { counts } = shell;
    for (const button of toggles) {
      const { setting, counted } = button.dataset;
      const isOn = document.documentElement.dataset[setting] === 'true';
      button.ariaPressed = String(isOn);
      button.querySelector('.count').textContent = counts[counted] || '';
    }
  }

  for (const button of toggles) {
    button.addEventListener('click', () => {
      const { setting } = button.dataset;
      onToggle(setting, document.documentElement.dataset[setting] !== 'true');
      drawToggles();
    });
  }

  /** The same for the places. The one that is shown stays, however many come after it. */
  function recount() {
    const shell = getShell();
    if (bar.hidden || !field.value || !shell?.isDrawn) return;
    const places = findAll(shell.shown, field.value);
    // With other lines left out, the text is in another terminal.
    if (shell.shown !== searched || (!place && places.length)) return look();
    const index = places.findIndex(({ row, column }) => row === place?.row && column === place.column);
    if (index >= 0) count.textContent = `${index + 1} of ${places.length}`;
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
    searched = term;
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

  // The buttons leave the keyboard to the field.
  bar.addEventListener('mousedown', (event) => {
    if (event.target !== field) event.preventDefault();
  });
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

  return { open, close: shut, refresh };
}
