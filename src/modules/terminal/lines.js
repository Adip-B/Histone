// Lines as a person sees them: text that goes on in the next row because it was too
// long for the window is one line.

/**
 * The line that `row` is part of. `cells` has the place of each letter of `text`, as
 * [row, column, width], so that what is found in the text can be found on the screen.
 */
export function lineAt(buffer, row) {
  let first = row;
  while (first > 0 && buffer.getLine(first)?.isWrapped) first -= 1;
  const cell = buffer.getNullCell();
  const cells = [];
  let text = '';
  let end = first;
  do {
    const line = buffer.getLine(end);
    if (!line) break;
    for (let column = 0; column < line.length; column += 1) {
      line.getCell(column, cell);
      const width = cell.getWidth();
      if (width === 0) continue; // The second half of a wide character
      const letters = cell.getChars() || ' ';
      for (let unit = 0; unit < letters.length; unit += 1) cells.push([end, column, width]);
      text += letters;
    }
    end += 1;
  } while (buffer.getLine(end)?.isWrapped);
  return { first, end, text, cells };
}

/**
 * The same without the places of its letters, which is a lot quicker: { text, end }, with
 * the row after its last one. `row` has to be its first.
 */
export function textAt(buffer, row) {
  let text = '';
  let end = row;
  do {
    text += buffer.getLine(end)?.translateToString(true) ?? '';
    end += 1;
  } while (buffer.getLine(end)?.isWrapped);
  return { text, end };
}
