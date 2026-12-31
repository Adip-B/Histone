import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { findAll } from '../src/modules/terminal/find.js';
import { createLinkProvider } from '../src/modules/terminal/links.js';

const { Terminal } = createRequire(import.meta.url)('../src/vendor/xterm/xterm.js');

async function show(text, { cols = 10, rows = 6 } = {}) {
  const term = new Terminal({ cols, rows, scrollback: 2000 });
  await new Promise((resolve) => term.write(text, resolve));
  return term;
}

test('finds text in capitals or not, also twice in a line', async () => {
  const term = await show('Error one\r\nno\r\nerrerror');
  assert.deepEqual(findAll(term, 'err'), [
    { row: 0, column: 0, length: 3 },
    { row: 2, column: 0, length: 3 },
    { row: 2, column: 3, length: 3 },
  ]);
  assert.deepEqual(findAll(term, 'a.b'), []);
  assert.deepEqual(findAll(term, ''), []);
});

test('finds text that goes on in the next row, and behind wide characters', async () => {
  const term = await show('1234567890abc\r\n漢字 ok');
  assert.deepEqual(findAll(term, '90AB'), [{ row: 0, column: 8, length: 4 }]);
  assert.deepEqual(findAll(term, '字 o'), [{ row: 2, column: 2, length: 4 }]);
  // Not over the end of a line.
  assert.deepEqual(findAll(await show('ab\r\ncd'), 'bc'), []);
});

test('is quick enough to look with every key', async () => {
  const line = `${'some output of a server '.repeat(5)}\r\n`;
  const term = await show(line.repeat(2000), { cols: 120, rows: 40 });
  const before = performance.now();
  assert.equal(findAll(term, 'server').length, 5 * 2000);
  assert.ok(performance.now() - before < 300);
});

test('a link that goes on in the next row is one link', async () => {
  const term = await show('at http://a.test/long.');
  const opened = [];
  const provider = createLinkProvider(term, { hover() {}, open: (url) => opened.push(url) });
  for (const row of [1, 2, 3]) {
    provider.provideLinks(row, ([{ text, range, activate }]) => {
      assert.equal(text, 'http://a.test/long');
      assert.deepEqual(range, { start: { x: 4, y: 1 }, end: { x: 1, y: 3 } });
      activate({ metaKey: false });
      activate({ metaKey: true });
    });
  }
  assert.deepEqual(opened, Array(3).fill('http://a.test/long'));
});
