import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commonFolder, describePreset, presetFor } from '../src/modules/terminal/presets.js';
import { moveBorder, tidyShares } from '../src/modules/terminal/split.js';

const rounded = (shares) => shares.map((share) => Math.round(share * 100) / 100);

test('shares always fit the number of shells', () => {
  assert.deepEqual(tidyShares([0.2, 0.8], 2), [0.2, 0.8]);
  assert.deepEqual(rounded(tidyShares([1, 3], 2)), [0.25, 0.75]);
  for (const bad of [undefined, [], [1], [0, 1], [NaN, 1]]) assert.deepEqual(tidyShares(bad, 2), [0.5, 0.5]);
});

test('a border leaves room on both sides and the others alone', () => {
  assert.deepEqual(rounded(moveBorder([0.5, 0.25, 0.25], 0, 0.1, 0.1)), [0.6, 0.15, 0.25]);
  assert.deepEqual(rounded(moveBorder([0.5, 0.5], 0, 0.9, 0.1)), [0.9, 0.1]);
  assert.deepEqual(rounded(moveBorder([0.5, 0.5], 0, -0.9, 0.1)), [0.1, 0.9]);
  // In a window that has become too small for both.
  assert.deepEqual(rounded(moveBorder([0.5, 0.5], 0, 0.2, 0.7)), [0.5, 0.5]);
});

test('writes a preset with the folders seen from the one they share', () => {
  assert.equal(commonFolder(['/a/shop/web', '/a/shop/api']), '/a/shop');
  assert.equal(commonFolder(['/a/shop', '/a/shop/api']), '/a/shop');
  assert.equal(commonFolder(['/a/shop', '/a/shopping']), '/a');
  assert.equal(commonFolder(['/a', '/b']), '');
  assert.equal(commonFolder([]), '');
  const web = { name: 'web', panes: [{ folder: '/a/shop/web', command: 'npm run dev' }] };
  const api = { name: '', panes: [{ folder: '/a/shop', command: 'node a.js' }, { folder: '/a/shop/api', command: '' }] };
  assert.deepEqual(presetFor([web, api]), {
    folder: '/a/shop',
    tabs: [
      { name: 'web', folder: 'web', command: 'npm run dev', split: [] },
      { name: '', folder: '', command: 'node a.js', split: [{ folder: 'api', command: '' }] },
    ],
  });
  assert.equal(presetFor([web, { name: '', panes: [{ folder: '/b', command: '' }] }]), null);
  assert.equal(
    describePreset({ folder: '/a/shop', tabs: [web, api] }),
    'web: npm run dev\nits folder: node a.js\napi: only a shell',
  );
});
