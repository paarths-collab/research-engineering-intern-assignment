"use client";

import { memo, useDeferredValue, useEffect, useRef, useState } from "react";
import AiReport from "../../components/AiReport";
import { askAgent, historyOf } from "../../lib/chatStream.mjs";
import { useBackend } from "../../lib/useBackend";
import { apiFetch } from "../../lib/apiClient.mjs";

const EXAMPLES = [
  "What data do you have, and which dates does it cover?",
  "Which subreddit has the highest echo-chamber lift in the dataset?",
  "What was the biggest spike in posts, and what was in the news then?",
  "Which narratives spread the furthest, and who posted them first?",
];
const STEP_NAMES = { dataset: "Dataset", web: "Web", globe: "Globe" };
const STEP_COLORS = { dataset: "#FFB800", web: "#FFD54F", globe: "#C9A227" };

const readable = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } };

function Steps({ steps }) {
  return (
    <details className="group mt-5 border border-white/10 bg-black/20">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 font-mono text-[11px] text-white/60 transition-colors hover:text-white focus-visible:outline focus-visible:outline-1 focus-visible:outline-[#FFB800] [&::-webkit-details-marker]:hidden">
        <span className="inline-block text-[#FFB800] transition-transform group-open:rotate-90" aria-hidden="true">›</span>
        How I found this: {steps.length} {steps.length === 1 ? "step" : "steps"}
      </summary>
      <ol className="space-y-3 border-t border-white/10 px-3 py-3">
        {steps.map((step, index) => (
          <li key={index} className="flex gap-3 text-[13px] leading-relaxed">
            <span className="w-16 flex-shrink-0 pt-0.5 font-mono text-[10px] uppercase tracking-wider" style={{ color: STEP_COLORS[step.kind] }}>
              {STEP_NAMES[step.kind]}
            </span>
            <div className="min-w-0 flex-1 text-white/75">
              {step.kind === "web" ? `Searched for “${step.text}”` : step.text}
              {step.kind === "dataset" ? <span className="text-white/45"> · {step.row_count} {step.row_count === 1 ? "row" : "rows"}</span> : null}
              {step.sql ? (
                <details className="mt-1">
                  <summary className="cursor-pointer font-mono text-[10px] text-white/45 hover:text-white/80">Show query</summary>
                  <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words border border-white/10 bg-black/40 p-3 font-mono text-[11px] leading-relaxed text-white/70">{step.sql}</pre>
                </details>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </details>
  );
}

function Sources({ sources }) {
  return (
    <div className="mt-5">
      <h3 className="mb-2 font-mono text-[10px] uppercase tracking-[0.14em] text-white/50">Web sources</h3>
      <ul className="flex flex-wrap gap-2">
        {sources.map((source) => (
          <li key={source.url} className="min-w-0 max-w-full">
            <a
              href={source.url} target="_blank" rel="noopener noreferrer" title={source.title}
              className="flex max-w-[280px] flex-col border border-white/10 bg-black/20 px-3 py-2 transition-colors hover:border-[#FFB800]/60 focus-visible:border-[#FFB800] focus-visible:outline-none"
            >
              <span className="truncate text-xs text-white/80">{(source.title || source.url).replace(/^https?:\/\/(www\.)?/, "")}</span>
              <span className="truncate font-mono text-[10px] text-[#FFB800]/80">{host(source.url)}</span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Working({ status, preview }) {
  const [seconds, setSeconds] = useState(0);
  const text = useDeferredValue(preview);
  useEffect(() => {
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <>
      <div role="status" className="flex items-center gap-3 text-sm text-white/60">
        <span className="flex gap-1" aria-hidden="true">
          {[0, 1, 2].map((dot) => (
            <span key={dot} className="h-1.5 w-1.5 animate-pulse bg-[#FFB800] motion-reduce:animate-none" style={{ animationDelay: `${dot * 200}ms` }} />
          ))}
        </span>
        {status}
        <span aria-hidden="true" className="font-mono text-xs tabular-nums text-white/40">{seconds}s</span>
      </div>
      {preview && text && (
        <div className="mt-4">
          <AiReport streaming>{text}</AiReport>
        </div>
      )}
    </>
  );
}

const Answer = memo(function Answer({ result }) {
  const evidence = result.evidence || [];
  const sources = (result.sources || evidence.filter((item) => item.type === "web"))
    .filter((item) => /^https?:\/\//i.test(item.url));
  const steps = result.steps || evidence.filter((item) => item.type === "sql").map((item) => ({
    kind: "dataset", text: item.description, sql: item.query, row_count: item.row_count,
  }));
  return (
    <>
      <AiReport>{result.answer}</AiReport>
      {sources.length > 0 && <Sources sources={sources} />}
      {steps.length > 0 && <Steps steps={steps} />}
    </>
  );
});

function Welcome({ range, onAsk }) {
  return (
    <div className="mx-auto flex min-h-full max-w-3xl flex-col justify-center py-8">
      <h2 className="font-manrope text-2xl font-extrabold tracking-tight text-white sm:text-3xl">What do you want to know?</h2>
      <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-white/60">
        Ask about the posts, narratives, communities and authors in the dataset, or about anything in the news.
        {range ? ` The Reddit data covers ${readable(range.start)} to ${readable(range.end)}.` : ""}
      </p>
      <ul className="mt-8 grid gap-3 sm:grid-cols-2">
        {EXAMPLES.map((example) => (
          <li key={example}>
            <button
              type="button" onClick={() => onAsk(example)}
              className="h-full w-full border border-white/10 bg-white/[0.02] px-4 py-3.5 text-left text-sm leading-relaxed text-white/75 transition-colors hover:border-[#FFB800]/60 hover:bg-[#FFB800]/5 hover:text-white focus-visible:border-[#FFB800] focus-visible:outline-none"
            >
              {example}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function ChatbotPage() {
  const [draft, setDraft] = useState("");
  const [turns, setTurns] = useState([]);
  const [range, setRange] = useState(null);
  const [webSearch, setWebSearch] = useState(true);
  const { phase, version } = useBackend();
  const request = useRef(null);
  const input = useRef(null);
  const latest = useRef(null);
  const current = turns.at(-1);
  const loading = Boolean(current && !current.result && !current.error);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    // Refresh the date label after a cold start without cancelling an in-flight question.
    const controller = new AbortController();
    apiFetch("/api/chatbot/health", { signal: controller.signal })
      .then((response) => response.json())
      .then(({ dataset_date_range: found }) => { if (found?.start && found?.end) setRange(found); })
      .catch(() => {});
    return () => controller.abort();
  }, [version]);

  useEffect(() => {
    latest.current?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }, [current?.id]);

  async function ask(text, earlier = turns, search = webSearch) {
    const query = text.trim();
    if (!query || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const turn = { id: Date.now(), query, search, status: "Sending the question" };
    const update = (change) => {
      if (request.current === controller) setTurns([...earlier, { ...turn, ...change }]);
    };
    update({});
    setDraft("");
    try {
      const result = await askAgent({ query, webSearch: search, history: historyOf(earlier), signal: controller.signal }, update);
      update({ result });
    } catch (error) {
      update({ error: controller.signal.aborted ? "Stopped." : error.message || "The request failed." });
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  function startOver() {
    request.current?.abort();
    request.current = null;
    setTurns([]);
    setDraft("");
    input.current?.focus();
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[#0a0806] font-inter text-[#e6eaf0]">
      <header className="flex flex-shrink-0 items-center gap-4 border-b border-white/5 bg-black/30 py-4 pl-[4.5rem] pr-4 sm:pr-8">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-black uppercase leading-tight tracking-tight text-white sm:text-2xl">Narrative Agent</h1>
          <p className="truncate font-mono text-[11px] text-white/50">
            {range ? <><span className="hidden sm:inline">Reddit data: </span>{readable(range.start)} to {readable(range.end)}</> : "Reddit data and the web"}
          </p>
        </div>
        {turns.length ? (
          <button
            type="button" onClick={startOver}
            className="ml-auto flex-shrink-0 border border-white/15 px-3 py-2 text-xs font-semibold text-white/70 transition-colors hover:border-[#FFB800]/60 hover:text-white focus-visible:border-[#FFB800] focus-visible:outline-none"
          >
            New chat
          </button>
        ) : null}
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto px-4 sm:px-8">
        {current ? (
          <div className="h-full">
            {turns.map((turn) => (
              <article key={turn.id} ref={turn === current ? latest : null}
                className="mx-auto max-w-3xl space-y-4 break-words px-4 py-5 text-[15px] last:min-h-full sm:px-6">
                <div className="flex justify-end">
                  <p className="max-w-[85%] whitespace-pre-wrap border border-[#FFB800]/25 bg-[#FFB800]/10 px-4 py-3 leading-relaxed text-white">
                    {turn.query}
                  </p>
                </div>
                <div className="border-l-2 border-[#FFB800]/60 pl-4 sm:pl-5">
                  {turn.result ? <Answer result={turn.result} /> : turn.error ? (
                    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-red-300">
                      {turn.error}
                      {turn === current && (
                        <button type="button" onClick={() => ask(turn.query, turns.slice(0, -1), turn.search)}
                          className="border border-red-300/40 px-3 py-1 text-xs text-red-200 hover:bg-red-300/10">Try again</button>
                      )}
                    </div>
                  ) : (
                    <Working status={phase === "starting" ? "Waiting for the live backend" : turn.status} preview={turn.preview} />
                  )}
                </div>
              </article>
            ))}
          </div>
        ) : <Welcome range={range} onAsk={ask} />}
      </main>

      <form
        onSubmit={(event) => { event.preventDefault(); ask(draft); }}
        className="flex-shrink-0 border-t border-white/5 bg-black/30 px-4 pb-4 pt-3 sm:px-8"
      >
        <div className="mx-auto max-w-3xl border border-white/15 bg-black/40 transition-colors focus-within:border-[#FFB800]/70">
          <textarea
            ref={input}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); ask(draft); }
            }}
            rows={2}
            maxLength={4000}
            aria-label="Your question"
            placeholder={turns.length ? "Ask a follow-up" : "Ask about the data or the news"}
            className="block w-full resize-none bg-transparent px-4 pt-3 text-[15px] leading-relaxed text-white placeholder:text-white/35 focus:outline-none"
          />
          <div className="flex items-center justify-between gap-3 px-3 pb-3 pt-1">
            <label className="group flex cursor-pointer select-none items-center gap-2.5 py-1.5 text-xs font-medium text-white/65 hover:text-white">
              <input type="checkbox" role="switch" checked={webSearch} onChange={(event) => setWebSearch(event.target.checked)} className="peer sr-only" />
              <span aria-hidden="true" className="relative h-[18px] w-8 border border-white/25 bg-white/5 transition-colors after:absolute after:left-[2px] after:top-[2px] after:h-3 after:w-3 after:bg-white/50 after:transition-transform after:content-[''] peer-checked:border-[#FFB800] peer-checked:bg-[#FFB800]/20 peer-checked:after:translate-x-[14px] peer-checked:after:bg-[#FFB800] peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[#FFB800]" />
              Web search
            </label>
            {loading ? (
              <button type="button" onClick={() => request.current?.abort()} className="min-w-[72px] border border-white/25 px-4 py-2 text-sm font-bold text-white/80 transition-colors hover:border-white/60 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FFB800]">
                Stop
              </button>
            ) : (
              <button type="submit" disabled={!draft.trim()} className="min-w-[72px] bg-[#FFB800] px-4 py-2 text-sm font-bold text-black transition-colors hover:bg-[#FFD54F] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FFB800] disabled:bg-white/10 disabled:text-white/35">
                Ask
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
