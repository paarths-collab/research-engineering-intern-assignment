// Saves real API responses into public/snapshots, shown while the backend starts.
//
//   npm run snapshots                      public data from the deployed backend
//   npm run snapshots -- --origin http://127.0.0.1:8000
//   npm run snapshots -- --ai              also saves real AI answers (uses the backend's LLM key)
//
// Existing snapshots are kept unless this run replaces them.
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { snapshotKey } from '../lib/backendWake.mjs';
import { graphRequest } from '../lib/graphRequest.mjs';
import { buildExampleBoard, sanitizeNewsPresets, sanitizePersonaPresets } from '../perspective/services/perspectiveAPI.js';

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const deployment = JSON.parse(await readFile(new URL('../deployment.json', import.meta.url)));
const origin = (option('--origin') || deployment.backendOrigin).replace(/\/$/, '');
const withAi = args.includes('--ai');

const directory = new URL('../public/snapshots/', import.meta.url);
await mkdir(directory, { recursive: true });
let files = {};
try { files = JSON.parse(await readFile(new URL('index.json', directory))).files; } catch { /* first run */ }

async function request(method, path, body) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await fetch(origin + path, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(180000),
    });
    if (response.status !== 429) return response;
    const seconds = Number(response.headers.get('retry-after')) || 20;
    if (seconds > 300) throw new Error('daily AI limit reached');
    console.log(`  rate limited, waiting ${seconds}s`);
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
  throw new Error('still rate limited');
}

let saved = 0;
const problems = [];
async function capture(method, path, body, isReal = () => true) {
  const key = snapshotKey(method, path, body && JSON.stringify(body));
  try {
    const response = await request(method, path, body);
    if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 120)}`);
    const data = await response.json();
    if (!isReal(data)) throw new Error('no real answer, not saved');
    const file = `${createHash('sha256').update(key).digest('hex').slice(0, 16)}.json`;
    await writeFile(new URL(file, directory), JSON.stringify(data));
    files[key] = file;
    saved += 1;
    return data;
  } catch (error) {
    problems.push(`${key}: ${error.message}`);
    return null;
  }
}
const get = (path) => capture('GET', path);
const all = (items, run) => Promise.all(items.map(run));

// Every request the pages send on first load, then the most likely clicks.
const network = '/api/network/intelligence';
const filters = 'min_authors=1&min_subreddits=0';
const { subreddits = [] } = (await get('/api/subreddits')) || {};
const [map, volume, narratives, personas, news] = await Promise.all([
  get('/api/globe/events/map'),
  get('/api/stream/api/timeline-volume'),
  get(`${network}/narratives?${filters}&limit=300`),
  get('/api/perspective/personas'),
  get('/api/perspective/news-presets?limit=20'),
  get('/api/echo-scores'),
  get('/api/chatbot/health'),
  get('/api/similarity'),
  get(`${network}/spread-levels`),
  get(`${network}/subreddit-reach`),
  get(`${network}/leaderboard?limit=30`),
]);
await all(['all', 'spread', 'sources', 'amplifiers'], (mode) => get(`${network}/graph?mode=${mode}&${filters}`));
await all(['all', ...subreddits], (name) => get(`/api/treemap/${name}`));
await all(['trump', 'biden', 'ukraine'], (word) => get(`${network}/search?q=${word}&mode=all`));
const pins = map?.pins || [];
await all(pins, (pin) => get(`/api/globe/events/${pin.event_id}`));
const topNarratives = (narratives?.items || []).slice(0, 8).map((item) => item.narrative_id);
await all(topNarratives, async (id) => {
  await get(`${network}/narrative/${id}/overlay`);
  await get(`${network}/graph?mode=all&${filters}&narrative_id=${id}`);
});
await all(subreddits, async (name) => {
  await get(`${network}/subreddit/${name}/details?${filters}`);
  await get(`${network}/subreddit/${name}/ecosystem?${filters}`);
});

if (withAi) {
  const post = (path, body, isReal) => capture('POST', path, body, isReal);
  const shift = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const chatbot = await readFile(new URL('../app/chatbot/page.jsx', import.meta.url), 'utf8');
  const questions = JSON.parse(`[${chatbot.match(/const EXAMPLES = \[([\s\S]*?)\];/)[1].trim().replace(/,$/, '')}]`);
  const jobs = questions.map((query) => () => post('/api/chatbot/query', { query, web_search: true, history: [] },
    (d) => d.answer_mode === 'agent'));
  if (personas && news) {
    const { nodes, edges } = buildExampleBoard(sanitizePersonaPresets(personas.personas), sanitizeNewsPresets(news.news));
    jobs.push(() => post('/api/perspective/simulate', graphRequest(nodes, edges, { debateRounds: 3 }),
      (d) => d.generation?.reactions?.llm > 0 && !d.generation.reactions.fallback_template));
  }
  for (const spike of (volume?.spikes || []).slice(0, 16)) {
    jobs.push(async () => {
      const found = await post('/api/stream/api/extract-topics',
        { start_date: shift(spike.date, -10), end_date: shift(spike.date, 10) }, (d) => d.topics?.length > 0);
      const topic = found?.topics[0]?.topic;
      if (!topic) return;
      await post('/api/stream/api/topic-analysis',
        { topic, start_date: shift(spike.date, -5), end_date: shift(spike.date, 5) },
        (d) => d.brief && !d.brief.startsWith('['));
    });
  }
  for (const subreddit of subreddits) jobs.push(() => post('/api/intelligence-brief', { subreddit }, (d) => d.brief));
  for (const id of topNarratives) jobs.push(() => post(`${network}/narrative/${id}/analyze`, undefined, (d) => d.report));
  for (const pin of pins) {
    jobs.push(() => post(`/api/globe/events/${pin.event_id}/analyze?refresh_cache=true`, {}, (d) => d.analysis_report));
  }
  // The backend accepts two AI requests at a time.
  const lane = async () => { while (jobs.length) await jobs.shift()(); };
  await Promise.all([lane(), lane()]);
}

files = Object.fromEntries(Object.entries(files).sort());
await writeFile(new URL('index.json', directory),
  `${JSON.stringify({ captured_at: new Date().toISOString(), files }, null, 1)}\n`);
const used = new Set([...Object.values(files), 'index.json']);
for (const name of await readdir(directory)) if (!used.has(name)) await rm(new URL(name, directory));
console.log(`Saved ${saved} responses; ${Object.keys(files).length} available.`);
if (problems.length) console.log(`Not saved (${problems.length}):\n  ${problems.join('\n  ')}`);
