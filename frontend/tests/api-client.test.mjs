import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { apiFetch } from '../lib/apiClient.mjs';
import { graphRequest } from '../lib/graphRequest.mjs';

const originalFetch = globalThis.fetch;
const originalLocation = globalThis.location;
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.location = originalLocation;
});

test('writes go straight out without credentials', async () => {
  globalThis.location = { origin: 'http://localhost:3000' };
  const calls = [];
  globalThis.fetch = async (...args) => { calls.push(args); return new Response('{}'); };
  await apiFetch('/api/perspective/simulate', { method: 'POST' });
  assert.equal(new Headers(calls[0][1].headers).get('Authorization'), null);
  assert.equal(calls[0][1].credentials, 'omit');
  assert.equal(calls[0][1].redirect, 'error');
});

test('writes never leave for an unconfigured origin or non-API URL', async () => {
  globalThis.location = { origin: 'https://narrative.example' };
  globalThis.fetch = () => { throw new Error('must not reach fetch'); };
  for (const url of ['https://other.example/api/action', '//other.example/api/action', '/uploads/action']) {
    await assert.rejects(apiFetch(url, { method: 'POST' }), /same-origin API/);
  }
});

test('the daily limit message reaches the page', async () => {
  globalThis.location = { origin: 'https://narrative.example' };
  globalThis.fetch = async () => Response.json({ detail: 'Daily AI limit reached. It resets at midnight UTC.' }, { status: 429 });
  await assert.rejects(apiFetch('/api/perspective/simulate', { method: 'POST' }), /Daily AI limit reached/);
});

test('repeated simulation sends original context and drops derived work', () => {
  const nodes = [
    { id: 'p', type: 'persona', position: {}, data: { label: 'Persona', reactions: ['derived'] } },
    { id: 'n', type: 'news', position: {}, data: { label: 'Story', description: 'enriched', input_description: 'original',
      input_reports: [], globe_reports: ['enriched'], rounds: ['x'.repeat(300000)], is_mock: true, data_source: 'mock_sample' } },
    { id: 'd', type: 'debate', position: {}, data: { label: 'Original connector', generated_output: false } },
    { id: 'result', type: 'debate', position: {}, data: { generated_output: true } },
    { id: 'a', type: 'analysis', position: {}, data: {} },
  ];
  const edges = [{ id: 'e', source: 'p', target: 'n', targetHandle: 'input' }, { id: 'g', source: 'n', target: 'result' }];
  const request = graphRequest(nodes, edges, { debateRounds: 3 });
  assert.deepEqual(request.nodes.map(n => n.id), ['p', 'n', 'd']);
  assert.equal(request.nodes[1].data.description, 'original');
  assert.deepEqual(request.nodes[1].data.globe_reports, []);
  assert.equal(request.nodes[1].data.is_mock, true);
  assert.equal(request.nodes[1].data.rounds, undefined);
  assert.equal(request.edges.length, 1);
  assert.equal(request.edges[0].targetHandle, 'input');
  assert.equal(request.debate_rounds, 3);
  assert.ok(JSON.stringify(request).length < 2000);
});
