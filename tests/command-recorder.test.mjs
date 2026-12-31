// Run with: node --test tests/*.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCommandRecorder } from '../src/modules/terminal/command-recorder.js';

/** Types into a recorder whose screen always shows `shown`. */
function record(keys, { shown = null, elsewhere = '' } = {}) {
  let marked = false;
  const recorder = createCommandRecorder({
    mark: () => (marked = true),
    forget: () => (marked = false),
    read: () => (marked ? shown : null),
  });
  if (elsewhere) recorder.typeElsewhere(elsewhere);
  return keys.flatMap((key) => recorder.type(key));
}

test('collects typed characters until Enter', () => {
  assert.deepEqual(record([...'ls -la', '\r', ...'pwd', '\r']), ['ls -la', 'pwd']);
});

test('follows Backspace, also over emoji', () => {
  assert.deepEqual(record(['g', 'i', 'x', '\x7f', 't', '🎵', '\x7f', '\r']), ['git']);
  assert.deepEqual(record(['\x7f', '\x7f', 'a', '\r']), ['a']);
});

test('Ctrl+C and Ctrl+U start over', () => {
  assert.deepEqual(record([...'rm x', '\x03', ...'ls', '\r']), ['ls']);
  assert.deepEqual(record([...'rm x', '\x15', ...'ls', '\r']), ['ls']);
});

test('a command that is entered again takes the place of an edited line', () => {
  const again = ['\x05\x15', '\x1b[200~npm start\x1b[201~', '\r'];
  assert.deepEqual(record([...'rm x', '\x1b[D', ...again], { shown: 'rm x' }), ['npm start']);
  assert.deepEqual(record(['\x1b[A', again.join('')], { shown: 'rm x' }), ['npm start']);
  // Ctrl+U alone may leave the rest of the line there.
  assert.deepEqual(record([...'rm x', '\x1b[D', '\x15', '\r'], { shown: 'x' }), ['x']);
});

test('skips empty lines and commands that start with a space', () => {
  assert.deepEqual(record(['\r', ' ', ' ', '\r', ...' secret', '\r']), []);
});

test('takes a pasted block as one command and pasted lines as several', () => {
  assert.deepEqual(record(['\x1b[200~for i in 1 2\rdo echo $i\rdone\x1b[201~', '\r']), [
    'for i in 1 2\ndo echo $i\ndone',
  ]);
  assert.deepEqual(record(['one\rtwo\r']), ['one', 'two']);
});

test('reads the screen after Tab, the arrow keys and history search', () => {
  const shown = 'cd Documents/';
  for (const key of ['\t', '\x1b[A', '\x1bOA', '\x1b[1;3D', '\x1bb', '\x12', '\x17']) {
    assert.deepEqual(record([...'cd Doc', key, '\r'], { shown }), [shown]);
  }
});

test('records nothing rather than something wrong', () => {
  // The screen was cleared, so the place where the line starts is gone.
  assert.deepEqual(record([...'cd Doc', '\x0c', '\t', '\r'], { shown: 'x' }), []);
  // "y" may have been typed ahead or have answered a question.
  assert.deepEqual(record([...'ls', '\r', ...'pwd', '\r'], { elsewhere: 'y' }), ['pwd']);
  assert.deepEqual(record([...'ls', '\r'], { elsewhere: 'y\r' }), ['ls']);
  assert.deepEqual(record([...'ls', '\r'], { elsewhere: '\x1a' }), ['ls']);
});

test('tells replies from keys', () => {
  const { isReply } = createCommandRecorder({});
  for (const reply of ['\x1b[?1;2c', '\x1b[24;80R', '\x1b[0n', '\x1b[I', '\x1b]11;rgb:00/00/00\x07']) {
    assert.ok(isReply(reply), JSON.stringify(reply));
  }
  for (const key of ['\x1b[A', '\x1b[1;3D', '\x1bb', '\x1b', 'c', '\x1b[200~c\x1b[201~']) {
    assert.ok(!isReply(key), JSON.stringify(key));
  }
});
