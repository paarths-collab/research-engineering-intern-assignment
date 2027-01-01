import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { apiFetch } from '../lib/apiClient.mjs';
import {
  clearSaved, enableBackendWake, getBackendState, isSnapshot, noteAnswer, snapshotKey,
} from '../lib/backendWake.mjs';

const index = JSON.parse(await readFile(new URL('../public/snapshots/index.json', import.meta.url)));

test('keys ignore query and JSON order, and treat an empty body as none', () => {
  assert.equal(snapshotKey('GET', '/api/x?b=2&a=1'), snapshotKey('GET', 'http://h/api/x?a=1&b=2'));
  assert.equal(snapshotKey('POST', '/api/x', '{"b":1,"a":2}'), snapshotKey('POST', '/api/x', '{"a":2,"b":1}'));
  assert.equal(snapshotKey('POST', '/api/x', '{}'), snapshotKey('POST', '/api/x'));
});

test('every first-load request has a bundled snapshot that parses', async () => {
  const network = '/api/network/intelligence';
  for (const path of ['/api/subreddits', '/api/echo-scores', '/api/similarity', '/api/treemap/politics', '/api/treemap/all',
    '/api/globe/events/map', '/api/stream/api/timeline-volume', '/api/perspective/personas', '/api/perspective/news-presets?limit=20',
    `${network}/spread-levels`, `${network}/subreddit-reach`, `${network}/leaderboard?limit=30`,
    `${network}/graph?mode=all&min_authors=1&min_subreddits=0`, `${network}/narratives?min_authors=1&min_subreddits=0&limit=300`]) {
    const file = index.files[snapshotKey('GET', path)];
    assert.ok(file, `no snapshot for ${path}`);
    JSON.parse(await readFile(new URL(`../public/snapshots/${file}`, import.meta.url)));
  }
});

test('snapshots cover the start-up, then live data takes over and the token is never sent early', async () => {
  let awake = false;
  const sent = [];
  globalThis.window = {};
  globalThis.document = { visibilityState: 'visible', addEventListener() {} };
  globalThis.location = { origin: 'http://localhost:3000' };
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = () => 0; // the keep-warm timer would hold the test open
  globalThis.fetch = async (input, init = {}) => {
    const path = String(input);
    if (path === '/snapshots/index.json') return Response.json({ files: { 'GET /api/a': 'a.json', 'POST /api/ai {"q":1}': 'ai.json' } });
    if (path.startsWith('/snapshots/')) return Response.json({ from: path });
    if (!awake) return new Response('<html>starting</html>', { status: path.includes('health') ? 200 : 502 });
    if (path.includes('health')) return Response.json({ status: 'ok' });
    sent.push([path, init]);
    return Response.json({ from: 'live' });
  };
  enableBackendWake();
  globalThis.setInterval = realInterval;

  const early = await apiFetch('/api/a');
  assert.equal(isSnapshot(early), true);
  assert.equal(getBackendState().phase, 'starting');
  assert.equal(getBackendState().version, 0);
  assert.equal(isSnapshot(await apiFetch('/api/ai', { method: 'POST', body: '{"q":1}' })), true);
  assert.equal(getBackendState().savedAnswer, true);

  const liveOnly = apiFetch('/api/ai', { method: 'POST', body: '{"q":1}', liveOnly: true });
  const waiting = apiFetch('/api/ai', { method: 'POST', body: '{"q":2}' });
  const unsaved = apiFetch('/api/b');
  assert.equal(sent.length, 0);
  awake = true;
  assert.deepEqual(await (await liveOnly).json(), { from: 'live' });
  assert.deepEqual(await (await waiting).json(), { from: 'live' });
  assert.deepEqual(await (await unsaved).json(), { from: 'live' });
  assert.deepEqual([getBackendState().phase, getBackendState().version, getBackendState().savedAnswer], ['ready', 1, false]);
  assert.equal(sent.filter(([path]) => path === '/api/ai').length, 2);
  assert.equal(isSnapshot(await apiFetch('/api/a')), false);

  awake = false; // the host puts the backend back to sleep
  assert.equal(isSnapshot(await apiFetch('/api/a')), true);
  assert.equal(getBackendState().phase, 'starting');
  awake = true;
  await (await apiFetch('/api/b')).json();
  assert.equal(getBackendState().version, 2);
});

test('a failing route does not flip the app to starting, and saved panels are tracked until live data arrives', async () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input) === '/api/broken') { calls += 1; return new Response('bad gateway', { status: 502 }); }
    return real(input, init);
  };
  const { version } = getBackendState();
  await assert.rejects(apiFetch('/api/broken'), /502/);
  assert.equal(calls, 2);
  assert.deepEqual([getBackendState().phase, getBackendState().version], ['ready', version]);

  assert.equal(getBackendState().savedData, true); // /api/a was last answered by a snapshot
  await apiFetch('/api/a');
  assert.equal(getBackendState().savedData, false);

  noteAnswer('GET', '/api/treemap/politics', true);
  noteAnswer('GET', '/api/treemap/all?x=1', false);  // same panel, now live
  assert.equal(getBackendState().savedData, false);
  noteAnswer('GET', '/api/globe/events/map', true);
  noteAnswer('GET', '/api/globe/events/abc', false); // a different panel
  assert.equal(getBackendState().savedData, true);
  clearSaved();
  assert.equal(getBackendState().savedData, false);
  globalThis.fetch = real;
});

test('after a long quiet spell the backend is checked before work is sent', async () => {
  const realNow = Date.now;
  const real = globalThis.fetch;
  let probes = 0;
  globalThis.fetch = async (input, init) => { if (String(input).includes('health')) probes += 1; return real(input, init); };
  Date.now = () => realNow() + 20 * 60 * 1000;
  try {
    const result = await apiFetch('/api/ai', { method: 'POST', body: '{"q":3}' });
    assert.deepEqual(await result.json(), { from: 'live' });
    assert.equal(probes, 1);
    assert.equal(getBackendState().phase, 'ready');
  } finally {
    Date.now = realNow;
    globalThis.fetch = real;
  }
});
