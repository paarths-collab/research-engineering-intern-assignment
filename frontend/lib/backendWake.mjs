// The backend can take a few minutes to start after being idle. While it starts,
// pages show bundled snapshots of real API responses, then reload live data.
//
// idle -> starting -> ready. "ready" falls back to "starting" if the backend goes away.
const PROBE_PATH = '/api/stream/health';
const PROBE_INTERVAL_MS = 4000;
const PROBE_TIMEOUT_MS = 12000;
const KEEP_WARM_MS = 5 * 60 * 1000;
const MAX_WAIT_MS = 6 * 60 * 1000;
const RECHECK_AFTER_MS = 10 * 60 * 1000; // the host sleeps after 15 idle minutes
export const GRACE_MS = 1200;

let enabled = false;
let phase = 'idle';
let startedAt = 0;
let version = 0;          // bumped when pages showing a snapshot should reload
let lastAwake = 0;
let servedSnapshot = false;
let saved = new Set();    // panels whose latest answer was a saved copy, by slot()
let samples = new Set();  // the ones among them that are samples, not real answers
let probing = false;
let index = null;
let state = Object.freeze({ phase, startedAt, version, savedData: false, savedAnswer: false, sampleAnswer: false });
const listeners = new Set();
const waiters = new Set();

function publish() {
  const slots = [...saved];
  state = Object.freeze({
    phase, startedAt, version,
    savedData: slots.some((key) => key.startsWith('GET ')),
    savedAnswer: slots.some((key) => key.startsWith('POST ')),
    sampleAnswer: samples.size > 0,
  });
  listeners.forEach((listener) => listener());
}

export const isWakeEnabled = () => enabled;
export const getBackendState = () => state;
export const subscribeBackend = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function askHealth() {
  try {
    const response = await fetch(PROBE_PATH, { cache: 'no-store', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    // A proxy or "starting" page can answer 200 with HTML, so check the body too.
    const body = await response.json();
    // The API's own rate limit answer also proves it is running.
    return response.ok ? body?.status === 'ok' : response.status === 429 && Boolean(body?.detail);
  } catch {
    return false;
  }
}

let asking = null;
function probe() {
  asking ??= askHealth().then((awake) => {
    asking = null;
    if (awake) lastAwake = Date.now();
    return awake;
  });
  return asking;
}

/** One failed probe can be a busy server, so ask twice before calling it asleep. */
export async function isAwake() {
  if (await probe()) return true;
  await sleep(1000);
  return probe();
}

export const noteAwake = () => { lastAwake = Date.now(); };

/** After a long quiet spell the host may have stopped the backend, so check before using it. */
export function recheckIfQuiet() {
  if (enabled && phase === 'ready' && Date.now() - lastAwake > RECHECK_AFTER_MS) markStarting();
}

export function markReady() {
  if (!enabled || phase === 'ready') return;
  phase = 'ready';
  if (servedSnapshot) version += 1;
  servedSnapshot = false;
  publish();
  waiters.forEach((resolve) => resolve());
  waiters.clear();
}

export function markStarting() {
  if (!enabled) return;
  if (phase !== 'starting') {
    phase = 'starting';
    startedAt = Date.now();
    publish();
  }
  void probeUntilReady();
}

async function probeUntilReady() {
  if (probing) return;
  probing = true;
  try {
    while (phase === 'starting') {
      if (await probe()) markReady();
      else await sleep(PROBE_INTERVAL_MS);
    }
  } finally {
    probing = false;
  }
}

/** Begin waking the backend and turn on snapshots. Browser only; safe to call twice. */
export function enableBackendWake() {
  if (enabled || typeof window === 'undefined') return;
  enabled = true;
  markStarting();
  // Stops the host from putting the backend to sleep while a tab is in use.
  setInterval(async () => {
    if (phase === 'ready' && document.visibilityState === 'visible' && !(await isAwake())) markStarting();
  }, KEEP_WARM_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') recheckIfQuiet();
  });
}

/** Resolves once the backend answers; rejects if it takes unreasonably long. */
export function whenReady(signal) {
  if (!enabled || phase === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (settle, value) => {
      clearTimeout(timer);
      waiters.delete(done);
      signal?.removeEventListener('abort', aborted);
      settle(value);
    };
    const done = () => finish(resolve);
    const aborted = () => finish(reject, signal.reason);
    const timer = setTimeout(
      () => finish(reject, new Error('The live backend has not started yet. Please try again shortly.')), MAX_WAIT_MS);
    if (signal?.aborted) return aborted();
    signal?.addEventListener('abort', aborted);
    waiters.add(done);
  });
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

/** Same request, same key: query order and JSON key order do not matter. */
export function snapshotKey(method, input, body) {
  const url = new URL(input, 'http://snapshot.local');
  url.searchParams.sort();
  const query = url.searchParams.toString();
  const key = `${method} ${decodeURIComponent(url.pathname)}${query ? `?${query}` : ''}`;
  if (!body) return key;
  let parsed;
  try { parsed = canonical(JSON.parse(body)); } catch { return key; }
  return Object.keys(parsed).length ? `${key} ${JSON.stringify(parsed)}` : key;
}

/** Bundled response for this request, or null when there is none. */
export async function loadSnapshot(method, input, body) {
  try {
    index ??= fetch('/snapshots/index.json').then((r) => {
      if (!r.ok) throw new Error('No snapshot index');
      return r.json();
    });
    const file = (await index).files[snapshotKey(method, input, body)];
    if (!file) return null;
    const response = await fetch(`/snapshots/${file}`);
    if (!response.ok) return null;
    return new Response(await response.text(), {
      headers: { 'Content-Type': 'application/json', 'X-Data-Source': 'snapshot' },
    });
  } catch {
    index = null; // allow a retry on the next request
    return null;
  }
}

export const isSample = (response) => response?.headers?.get?.('X-Data-Source') === 'sample';
export const isSnapshot = (response) => response?.headers?.get?.('X-Data-Source') === 'snapshot';

/** The panel a request fills: the same route with another id replaces the same panel. */
function slot(method, input) {
  const { pathname } = new URL(input, 'http://snapshot.local');
  return `${method} ${pathname.replace(/\/(treemap|subreddit|narrative|events)\/(?!map(?:\/|$))[^/]+/, '/$1/*')}`;
}

/** Record whether the latest answer for a panel is a saved copy, so the page can say so. */
export function noteAnswer(method, input, isSaved, isSampled = false) {
  const key = slot(method, input);
  if (isSaved && method === 'GET') servedSnapshot = true;
  if (saved.has(key) === isSaved && samples.has(key) === isSampled) return;
  if (isSaved) saved.add(key); else saved.delete(key);
  if (isSampled) samples.add(key); else samples.delete(key);
  publish();
}

/** The page closed or replaced the panel these requests filled. */
export function forgetSaved(method, ...inputs) {
  inputs.forEach((input) => noteAnswer(method, input, false));
}

/** Nothing saved is on screen any more, for example after opening another page. */
export function clearSaved() {
  if (!saved.size) return;
  saved = new Set();
  samples = new Set();
  publish();
}
