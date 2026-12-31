// What makes the log of a server easier to read: failed requests stand out, and those
// answered with "304 Not Modified" can be left out.

import { createTerminal, write } from './engine.js';
import { textAt } from './lines.js';
import { isError, isNotModified } from './requests.js';
import { drawLines, endOf, startOf } from './snapshot.js';

/** So long, output is collected before the log is drawn again. */
const REDRAW_MS = 50;

/** How many lines there are of both kinds. */
export function countRequests(term) {
  const buffer = term.buffer.normal;
  const end = buffer.baseY + buffer.cursorY;
  const counts = { errors: 0, notModified: 0 };
  for (let row = 0; row <= end; ) {
    const line = textAt(buffer, row);
    if (isError(line.text)) counts.errors += 1;
    else if (isNotModified(line.text)) counts.notModified += 1;
    row = line.end;
  }
  return counts;
}

/** Marks behind the lines about failed requests. */
export class ErrorMarks {
  #term;
  #marks = [];
  #seen = null; // At the first line that wasn't complete the last time

  constructor(term) {
    this.#term = term;
  }

  /** Looks at what is new, or at everything from the row `from` on. */
  update(from = this.#seen?.line ?? 0) {
    const term = this.#term;
    const buffer = term.buffer.normal;
    const cursor = buffer.baseY + buffer.cursorY;
    const start = Math.max(0, from);
    this.#marks = this.#marks.filter((mark) => {
      if (mark.marker.line >= start) mark.dispose();
      return !mark.isDisposed;
    });
    let row = start;
    let last = start;
    while (row <= cursor) {
      const { text, end } = textAt(buffer, row);
      if (isError(text)) this.#add(term.registerMarker(row - cursor), end - row);
      [last, row] = [row, end];
    }
    this.#seen?.dispose();
    this.#seen = term.registerMarker(last - cursor);
  }

  #add(marker, height) {
    const mark = marker && this.#term.registerDecoration({ marker, width: this.#term.cols, height });
    if (!mark) return;
    mark.onRender((element) => element.classList.add('failed-request'));
    this.#marks.push(mark);
  }

  clear() {
    for (const mark of this.#marks) mark.dispose();
    this.#marks = [];
    this.#seen?.dispose();
    this.#seen = null;
  }
}

/**
 * A second terminal in front of the first, with the same lines but those answered with
 * 304. The first one still has all of them, so they are back as soon as this one goes.
 *
 * What has left the first one's screen doesn't change any more, so it is only written
 * once. What is on its screen is drawn again after every change.
 */
export class LogView {
  hidden = 0; // Lines that are left out
  isDrawn = false; // At least once

  #source;
  #marks = null;
  #kept = null; // In the first terminal: where what may still change begins
  #tail = null; // The same place here
  #hiddenAbove = 0;
  #modes = '';
  #timer = null;
  #isDrawing = false;
  #isLate = false;
  #changed;

  /** `changed` is called after every drawing. */
  constructor(source, parent, options, changed) {
    this.#source = source;
    this.#changed = changed;
    this.element = document.createElement('div');
    this.element.className = 'terminal-log';
    parent.append(this.element);
    this.term = createTerminal({ ...options, cols: source.cols, rows: source.rows });
    this.term.open(this.element);
  }

  markErrors(isWanted) {
    if (isWanted === Boolean(this.#marks)) return;
    this.#marks?.clear();
    this.#marks = isWanted ? new ErrorMarks(this.term) : null;
    this.#marks?.update();
  }

  /** The first terminal has changed. */
  update() {
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      this.#draw();
    }, REDRAW_MS);
  }

  async #draw() {
    if (this.#isDrawing) {
      this.#isLate = true;
      return;
    }
    this.#isDrawing = true;
    do {
      this.#isLate = false;
      await this.#drawOnce();
    } while (this.#isLate && this.#source);
    this.#isDrawing = false;
  }

  async #drawOnce() {
    const { term } = this;
    const source = this.#source;
    if (!source) return;
    const buffer = source.buffer.normal;
    const offset = (this.#tail?.line ?? -1) - term.buffer.normal.baseY;
    const isSameSize = term.cols === source.cols && term.rows === source.rows;
    let text = '';
    let erase = '';
    if (isSameSize && this.#tail && offset >= 0 && this.#kept?.line >= 0) {
      erase = `\x1b[${offset + 1};1H\x1b[J`;
    } else {
      this.#marks?.clear();
      term.reset();
      if (!isSameSize) term.resize(source.cols, source.rows);
      this.#kept?.dispose();
      this.#kept = null;
      this.#hiddenAbove = 0;
      this.#modes = '';
    }

    const cursor = buffer.baseY + buffer.cursorY;
    const from = this.#kept?.line ?? 0;
    const border = startOf(buffer, buffer.baseY);
    text += drawLines(source, from, border, (line) => {
      const isHidden = isNotModified(line);
      if (isHidden) this.#hiddenAbove += 1;
      return !isHidden;
    }).text;
    this.#kept?.dispose();
    this.#kept = source.registerMarker(border - cursor);

    let hidden = 0;
    let row = border;
    let above = 0; // Rows between the border and the cursor that stay
    const tail = drawLines(source, border, Math.max(cursor + 1, endOf(source)), (line, rows) => {
      const isHidden = isNotModified(line) && row + rows <= cursor;
      if (isHidden) hidden += 1;
      else if (row + rows <= cursor) above += rows;
      else if (row <= cursor) above += cursor - row;
      row += rows;
      return !isHidden;
    }).text.replace(/\r\n$/, '');
    const { cursorX } = buffer;
    const modes = modesOf(source);

    let first = null; // Where the new text begins
    term.write(erase, () => {
      first = term.registerMarker(0);
    });
    await write(term, text);
    if (!this.#source) return;
    this.#tail?.dispose();
    this.#tail = term.registerMarker(0);
    await write(term, tail + (modes === this.#modes ? '' : modes));
    if (!this.#source) return;
    this.#modes = modes;
    const line = this.#tail.line - term.buffer.normal.baseY + above + 1;
    await write(term, `\x1b[${Math.max(1, line)};${cursorX + 1}H`);
    if (!this.#source) return;
    this.#marks?.update(first.line);
    first.dispose();
    this.hidden = this.#hiddenAbove + hidden;
    this.isDrawn = true;
    this.#changed();
  }

  dispose() {
    clearTimeout(this.#timer);
    this.#source = null;
    this.#kept?.dispose();
    this.#marks?.clear();
    this.term.dispose();
    this.element.remove();
  }
}

/** Which keys are sent depends on what the program has asked the first terminal for. */
function modesOf({ modes }) {
  const set = (number, isOn) => `\x1b[?${number}${isOn ? 'h' : 'l'}`;
  return set(1, modes.applicationCursorKeysMode) + set(2004, modes.bracketedPasteMode);
}
