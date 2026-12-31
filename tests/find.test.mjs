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
  // The best of three, as something else may keep the Mac busy.
  const times = [1, 2, 3].map(() => {
    const before = performance.now();
    assert.equal(findAll(term, 'server').length, 5 * 2000);
    return performance.now() - before;
  });
  assert.ok(Math.min(...times) < 300);
});

/** What a click with ⌘ on each link of these rows opens. */
async function linksOf(term, rows, find = async () => []) {
  const opened = [];
  const provider = createLinkProvider(term, { hover() {}, find, open: (link) => opened.push(link) });
  const found = [];
  for (const row of rows) {
    const links = await new Promise((resolve) => provider.provideLinks(row, resolve));
    found.push(links ?? []);
    links?.[0].activate({ metaKey: false });
    links?.[0].activate({ metaKey: true });
  }
  return { found, opened };
}

test('a link that goes on in the next row is one link', async () => {
  const term = await show('at http://a.test/long.');
  const { found, opened } = await linksOf(term, [1, 2, 3]);
  for (const [{ text, range }] of found) {
    assert.equal(text, 'http://a.test/long');
    assert.deepEqual(range, { start: { x: 4, y: 1 }, end: { x: 1, y: 3 } });
  }
  assert.deepEqual(opened.map(({ url }) => url), Array(3).fill('http://a.test/long'));
});

test('files are links if they are there', async () => {
  const term = await show('a/b.js:4:2 and c/gone.js\r\nhttp://a.test/x/y.js', { cols: 60 });
  const asked = [];
  const { found, opened } = await linksOf(term, [1, 2], async (names) => {
    asked.push(names);
    return names.map((name) => (name === 'a/b.js' ? '/Users/you/a/b.js' : null));
  });
  assert.deepEqual(asked, [['a/b.js', 'c/gone.js']]);
  assert.deepEqual(found.map((links) => links.map(({ text }) => text)), [['~/a/b.js:4'], ['http://a.test/x/y.js']]);
  const [{ path, line, column }] = opened;
  assert.deepEqual([path, line, column], ['/Users/you/a/b.js', 4, 2]);
});
