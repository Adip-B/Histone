import assert from 'node:assert/strict';
import { test } from 'node:test';
import { againIn } from '../src/modules/terminal/again.js';

test('does not go to a folder twice', () => {
  assert.equal(againIn('/Users/you/shop/web', 'cd shop/web && node server.js 3000'), 'node server.js 3000');
  assert.equal(againIn('/x/my site', "cd 'my site'; npm run dev"), 'npm run dev');
  assert.equal(againIn('/x/my site', 'cd "./my site/" && npm run dev'), 'npm run dev');
  assert.equal(againIn('/x/a/b', 'cd a && cd b && make && ls'), 'make && ls');
  assert.equal(againIn('/x/a', 'cd /x/a && make'), 'make');
});

test('goes there if the shell is somewhere else', () => {
  for (const command of ['cd web && npm run dev', 'cd /x/web && npm run dev']) {
    assert.equal(againIn('/x', command), command);
    assert.equal(againIn('/x/cobweb', command), command);
  }
});

test('leaves everything else alone', () => {
  const commands = ['npm run dev', 'cd web', 'cd web &&', 'cd .. && make', 'cd $PWD/web && make', 'cd ~/web && make', 'cd web || make', 'echo cd web && make'];
  for (const command of commands) assert.equal(againIn('/x/web', command), command);
});
