import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { endOf, linesBelow, promptOf, takeSnapshot } from '../src/modules/terminal/snapshot.js';

const { Terminal } = createRequire(import.meta.url)('../src/vendor/xterm/xterm.js');

async function show(text, { cols = 20, rows = 6, scrollback = 50 } = {}) {
  const term = new Terminal({ cols, rows, scrollback });
  await new Promise((resolve) => term.write(text, resolve));
  return term;
}

/** Every cell that can be seen, with all its colors. */
function cellsOf(term) {
  const buffer = term.buffer.normal;
  return Array.from({ length: endOf(term) }, (_, row) => {
    const line = buffer.getLine(row);
    const cells = Array.from({ length: line.length }, (_, column) => {
      const cell = line.getCell(column);
      const flags = ['Bold', 'Dim', 'Italic', 'Underline', 'Blink', 'Inverse', 'Invisible', 'Strikethrough', 'Overline'];
      return [
        cell.getChars() || (cell.getWidth() ? ' ' : ''),
        cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor(),
        flags.filter((flag) => cell[`is${flag}`]()).join(),
      ].join(' ');
    });
    return [line.isWrapped, ...cells];
  });
}

const textOf = (term) =>
  Array.from({ length: endOf(term) }, (_, row) => term.buffer.normal.getLine(row).translateToString(true));

async function comesBack(text, size) {
  const term = await show(text, size);
  const again = await show(takeSnapshot(term, endOf(term)), size);
  assert.deepEqual(cellsOf(again), cellsOf(term));
  assert.equal(again.buffer.normal.cursorX, 0);
}

test('colors and styles come back', async () => {
  await comesBack('\x1b[31mred \x1b[1;92mgreen\x1b[0m \x1b[38;5;208morange \x1b[48;2;10;20;30mrgb\x1b[0m\r\nplain');
  await comesBack('\x1b[2mdim \x1b[0;3mitalic \x1b[0;4mline \x1b[0;7minverse\r\n\x1b[0;9mgone\x1b[0;53mover');
  await comesBack('\x1b[44m\x1b[K blue to the edge\x1b[0m\r\n\r\nafter an empty line\r\n');
});

test('long lines and wide characters come back', async () => {
  await comesBack(`${'x'.repeat(47)}\r\nshort`);
  await comesBack('1234567890123456789漢字 🎵 café e\u0301\r\nend');
  await comesBack(`gap\x1b[10Cafter it\r\n${' '.repeat(18)}ab wraps`);
});

test('what scrolled off the top comes back, as far as it is kept', async () => {
  const lines = Array.from({ length: 80 }, (_, index) => `\x1b[3${index % 8}mline ${index}\x1b[0m`);
  const size = { rows: 6, scrollback: 30 };
  const term = await show(lines.join('\r\n'), size);
  const again = await show(takeSnapshot(term, endOf(term)), size);
  assert.equal(textOf(again).length, 35); // The new prompt takes the place of one
  assert.deepEqual(cellsOf(again), cellsOf(term).slice(1));
});

test('long lines fit a terminal of another width', async () => {
  const term = await show('one two three four five six\r\nend');
  const wide = await show(takeSnapshot(term, endOf(term)), { cols: 40 });
  assert.deepEqual(textOf(wide), ['one two three four five six', 'end']);
});

test('the last prompt is left out', async () => {
  // With a mark, all of a prompt with two lines. Without, the line with the cursor.
  const term = await show('$ ls\r\nfile\r\n');
  const marker = term.registerMarker(0);
  await new Promise((resolve) => term.write('~/folder\r\n$ half a command that is long', resolve));
  assert.equal(promptOf(term, marker), 2);
  assert.equal(promptOf(term, null), 3);
  assert.equal(takeSnapshot(term, 2), '$ ls\r\nfile\r\n');
  marker.dispose();
  assert.equal(promptOf(term, marker), 3);
});

test('what a program in the background prints below the prompt is noticed', async () => {
  const term = await show('$ server &\r\n~/folder\r\n$ ');
  const write = (text) => new Promise((resolve) => term.write(text, resolve));
  const waiting = term.registerMarker(0);
  assert.equal(linesBelow(term, waiting), 0);
  await write('typed, and too long for one row');
  assert.equal(linesBelow(term, waiting), 0);
  await write('\r\nGET /\r\nGET /\r\n');
  assert.equal(linesBelow(term, waiting), 4);
  assert.match(takeSnapshot(term, endOf(term)), /typed, and too long for one row\r\nGET \/\r\nGET \/\r\n$/);

  await write('\x1b[H\x1b[2J$ ');
  assert.ok(linesBelow(term, waiting) < 0);
  assert.equal(linesBelow(term, null), 0);
});

test('an empty screen is nothing to keep', async () => {
  assert.equal(takeSnapshot(await show('\r\n\r\n   '), 3), '');
  const prompt = await show('$ ');
  assert.equal(takeSnapshot(prompt, promptOf(prompt, null)), '');
});

test('a full-screen program leaves what was there before it', async () => {
  const term = await show('$ vim\r\n\x1b[?1049h\x1b[Hall of the screen');
  assert.equal(takeSnapshot(term, endOf(term)), '$ vim\r\n');
});
