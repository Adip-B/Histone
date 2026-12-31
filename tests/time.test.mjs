import assert from 'node:assert/strict';
import { test } from 'node:test';

import { clock, parseTime } from '../src/modules/now-playing/time.js';

test('reads times as they are typed', () => {
  assert.equal(parseTime('1:23'), 83);
  assert.equal(parseTime(' 90 '), 90);
  assert.equal(parseTime('1:02:03'), 3723);
  assert.equal(parseTime('0'), 0);
  for (const text of ['', '1:75', 'soon', '-5', '1:', '1.5', '1:2:3:4']) assert.equal(parseTime(text), null);
});

test('writes times the way it reads them', () => {
  for (const seconds of [0, 9, 83, 600, 3723]) assert.equal(parseTime(clock(seconds)), seconds);
});
