import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filesIn } from '../src/modules/terminal/files.js';

const places = (text) => filesIn(text).map(({ name, line, column }) => [name, line, column]);

test('finds files with their place in the errors of common tools', () => {
  const errors = {
    'src/main.js:42': ['src/main.js', 42, 0],
    '    at start (/Users/you/shop/server.js:10:15)': ['/Users/you/shop/server.js', 10, 15],
    '    at file:///Users/you/shop/a.mjs:3:9': ['/Users/you/shop/a.mjs', 3, 9],
    'main.ts(12,5): error TS2322: no': ['main.ts', 12, 5],
    '  --> src/main.rs:4:5': ['src/main.rs', 4, 5],
    '  File "/a b/app.py", line 7, in <module>': ['/a b/app.py', 7, 0],
    './app/[id]/page.tsx:8:1': ['./app/[id]/page.tsx', 8, 1],
    'error in ~/notes/list.txt.': ['~/notes/list.txt', 0, 0],
    'app.js:1 is wrong': ['app.js', 1, 0],
  };
  for (const [text, expected] of Object.entries(errors)) assert.deepEqual(places(text), [expected], text);
});

test('leaves out what is no file, or could be anything', () => {
  for (const text of ['node.js is running', 'v1.2.3 at 10:30', 'http://localhost:3000/a.js', '127.0.0.1:8000', 'and/or', '...']) {
    assert.deepEqual(places(text), [], text);
  }
});

test('knows where in the text they are', () => {
  const text = 'x src/a.js:4:2 y lib/b.js';
  const found = filesIn(text).map(({ index, length }) => text.slice(index, index + length));
  assert.deepEqual(found, ['src/a.js:4:2', 'lib/b.js']);
});
