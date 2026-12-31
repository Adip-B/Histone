import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moveTo, tidy, visibleModules } from '../src/modules/shared/arrangement.js';

const IDS = ['a', 'b', 'c', 'd'];

test('starts with every module', () => {
  const settings = tidy({}, IDS);
  assert.deepEqual(settings, { moduleOrder: IDS, hiddenModules: [], defaultModule: 'a' });
});

test('adds new modules at the end and skips unknown ones', () => {
  const settings = tidy({ moduleOrder: ['c', 'proxy', 'a', 'c'], hiddenModules: ['proxy', 'a'] }, IDS);
  assert.deepEqual(settings.moduleOrder, ['c', 'a', 'b', 'd']);
  assert.deepEqual(settings.hiddenModules, ['a']);
});

test('keeps at least one module visible', () => {
  const settings = tidy({ moduleOrder: ['d', 'c', 'b', 'a'], hiddenModules: IDS }, IDS);
  assert.deepEqual(visibleModules(settings), ['d']);
  assert.equal(settings.defaultModule, 'd');
});

test('replaces a hidden startup module with the first visible one', () => {
  const settings = tidy({ hiddenModules: ['a', 'b'], defaultModule: 'b' }, IDS);
  assert.equal(settings.defaultModule, 'c');
  assert.equal(tidy({ hiddenModules: ['a'], defaultModule: 'd' }, IDS).defaultModule, 'd');
});

test('leaves everything else as it is', () => {
  assert.equal(tidy({ theme: 'dark' }, IDS).theme, 'dark');
});

test('moves a module to a gap', () => {
  assert.deepEqual(moveTo(IDS, 'a', 2), ['b', 'a', 'c', 'd']);
  assert.deepEqual(moveTo(IDS, 'a', 4), ['b', 'c', 'd', 'a']);
  assert.deepEqual(moveTo(IDS, 'd', 0), ['d', 'a', 'b', 'c']);
  assert.deepEqual(moveTo(IDS, 'c', 1), ['a', 'c', 'b', 'd']);
  // The gaps on either side of itself.
  assert.deepEqual(moveTo(IDS, 'b', 1), IDS);
  assert.deepEqual(moveTo(IDS, 'b', 2), IDS);
});
