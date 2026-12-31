import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isError, isNotModified, statusOf } from '../src/modules/terminal/requests.js';
import { describeState, formatDuration, hasCrashed, kindOf, phaseIn, stateOf, worstOf } from '../src/modules/terminal/status.js';

test('finds the status in the logs of common servers', () => {
  const lines = {
    '127.0.0.1 - - [31/Dec/2026 20:01:02] "GET /a.js HTTP/1.1" 304 -': 304,
    '::1 - - [31/Dec/2026 20:01:02] code 404, message File not found': 0,
    '::1 - - [31/Dec/2026 20:01:02] "GET /favicon.ico HTTP/1.1" 404 -': 404,
    'GET /api/users 304 1.234 ms - -': 304,
    ' GET /about 200 in 312ms': 200,
    ' POST /api/login 500 in 12ms': 500,
    'INFO:     127.0.0.1:5000 - "GET /docs HTTP/1.1" 200 OK': 200,
    '[Thu Dec 31 20:01:02 2026] [::1]:52000 [404]: GET /x - No such file': 404,
    '[GIN] 2026/12/31 - 20:01:02 | 503 |  1.2ms | ::1 | GET "/slow"': 503,
    'Completed 304 Not Modified in 5ms': 304,
    '[I 261231 20:01:02 web:2239] 304 GET /static/a.css (::1) 1.02ms': 304,
    'GET http://localhost:3000/x --> 404 Not Found': 404,
    'Listening on port 304': 0,
    'fixed 500 bugs in 404 files': 0,
    'GET /304': 0,
  };
  for (const [line, status] of Object.entries(lines)) assert.equal(statusOf(line), status, line);
  assert.ok(isNotModified('GET / 304 1 ms'));
  assert.ok(isError('GET / 404 1 ms') && !isError('GET / 304 1 ms'));
});

test('tells servers and builds from other commands', () => {
  for (const command of ['npm run dev', 'python3 -m http.server 8000', 'node server.js', 'npx vite', 'flask run', 'docker compose up', 'cargo tauri dev']) {
    assert.equal(kindOf(command), 'server', command);
  }
  for (const command of ['npm run build', 'make', 'cargo build --release', 'pytest -q', 'npm install']) {
    assert.equal(kindOf(command), 'build', command);
  }
  for (const command of ['vim server.js', 'git log', 'cat build.txt', 'claude', 'python3', 'ssh dev', '']) {
    assert.equal(kindOf(command), '', command);
  }
});

test('hears what a server says about its build, the latest last', () => {
  assert.equal(phaseIn('○ Compiling /about ...'), 'busy');
  assert.equal(phaseIn('○ Compiling /about ...\n✓ Compiled /about in 300ms'), 'done');
  assert.equal(phaseIn('compiled\nFailed to compile.\nModule not found'), 'failed');
  assert.equal(phaseIn('Found 0 errors. Watching for file changes.'), 'done');
  assert.equal(phaseIn('Found 3 errors. Watching for file changes.'), 'failed');
  assert.equal(phaseIn('starting\n\x1b[32mready\x1b[0m in 300 ms'), 'done');
  assert.equal(phaseIn('GET / 200'), '');
});

test('shows green, amber and red at the right time', () => {
  const idle = { ports: [], command: null, last: null };
  const dev = { text: 'npm run dev', age: 5000, phase: '' };
  assert.equal(stateOf(idle), '');
  assert.equal(stateOf({ ...idle, command: { ...dev, age: 100 } }), '');
  assert.equal(stateOf({ ...idle, command: dev }), 'busy');
  assert.equal(stateOf({ ...idle, command: dev, ports: [3000] }), 'live');
  assert.equal(stateOf({ ...idle, command: { ...dev, phase: 'busy' }, ports: [3000] }), 'busy');
  assert.equal(stateOf({ ...idle, command: { ...dev, phase: 'failed' }, ports: [3000] }), 'failed');
  assert.equal(stateOf({ ...idle, last: { hasCrashed: true } }), 'failed');
  // A new command takes the red away.
  assert.equal(stateOf({ ports: [], last: { hasCrashed: true }, command: { text: 'ls', age: 9, phase: '' } }), '');
  assert.equal(stateOf({ ...idle, command: { text: 'vim', age: 9999, phase: '' } }), '');
  assert.equal(stateOf({ ...idle, ports: [3000] }), 'live'); // In the background
  assert.equal(worstOf(['live', 'busy', '']), 'busy');
  assert.equal(worstOf(['']), '');
  assert.equal(describeState('live', { ports: [3000, 3001] }), 'listening on :3000, :3001');
  assert.equal(describeState('failed', { ports: [], command: null, last: { code: 1 } }), 'stopped with an error (exit 1)');
});

test('knows a crash from an end the user wanted', () => {
  const ended = { text: 'npm run dev', code: 1, duration: 900 };
  assert.equal(hasCrashed(ended), true);
  assert.equal(hasCrashed({ ...ended, code: 0 }), false);
  assert.equal(hasCrashed({ ...ended, code: 130 }), false);
  assert.equal(hasCrashed({ ...ended, code: 137 }), true);
  assert.equal(hasCrashed({ ...ended, code: 137, wasStopped: true }), false);
  assert.equal(hasCrashed({ ...ended, text: 'grep x y' }), false);
  assert.equal(hasCrashed({ ...ended, text: './mine' }), false);
  assert.equal(hasCrashed({ ...ended, text: './mine', hadPorts: true }), true);
  assert.equal(hasCrashed({ ...ended, text: './mine', duration: 60_000 }), true);
});

test('writes durations short', () => {
  const written = [40, 1000, 12_340, 59_960, 185_000, 4_320_000].map(formatDuration);
  assert.deepEqual(written, ['0.0s', '1.0s', '12.3s', '1m 00s', '3m 05s', '1h 12m']);
});
