import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asNew, panesOf, stillRunning } from '../src/modules/terminal/saved.js';

const tab = { title: 'web', stacked: true, cwd: '/a', session: 1, split: [{ cwd: '/b', session: 2 }] };

test('reads the shells of a tab, also from before there were splits', () => {
  assert.deepEqual(panesOf(tab).map(({ cwd }) => cwd), ['/a', '/b']);
  assert.deepEqual(panesOf({ cwd: '/a' }), [{ cwd: '/a' }]);
});

test('never looks for the shells of an app that was closed', () => {
  assert.deepEqual(panesOf(asNew(tab)).map(({ session }) => session), [null, null]);
  assert.equal(asNew(tab).title, 'web');
  assert.equal(tab.session, 1);
});

test('keeps what still runs when the page starts over', () => {
  const running = new Set([2, 5]);
  const { title, cwd, split, stacked } = stillRunning(tab, running);
  assert.deepEqual({ title, cwd, split, stacked }, { title: 'web', cwd: '/b', split: [], stacked: true });
  assert.deepEqual([...running], [5]);
  assert.equal(stillRunning(tab, running), null);
});
