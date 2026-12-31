import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeShortcut, shortcutOf } from '../src/modules/shared/shortcut.js';

const press = (code, ...flags) => shortcutOf({ code, ...Object.fromEntries(flags.map((flag) => [flag, true])) });

test('writes down what was pressed', () => {
  assert.equal(press('Backquote', 'altKey'), 'Alt+Backquote');
  assert.equal(press('KeyT', 'metaKey', 'ctrlKey', 'shiftKey'), 'Control+Shift+Super+KeyT');
  assert.equal(press('F12'), 'F12');
});

test('leaves alone what other apps need', () => {
  for (const pressed of [press('KeyA'), press('KeyA', 'shiftKey'), press('AltLeft', 'altKey'), press('Escape', 'metaKey')]) {
    assert.equal(pressed, null);
  }
});

test('shows it the way menus do', () => {
  assert.equal(describeShortcut('Alt+Backquote'), '⌥`');
  assert.equal(describeShortcut('Control+Shift+Super+KeyT'), '⌃⇧⌘T');
  assert.equal(describeShortcut('F12'), 'F12');
  assert.equal(describeShortcut('Super+Digit1'), '⌘1');
});
