// How long a command took, at the right end of its line.

/** Stays with the line of `marker`, and goes when that does. */
export function addBadge(term, marker, { text, isBad }) {
  const width = text.length + 2;
  // Without a distance, xterm puts it on the left after all.
  const badge = term.registerDecoration({ marker, anchor: 'right', x: 1, width, layer: 'top' });
  badge?.onRender((element) => {
    element.classList.add('duration');
    element.classList.toggle('is-bad', isBad);
    if (element.textContent !== text) element.textContent = text;
    // A long command or a prompt on the right may need the room.
    element.style.visibility = hasRoom(term, marker.line, width) ? '' : 'hidden';
  });
}

function hasRoom({ buffer, cols }, row, width) {
  const line = buffer.normal.getLine(row);
  return cols > width * 2 && !line?.translateToString(false, cols - width - 2, cols).trim();
}
