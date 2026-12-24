import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { snapshotKey } from '../lib/backendWake.mjs';
import { sampleAnswer } from '../lib/sampleAnswers.mjs';
import { graphRequest } from '../lib/graphRequest.mjs';
import { buildExampleBoard, sanitizeNewsPresets, sanitizePersonaPresets } from '../perspective/services/perspectiveAPI.js';

const folder = new URL('../public/snapshots/', import.meta.url);
const index = JSON.parse(await readFile(new URL('index.json', folder)));
const load = async (path) => {
  const file = index.files[snapshotKey('GET', path)];
  return file ? JSON.parse(await readFile(new URL(file, folder))) : null;
};
const ask = (path, body) => sampleAnswer(path, JSON.stringify(body), load);
const clean = (text) => {
  assert.match(text, /^\*?Sample summary/);
  assert.doesNotMatch(text, /undefined|null|NaN|\[object/);
};

test('every AI panel has a labelled sample built from bundled data', async () => {
  const { subreddits } = await load('/api/subreddits');
  for (const subreddit of subreddits) clean((await ask('/api/intelligence-brief', { subreddit })).brief);
  const { pins } = await load('/api/globe/events/map');
  for (const pin of pins) clean((await ask(`/api/globe/events/${pin.event_id}/analyze?refresh_cache=true`, {})).analysis_report);
  const { items } = await load('/api/network/intelligence/narratives?min_authors=1&min_subreddits=0&limit=300');
  for (const item of items) clean((await ask(`/api/network/intelligence/narrative/${item.narrative_id}/analyze`, {})).report);
  clean((await ask('/api/ai-analysis', { domain: 'nytimes.com', subreddit: 'politics' })).analysis);

  const day = (date, offset) => new Date(Date.parse(date) + offset * 86400000).toISOString().slice(0, 10);
  for (const { date } of (await load('/api/stream/api/timeline-volume')).spikes) {
    const found = await ask('/api/stream/api/extract-topics', { start_date: day(date, -10), end_date: day(date, 10) });
    assert.ok(found.topics.length > 0, date);
    clean((await ask('/api/stream/api/topic-analysis',
      { topic: found.topics[0].topic, start_date: day(date, -5), end_date: day(date, 5) })).brief);
  }

  const page = await readFile(new URL('../app/chatbot/page.jsx', import.meta.url), 'utf8');
  const examples = [...page.match(/const EXAMPLES = \[([\s\S]*?)\];/)[1].matchAll(/"(.*)"/g)].map((match) => match[1]);
  for (const query of examples) {
    const body = { query, debug: false, web_search: false };
    if (index.files[snapshotKey('POST', '/api/chatbot/query', JSON.stringify(body))]) continue;
    clean((await ask('/api/chatbot/query', body)).answer);
  }
  assert.equal(await ask('/api/chatbot/query', { query: 'anything else' }), null);
  assert.equal(await ask('/api/chatbot/query', { query: 'What are the top domains in r/Conservative?' }), null);
  assert.match((await ask('/api/intelligence-brief', { subreddit: 'PoliticalDiscussion' })).brief, /None link to an outside source/);
  assert.equal(await ask('/api/globe/pipeline/run', {}), null);
});

test('the example board gets a sample debate marked as a sample', async () => {
  const { personas } = await load('/api/perspective/personas');
  const { news } = await load('/api/perspective/news-presets?limit=20');
  const board = buildExampleBoard(sanitizePersonaPresets(personas), sanitizeNewsPresets(news));
  const result = await ask('/api/perspective/simulate', graphRequest(board.nodes, board.edges, { debateRounds: 3 }));
  const debate = result.nodes.find((node) => node.data.generated_output);
  assert.equal(result.result_type, 'debate');
  assert.deepEqual(debate.data.connectorIds, ['example-debate']);
  assert.equal(debate.data.rounds.length, 3);
  assert.deepEqual(debate.data.reactions.map((item) => item.generation), ['sample', 'sample']);
  assert.doesNotMatch(JSON.stringify(debate), /undefined|NaN/);
  assert.match(result.simulation_notice, /not written by the AI/);
});
