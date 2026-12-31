import assert from 'node:assert/strict';
import test from 'node:test';

import { add, freeName, groupsOf, membersOf, regroup } from '../src/modules/terminal/groups.js';

const A = { name: 'Group 1' };
const B = { name: 'Servers' };

/** Tabs from a text such as "1a 2a 3 4b". */
function open(text) {
  return text.split(' ').map((word) => ({
    name: word[0],
    group: { a: A, b: B }[word[1]] ?? null,
  }));
}

function show(tabs) {
  return tabs.map(({ name, group }) => name + (group === A ? 'a' : group === B ? 'b' : '')).join(' ');
}

function move(text, name, group) {
  const tabs = open(text);
  regroup(tabs, tabs.find((tab) => tab.name === name), group);
  return show(tabs);
}

test('a new group starts where its first tab is', () => {
  assert.equal(move('1 2 3', '2', A), '1 2a 3');
});

test('a tab that joins a group goes to its end', () => {
  assert.equal(move('1a 2a 3 4', '4', A), '1a 2a 4a 3');
  assert.equal(move('1 2 3a 4a', '1', A), '2 3a 4a 1a');
  assert.equal(move('1a 2a 3b', '1', B), '2a 3b 1b');
});

test('leaving a group never splits it', () => {
  assert.equal(move('1a 2a 3a 4', '2', null), '1a 3a 2 4');
  assert.equal(move('1a 2a 3a 4', '1', B), '2a 3a 1b 4');
  assert.equal(move('1a 2', '1', null), '1 2');
});

test('a new tab opens in its group, or at the end', () => {
  const tabs = open('1a 2a 3');
  add(tabs, { name: '4', group: A });
  add(tabs, { name: '5', group: null });
  add(tabs, { name: '6', group: B });
  assert.equal(show(tabs), '1a 2a 4a 3 5 6b');
});

test('lists groups in order, and finds a free name', () => {
  const tabs = open('1 2b 3a 4a');
  assert.deepEqual(groupsOf(tabs), [B, A]);
  assert.deepEqual(membersOf(tabs, A).map(({ name }) => name), ['3', '4']);
  assert.equal(freeName(tabs), 'Group 2');
  assert.equal(freeName(open('1 2b')), 'Group 1');
});
