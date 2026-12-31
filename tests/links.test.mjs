import assert from 'node:assert/strict';
import { test } from 'node:test';

import { linksIn } from '../src/modules/terminal/links.js';

const urls = (text) => linksIn(text).map(({ url }) => url);

test('finds web addresses and leaves the sentence around them out', () => {
  assert.deepEqual(urls('See https://example.com/a?b=1#c. Or (http://example.com/x).'), [
    'https://example.com/a?b=1#c',
    'http://example.com/x',
  ]);
  assert.deepEqual(urls('https://en.wikipedia.org/wiki/Histone_(protein), next'), [
    'https://en.wikipedia.org/wiki/Histone_(protein)',
  ]);
  const [{ index, length }] = linksIn('  "http://a.test/" ');
  assert.deepEqual([index, length], [3, 14]);
});

test('knows the ways servers say where they are', () => {
  assert.deepEqual(urls('Serving HTTP on :: port 8000 (http://[::]:8000/) ...'), ['http://localhost:8000/']);
  assert.deepEqual(urls('Listening on http://0.0.0.0:3000'), ['http://localhost:3000']);
  assert.deepEqual(urls('ready at localhost:5173/app and 127.0.0.1:80!'), [
    'http://localhost:5173/app',
    'http://127.0.0.1:80',
  ]);
});

test('leaves everything else alone', () => {
  assert.deepEqual(urls('file:///etc/hosts ftp://a.test mylocalhost:3000 a@localhost:22 12:30 http://'), []);
});
