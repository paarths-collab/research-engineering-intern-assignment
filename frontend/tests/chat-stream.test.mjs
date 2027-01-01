import assert from 'node:assert/strict';
import { test } from 'node:test';
import { historyOf, readChatAnswer } from '../lib/chatStream.mjs';

const headers = { 'Content-Type': 'application/x-ndjson' };
const encode = (event) => JSON.stringify(event) + '\n';

test('preview arrives before completion and tolerates UTF-8 and JSON split across reads', async () => {
  let writer;
  const body = new ReadableStream({ start(controller) { writer = controller; } });
  const seen = [];
  let resolvePreview;
  const first = new Promise((resolve) => { resolvePreview = resolve; });
  const request = readChatAnswer(new Response(body, { headers }), (event) => {
    seen.push(event.preview);
    resolvePreview();
  });
  const bytes = new TextEncoder().encode(encode({ type: 'delta', text: 'café' }));
  for (const byte of bytes) writer.enqueue(Uint8Array.of(byte));
  await first;
  assert.deepEqual(seen, ['café']);
  const result = { answer: 'Checked answer', sources: [{ url: 'https://example.org' }] };
  writer.enqueue(new TextEncoder().encode([
    { type: 'status', message: 'Querying the dataset' },
    { type: 'delta', text: 'New' },
    { type: 'delta', text: ' answer' },
    { type: 'result', result },
  ].map(encode).join('').trimEnd()));
  writer.close();
  assert.deepEqual(await request, result);
  assert.deepEqual(seen, ['café', '', 'New', 'New answer']);
});

test('truncated, invalid, empty and failed streams do not return a partial answer', async () => {
  const read = (body) => readChatAnswer(new Response(body, { headers }), () => {});
  const partial = encode({ type: 'delta', text: 'incomplete' });
  await assert.rejects(read(partial), /ended early/);
  await assert.rejects(read(partial + '{"type'), /interrupted/);
  await assert.rejects(read(encode({ type: 'result', result: { answer: '   ' } })), /empty answer/);
  await assert.rejects(read(encode({ type: 'result', result: { answer_mode: 'out_of_dataset', answer: 'AI unavailable' } })), /AI unavailable/);
  await assert.rejects(read(partial + encode({ type: 'error', message: 'Limit reached' })), /Limit reached/);
});

test('ordinary JSON works during a rolling deployment', async () => {
  assert.deepEqual(await readChatAnswer(Response.json({ answer: 'Done' })), { answer: 'Done' });
});

test('only the last five completed turns become follow-up context', () => {
  const good = Array.from({ length: 6 }, (_, i) => ({ query: 'Q' + i, result: { answer: 'A'.repeat(5000) } }));
  const history = historyOf([...good, { query: 'failed', error: 'Stopped.' }, { query: 'still streaming' }]);
  assert.equal(history.length, 10);
  assert.deepEqual(history[0], { role: 'user', text: 'Q1' });
  assert.deepEqual(history.at(-1), { role: 'assistant', text: 'A'.repeat(4000) });
});
