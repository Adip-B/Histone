import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { Terminal } = createRequire(import.meta.url)('../src/vendor/xterm/xterm.js');

// As much of a page as the filter needs.
Terminal.prototype.open = () => {};
globalThis.window = { Terminal };
globalThis.document = { createElement: () => ({ remove() {} }) };
const { countRequests, LogView } = await import('../src/modules/terminal/filters.js');

const write = (term, text) => new Promise((resolve) => term.write(text, resolve));
const request = (number, status) => `"GET /${number} HTTP/1.1" ${status} -\r\n`;

/** The lines, without the empty ones at the end, and where the cursor is. */
function look(term) {
  const { normal } = term.buffer;
  const lines = Array.from({ length: normal.length }, (_, row) => normal.getLine(row).translateToString(true));
  while (lines.at(-1) === '') lines.pop();
  return { lines, cursor: [normal.baseY + normal.cursorY, normal.cursorX] };
}

async function open(rows = 5, cols = 40) {
  const term = new Terminal({ cols, rows, scrollback: 2000, allowProposedApi: true });
  let drawn;
  const view = new LogView(term, { append() {} }, {}, () => drawn?.());
  const update = () => {
    const done = new Promise((resolve) => { drawn = resolve; });
    view.update();
    return done;
  };
  return { term, view, update };
}

test('leaves out 304 and keeps the rest in place, also while more comes in', async () => {
  const { term, view, update } = await open();
  let expected = [];
  for (let number = 0; number < 40; number += 1) {
    const status = number % 3 ? 304 : 200;
    await write(term, request(number, status));
    if (status === 200) expected.push(request(number, status).trim());
    if (number % 4 === 0 || number > 35) {
      await update();
      const { lines, cursor } = look(view.term);
      assert.deepEqual(lines, expected, `after ${number}`);
      assert.deepEqual(cursor, [expected.length, 0]);
    }
  }
  assert.equal(view.hidden, 26);
  assert.deepEqual(countRequests(term), { errors: 0, notModified: 26 });
});

test('marks every failed request, also those that were there first or have scrolled away', async () => {
  const { term, view, update } = await open();
  const marks = [];
  const register = view.term.registerDecoration.bind(view.term);
  view.term.registerDecoration = (options) => {
    const mark = register(options);
    marks.push(mark);
    return mark;
  };
  const marked = () => {
    const { lines } = look(view.term);
    const rows = marks.filter((mark) => !mark.isDisposed).map((mark) => mark.marker.line);
    return rows.sort((a, b) => a - b).map((row) => lines[row]);
  };
  const statuses = [200, 304, 404, 304, 500, 200, 304];
  const failed = [];
  const print = async (from, to) => {
    for (let number = from; number < to; number += 1) {
      const status = statuses[number % statuses.length];
      await write(term, request(number, status));
      if (status >= 400) failed.push(request(number, status).trim());
    }
  };
  await print(0, 40);
  view.markErrors(true);
  await update();
  assert.deepEqual(marked(), failed);
  let from = 40;
  for (const to of [41, 44, 60, 75]) {
    await print(from, to);
    from = to;
    await update();
    assert.deepEqual(marked(), failed, `after ${to}`);
  }
});

test('follows a line that is still being written, and the cursor in it', async () => {
  const { term, view, update } = await open();
  await write(term, `${request(1, 304)}$ npm`);
  await update();
  assert.deepEqual(look(view.term), { lines: ['$ npm'], cursor: [0, 5] });
  await write(term, '\r$ node\x1b[2D');
  await update();
  assert.deepEqual(look(view.term), { lines: ['$ node'], cursor: [0, 4] });
});

test('starts over when the size changes or the screen is cleared', async () => {
  const { term, view, update } = await open(4, 40);
  for (let number = 0; number < 9; number += 1) await write(term, request(number, number % 2 ? 304 : 404));
  await update();
  const before = look(view.term).lines;
  assert.equal(before.length, 5);
  term.resize(30, 6);
  await update();
  assert.equal(view.term.cols, 30);
  assert.deepEqual(look(view.term).lines, before);
  term.clear();
  await write(term, 'new');
  await update();
  assert.deepEqual(look(view.term).lines, ['new']);
  assert.equal(view.hidden, 0);
});

test('takes over which keys the program wants', async () => {
  const { term, view, update } = await open();
  await write(term, '\x1b[?1h\x1b[?2004h');
  await update();
  assert.ok(view.term.modes.applicationCursorKeysMode && view.term.modes.bracketedPasteMode);
  await write(term, '\x1b[?1l');
  await update();
  assert.ok(!view.term.modes.applicationCursorKeysMode);
});
