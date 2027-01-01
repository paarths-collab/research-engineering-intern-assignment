import { apiFetch } from './apiClient.mjs';

const NDJSON = 'application/x-ndjson';

export function historyOf(turns) {
  return turns.filter((turn) => turn.result?.answer)
    .flatMap((turn) => [{ role: 'user', text: turn.query }, { role: 'assistant', text: turn.result.answer.slice(0, 4000) }])
    .slice(-10);
}

function checked(result) {
  if (result?.answer_mode === 'out_of_dataset') throw new Error(result.answer);
  if (typeof result?.answer !== 'string' || !result.answer.trim()) {
    throw new Error('The server returned an empty answer. Please try again.');
  }
  return result;
}

/** Network chunks may split a UTF-8 character or contain several events. Only a final result enters history. */
export async function readChatAnswer(response, onProgress) {
  if (!response.headers.get('content-type')?.includes(NDJSON)) return checked(await response.json());
  if (!response.body) throw new Error('The server returned no answer.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let preview = '';
  let result;
  try {
    while (true) {
      const { value, done } = await reader.read();
      const lines = (pending + decoder.decode(value, { stream: !done })).split('\n');
      pending = done ? '' : lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let event;
        try { event = JSON.parse(line); } catch { throw new Error('The answer stream was interrupted. Please try again.'); }
        if (event.type === 'error') throw new Error(event.message || 'The request failed.');
        if (event.type === 'result') result = checked(event.result);
        if (event.type === 'status') {
          // A new tool or provider replaces any preliminary text from the previous step.
          preview = '';
          onProgress({ status: event.message, preview });
        } else if (event.type === 'delta' && typeof event.text === 'string') {
          preview += event.text;
          onProgress({ status: 'Writing the answer', preview });
        }
      }
      if (done) {
        if (result) return result;
        throw new Error('The answer stream ended early. Please try again.');
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function askAgent({ query, webSearch, history, signal }, onProgress) {
  const response = await apiFetch('/api/chatbot/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: NDJSON },
    body: JSON.stringify({ query, web_search: webSearch, history }),
    liveOnly: true,
    signal,
  });
  return readChatAnswer(response, onProgress);
}
