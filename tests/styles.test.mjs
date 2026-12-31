// Run with: node --test tests/*.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');

// xterm gives its element this class. A layout meant for the page around it
// once turned the inside of the terminal into columns as well.
test("nothing of Histone's own is called what xterm calls its element", () => {
  assert.match(read('vendor/xterm/xterm.js'), /classList\.add\("terminal"\)/);
  assert.doesNotMatch(read('styles/main.css'), /\.terminal(?![\w-])/);
  assert.doesNotMatch(read('modules/terminal.js'), /className = 'terminal'/);
});
