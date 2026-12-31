// What a terminal shows and what has scrolled off its top, as text with colors. Written
// to a new terminal, it looks the same there. Its width may be different: lines that only
// go on in the next row because they were too long are kept as one.

const RESET = '\x1b[0m';

/** Everything up to the row `end`, with a line break at the end. Empty if there is nothing. */
export function takeSnapshot(term, end) {
  const { text, hasText } = drawLines(term, 0, end);
  return hasText ? text : '';
}

/**
 * The lines from the row `from` up to the row `end`. `isWanted` gets each without its
 * colors, and the rows it takes, and says whether it stays.
 */
export function drawLines(term, from, end, isWanted = () => true) {
  const buffer = term.buffer.normal; // Not the one of full-screen programs
  const cell = buffer.getNullCell();
  let text = '';
  let hasText = false;
  let drawn = ''; // The line so far
  let plain = '';
  let first = from;
  for (let row = from; row < end; row += 1) {
    const line = buffer.getLine(row);
    const next = row + 1 < end ? buffer.getLine(row + 1) : null;
    const goesOn = Boolean(next?.isWrapped);
    const width = goesOn ? fullWidth(line, next, cell) : usedWidth(line, cell);
    let style = '';
    for (let column = 0; column < width; column += 1) {
      line.getCell(column, cell);
      if (cell.getWidth() === 0) continue; // The second half of a wide character
      const wanted = styleOf(cell);
      if (wanted !== style) drawn += `\x1b[0${wanted}m`;
      style = wanted;
      const letters = cell.getChars() || ' ';
      plain += letters;
      drawn += letters;
    }
    // Before the line break, or a background would spread over the next line.
    if (style) drawn += RESET;
    if (goesOn) continue;
    if (isWanted(plain, row + 1 - first)) {
      hasText ||= plain.trim() !== '';
      text += `${drawn}\r\n`;
    }
    drawn = plain = '';
    first = row + 1;
  }
  return { text, hasText };
}

/** The row after the last one that isn't empty. */
export function endOf(term) {
  const buffer = term.buffer.normal;
  const cell = buffer.getNullCell();
  let end = buffer.length;
  while (end > 0 && !usedWidth(buffer.getLine(end - 1), cell)) end -= 1;
  return end;
}

/**
 * The row where the shell's prompt begins: at `marker`, if the shell has said so and that
 * place is still there. Otherwise it is the line with the cursor.
 */
export function promptOf(term, marker) {
  const buffer = term.buffer.normal;
  const row = buffer.baseY + buffer.cursorY;
  if (marker && marker.line >= 0 && marker.line <= row) return marker.line;
  return startOf(buffer, row);
}

/**
 * Where the cursor is, seen from the line at `marker`, where the shell began to wait for
 * a command: 0 if it still waits there, more if a program in the background has printed
 * something below that, and less if that line is gone, as after clearing the screen.
 */
export function linesBelow(term, marker) {
  const buffer = term.buffer.normal;
  if (!marker) return 0;
  if (marker.line < 0) return -1;
  return startOf(buffer, buffer.baseY + buffer.cursorY) - startOf(buffer, marker.line);
}

/** The first row of a line that may go on over several. */
export function startOf(buffer, row) {
  while (row > 0 && buffer.getLine(row)?.isWrapped) row -= 1;
  return row;
}

/** Without the empty rest of the line. */
function usedWidth(line, cell) {
  let width = line.length;
  while (width > 0) {
    line.getCell(width - 1, cell);
    if (cell.getWidth() === 0 || cell.getChars().trim() || isPainted(cell)) break;
    width -= 1;
  }
  return width;
}

/** A wide character that didn't fit leaves a gap at the end, which comes back by itself. */
function fullWidth(line, next, cell) {
  const isWide = next.getCell(0, cell)?.getWidth() === 2;
  const isEmpty = !line.getCell(line.length - 1, cell)?.getChars() && cell.getWidth() === 1;
  return line.length - (isWide && isEmpty ? 1 : 0);
}

/** Whether a space can be seen there. */
function isPainted(cell) {
  return (
    !cell.isBgDefault() ||
    Boolean(cell.isInverse() || cell.isUnderline() || cell.isStrikethrough() || cell.isOverline())
  );
}

/** The numbers after the 0 in the escape sequence that sets its colors. */
function styleOf(cell) {
  if (cell.isAttributeDefault()) return '';
  let style = '';
  if (cell.isBold()) style += ';1';
  if (cell.isDim()) style += ';2';
  if (cell.isItalic()) style += ';3';
  if (cell.isUnderline()) style += ';4';
  if (cell.isBlink()) style += ';5';
  if (cell.isInverse()) style += ';7';
  if (cell.isInvisible()) style += ';8';
  if (cell.isStrikethrough()) style += ';9';
  if (cell.isOverline()) style += ';53';
  if (!cell.isFgDefault()) style += colorOf(cell.getFgColor(), cell.isFgRGB(), 30);
  if (!cell.isBgDefault()) style += colorOf(cell.getBgColor(), cell.isBgRGB(), 40);
  return style;
}

/** `first` is the number of black: 30 for text, 40 for the background. */
function colorOf(color, isRgb, first) {
  if (isRgb) return `;${first + 8};2;${color >> 16};${(color >> 8) & 255};${color & 255}`;
  if (color < 8) return `;${first + color}`;
  if (color < 16) return `;${first + 60 + color - 8}`;
  return `;${first + 8};5;${color}`;
}
