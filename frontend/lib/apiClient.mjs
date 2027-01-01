import {
  GRACE_MS, getBackendState, isAwake, isWakeEnabled, loadSnapshot, markStarting, noteAnswer, noteAwake, recheckIfQuiet, whenReady,
} from './backendWake.mjs';
import { sampleAnswer } from './sampleAnswers.mjs';

// Statuses the host or proxy returns while the backend is down.
const ASLEEP = new Set([502, 503, 504]);

async function send(input, init, timeoutMs) {
  if (!timeoutMs) return fetch(input, init);
  const limit = AbortSignal.timeout(timeoutMs);
  return fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit });
}

/** Live data when the backend is awake, a bundled snapshot while it starts. */
async function read(input, init, timeoutMs) {
  if (!isWakeEnabled()) return send(input, init, timeoutMs);
  const method = String(init.method || 'GET').toUpperCase();
  const live = async () => {
    const response = await send(input, init, timeoutMs);
    if (response.ok) { noteAwake(); noteAnswer(method, input, false); }
    return response;
  };
  recheckIfQuiet();

  if (getBackendState().phase === 'ready') {
    let failure;
    try {
      const response = await live();
      if (!ASLEEP.has(response.status)) return response;
      failure = response;
    } catch (error) {
      if (init.signal?.aborted) throw error;
      failure = error;
    }
    // One failing route is not a sleeping backend: ask before switching the whole app over.
    if (getBackendState().phase === 'ready') {
      if (await isAwake()) {
        if (failure?.name === 'TimeoutError') throw failure;
        return live();
      }
      markStarting();
    }
  }

  // Starting. A backend that is already warm answers within the grace period.
  const { startedAt } = getBackendState();
  const grace = Math.max(0, startedAt + GRACE_MS - Date.now());
  const snapshotLoad = loadSnapshot(method, input);
  if (grace > 0) await Promise.race([whenReady(init.signal), new Promise((resolve) => setTimeout(resolve, grace))]);
  if (getBackendState().phase !== 'ready') {
    const snapshot = await snapshotLoad;
    if (getBackendState().phase !== 'ready') {
      if (snapshot) { noteAnswer(method, input, true); return snapshot; }
      await whenReady(init.signal);
    }
  }
  return live();
}

/**
 * fetch for the project API. Rejects with a readable message on HTTP errors.
 * timeoutMs limits the live request only, not the time spent waiting for the backend to start.
 * liveOnly makes a POST wait for the backend even when a sample or snapshot is available.
 */
export async function apiFetch(input, { timeoutMs, liveOnly = false, ...init } = {}) {
  const method = String(init.method || 'GET').toUpperCase();
  const work = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  let requestInit = init;
  if (work) {
    const origin = globalThis.location?.origin;
    const target = new URL(input, origin || 'http://localhost');
    const trusted = [origin, process.env.NEXT_PUBLIC_API_URL, process.env.NEXT_PUBLIC_API_BASE_URL]
      .filter(Boolean).map((value) => new URL(value).origin);
    if (!trusted.includes(target.origin) || !target.pathname.startsWith('/api/')) {
      throw new Error('Analysis requests require the same-origin API or a configured backend origin.');
    }
    recheckIfQuiet();
    if (!liveOnly && isWakeEnabled() && getBackendState().phase !== 'ready') {
      const saved = await loadSnapshot(method, input, init.body);
      if (saved && getBackendState().phase !== 'ready') { noteAnswer(method, input, true); return saved; }
      const sample = await sampleAnswer(input, init.body, async (path) => (await loadSnapshot('GET', path))?.json());
      if (sample && getBackendState().phase !== 'ready') {
        noteAnswer(method, input, true, true);
        return Response.json(sample, { headers: { 'X-Data-Source': 'sample' } });
      }
    }
    requestInit = { ...init, credentials: 'omit', redirect: 'error' };
  }
  if (work) await whenReady(init.signal);
  let response;
  try {
    response = work ? await send(input, requestInit, timeoutMs) : await read(input, requestInit, timeoutMs);
  } catch (error) {
    if (work && !init.signal?.aborted) void isAwake().then((awake) => { if (!awake) markStarting(); });
    throw error;
  }
  if (work && response.ok) { noteAwake(); noteAnswer(method, input, false); }
  // Work is never resent on its own, but the app should notice that the backend went away.
  if (work && ASLEEP.has(response.status)) void isAwake().then((awake) => { if (!awake) markStarting(); });
  if (!response.ok) {
    let detail;
    try { detail = (await response.clone().json()).detail; } catch { /* non-JSON proxy response */ }
    if (Array.isArray(detail)) detail = detail.map((item) => item.msg).join('; ');
    const error = new Error(typeof detail === 'string' ? detail : `API request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return response;
}
