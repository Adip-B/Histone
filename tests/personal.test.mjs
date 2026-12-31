import assert from 'node:assert/strict';
import { test } from 'node:test';
import { greet } from '../src/modules/shared/greeting.js';
import { describeRate } from '../src/modules/shared/rate.js';
import { stepsOf, zoomAfter, zoomBy } from '../src/modules/shared/zoom.js';

test('greets by name and time of day', () => {
  const at = (hour) => greet('Zoë', new Date(2026, 0, 1, hour));
  assert.deepEqual(
    [0, 4, 5, 11, 12, 17, 18, 23].map((hour) => at(hour).split(',')[0]),
    ['evening', 'evening', 'morning', 'morning', 'afternoon', 'afternoon', 'evening', 'evening'].map(
      (part) => `Good ${part}`,
    ),
  );
  assert.equal(at(9), 'Good morning, Zoë');
  assert.equal(greet(''), 'Home');
  assert.equal(greet(undefined), 'Home');
});

test('keeps sizes within what the backend accepts', () => {
  assert.equal(zoomBy('interfaceZoom', 100, 1), 110);
  assert.equal(zoomBy('interfaceZoom', 150, 1), 150);
  assert.equal(zoomBy('interfaceZoom', 100, -5), 90);
  assert.equal(zoomBy('terminalZoom', 100, -5), 70);
  assert.equal(zoomBy('terminalZoom', 190, 5), 200);
});

test('knows the keys for sizes', () => {
  assert.deepEqual(['+', '=', '-', '0', 'a', ','].map((key) => stepsOf({ key })), [1, 1, -1, 'normal', null, null]);
  assert.equal(zoomAfter('interfaceZoom', 130, 'normal'), 100);
  assert.equal(zoomAfter('interfaceZoom', 130, -1), 120);
});

test('describes how fast a network is', () => {
  const texts = [0, 499, 1500, 999_499, 999_500, 3_440_000, 99_600_000, 999_499_999, 1_250_000_000];
  assert.deepEqual(
    texts.map((rate) => describeRate(rate).join(' ')),
    ['0 KB/s', '0 KB/s', '2 KB/s', '999 KB/s', '1.0 MB/s', '3.4 MB/s', '100 MB/s', '999 MB/s', '1.25 GB/s'],
  );
});
