"use client";

import { memo, useDeferredValue, useEffect, useRef, useState } from "react";
import AiReport from "../../components/AiReport";
import { askAgent, historyOf } from "../../lib/chatStream.mjs";
import { useBackend } from "../../lib/useBackend";

// The snapshot script and its tests read this list. The console always requests live answers.
const EXAMPLES = [
  "Which subreddit has the highest echo-chamber lift in the dataset?",
  "What data do you have, and which dates does it cover?",
  "What was the biggest spike in posts, and what was in the news then?",
  "Which narratives spread the furthest, and who posted them first?",
];
const STEP_NAMES = { dataset: "Dataset", web: "Web", globe: "Globe" };
const STEP_COLORS = { dataset: "#FFB800", web: "#FFD54F", globe: "#C9A227" };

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

function Panel({ title, badge, expanded, onToggle, children }) {
  const dialog = useRef(null);
  useEffect(() => {
    if (expanded) dialog.current.showModal();
  }, [expanded]);

  const content = (
    <>
      <div className="flex flex-shrink-0 items-center gap-3 px-4 pb-2 pt-4">
        <div className="h-6 w-1.5 bg-[#FFB800] shadow-[0_0_15px_rgba(255,184,0,0.3)]" />
        <h2 className="font-manrope text-[11px] font-black uppercase tracking-[0.15em] text-white/90">{title}</h2>
        {badge && <span className="ml-auto border border-[#FFB800]/20 bg-[#FFB800]/10 px-2 py-0.5 font-mono text-[9px] font-bold text-[#FFB800]">{badge}</span>}
        <button type="button" aria-label={`${expanded ? "Restore" : "Maximize"} ${title}`} onClick={onToggle}
          className={`p-2 text-white/40 hover:text-[#FFB800] ${expanded ? "ml-auto" : ""}`}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d={expanded ? "M5 5l14 14M19 5L5 19" : "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"} />
          </svg>
        </button>
      </div>
      <div className="custom-scrollbar m-2 min-h-0 flex-1 overflow-auto border border-white/[0.03] bg-black/20">
        {children}
      </div>
    </>
  );
  if (!expanded) {
    return <section className="flex min-h-0 min-w-0 flex-col border border-[#FFB800]/[0.08] bg-[#0a0806]/40 backdrop-blur-xl">{content}</section>;
  }
  return (
    <dialog ref={dialog} aria-label={title} onCancel={onToggle}
      onClick={(event) => { if (event.target === dialog.current) onToggle(); }}
      className="m-auto h-[92dvh] w-[95vw] max-w-6xl bg-[#0a0806] text-white backdrop:bg-black/90 backdrop:backdrop-blur-xl">
      <div className="flex h-full flex-col border border-[#FFB800]/[0.08]">{content}</div>
    </dialog>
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

const Answer = memo(function Answer({ result, debug }) {
  const evidence = result.evidence || [];
  const sources = (result.sources || evidence.filter((item) => item.type === "web"))
    .filter((item) => /^https?:\/\//i.test(item.url));
  const steps = result.steps || evidence.filter((item) => item.type === "sql").map((item) => ({
    kind: "dataset", text: item.description, sql: item.query, row_count: item.row_count,
  }));
  const range = result.dataset?.date_range;
  return (
    <>
      <AiReport>{result.answer}</AiReport>
      {sources.length > 0 && <Sources sources={sources} />}
      {steps.length > 0 && <Steps steps={steps} />}
      {debug && (
        <div className="mt-4 space-y-2 border-t border-white/10 pt-3 font-mono text-[11px] text-white/60">
          <p>{[result.answer_mode, result.retrieval?.model, result.retrieval?.web && `Web search: ${result.retrieval.web}`].filter(Boolean).join(" · ")}</p>
          {range?.start && range?.end && <p>Dataset coverage: {range.start} to {range.end}</p>}
          {evidence.length > 0 && (
            <details>
              <summary className="cursor-pointer text-[#FFB800]">View evidence</summary>
              <pre className="mt-2 max-h-80 overflow-auto bg-black/30 p-3">{JSON.stringify(evidence, null, 2)}</pre>
            </details>
          )}
        </div>
      )}
    </>
  );
});

export default function ChatbotPage() {
  const [draft, setDraft] = useState(EXAMPLES[0]);
  const [turns, setTurns] = useState([]);
  const [debug, setDebug] = useState(false);
  const [webSearch, setWebSearch] = useState(true);
  const [maximized, setMaximized] = useState(null);
  const { phase } = useBackend();
  const request = useRef(null);
  const input = useRef(null);
  const latest = useRef(null);
  const current = turns.at(-1);
  const loading = Boolean(current && !current.result && !current.error);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (maximized === "query") return;
    latest.current?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }, [current?.id, maximized]);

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
    if (maximized === "query") setMaximized(null);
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
    <div className="flex min-h-dvh flex-col bg-[#0a0806] font-inter text-[#e6eaf0] lg:h-dvh lg:overflow-hidden">
      <header className="flex flex-shrink-0 items-center gap-3 border-b border-white/5 bg-black/30 py-5 pl-[4.5rem] pr-4 sm:gap-6 sm:pr-8">
        <div className="hidden h-10 w-1 bg-white shadow-[0_0_16px_rgba(255,184,0,0.45)] sm:block" />
        <div>
          <div className="mb-1 flex items-center gap-3 font-mono text-[10px] font-bold uppercase">
            <span className="tracking-[0.18em] text-[#ac9000] sm:tracking-[0.4em]">System.Narrative.Chatbot</span>
            <span className="hidden h-px w-12 bg-white/10 sm:block" />
            <span className="hidden h-1.5 w-1.5 animate-ping rounded-full bg-[#FFB800] motion-reduce:animate-none sm:block" />
            <span className="hidden text-white/50 sm:block">{phase === "starting" ? "Backend starting" : "Inference Loop Active"}</span>
          </div>
          <h1 className="text-xl font-black uppercase leading-none tracking-tighter text-white sm:text-3xl">Chatbot Intelligence Console</h1>
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col p-3 sm:p-4">
        <div className="mb-4 flex flex-shrink-0 items-center gap-2 pb-2">
          {EXAMPLES.map((item, idx) => (
            <button key={item} type="button" title={item} aria-pressed={draft === item} onClick={() => setDraft(item)}
              className={`border px-3 py-1.5 font-mono text-xs uppercase tracking-widest sm:px-4 ${draft === item
                ? "border-[#FFB800] bg-[#FFB800] font-bold text-black" : "border-white/10 text-white/55 hover:border-white/30 hover:text-white"}`}>
              Q{idx + 1}
            </button>
          ))}
          {current && <button type="button" onClick={startOver} className="ml-auto border border-white/15 px-2 py-1.5 font-mono text-xs text-white/70 hover:border-[#FFB800]/60 hover:text-white">New chat</button>}
        </div>

        <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] lg:grid-rows-1">
          <Panel title="Query Console" badge={webSearch ? "DATASET + WEB" : "DATASET_CHAT"}
            expanded={maximized === "query"} onToggle={() => setMaximized(maximized ? null : "query")}>
            <form className="flex min-h-full flex-col gap-3 p-4" onSubmit={(event) => { event.preventDefault(); ask(draft); }}>
              <textarea
                ref={input} value={draft} rows={7} maxLength={4000} aria-label="Your question"
                placeholder={current ? "Ask a follow-up" : "Ask about the data or the news"}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    ask(draft);
                  }
                }}
                className={`w-full resize-none border border-white/15 bg-black/30 px-3 py-2 text-sm text-white focus:border-[#FFB800]/70 focus:outline-none ${maximized === "query" ? "flex-1" : "h-24 lg:h-auto"}`}
              />
              <div className="grid grid-cols-2 gap-2 min-[380px]:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4">
                {EXAMPLES.map((item, idx) => (
                  <button key={item} type="button" title={item} onClick={() => setDraft(item)}
                    className="border border-white/15 px-1 py-1 text-[10px] text-white/65 hover:border-[#FFB800]/50 hover:text-white">
                    EXAMPLE {idx + 1}
                  </button>
                ))}
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 font-mono text-[10px] uppercase tracking-[0.14em] text-white/60">
                <input className="accent-[#FFB800]" type="checkbox" checked={debug} onChange={(event) => setDebug(event.target.checked)} />
                Debug Mode
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 font-mono text-[10px] uppercase tracking-[0.14em] text-white/60">
                <input className="accent-[#FFB800]" type="checkbox" checked={webSearch} onChange={(event) => setWebSearch(event.target.checked)} />
                Web Search
              </label>
              {loading ? (
                <button type="button" onClick={() => request.current?.abort()} className="mt-auto border border-white/25 px-4 py-2 text-sm font-bold uppercase tracking-[0.16em] text-white hover:border-white/60">Stop</button>
              ) : (
                <button type="submit" disabled={!draft.trim()} className="mt-auto border border-[#FFB800]/50 bg-[#FFB800]/10 px-4 py-2 text-sm font-black uppercase tracking-[0.16em] text-[#FFB800] hover:bg-[#FFB800]/20 disabled:opacity-50">Run Query</button>
              )}
            </form>
          </Panel>

          <Panel title="Answer" expanded={maximized === "answer"} onToggle={() => setMaximized(maximized ? null : "answer")}>
            {!current && <p className="min-h-64 p-4 text-sm text-white/50">Ask a query to get a grounded response.</p>}
            {turns.map((turn) => (
              <article key={turn.id} ref={turn === current ? latest : null}
                className="mx-auto max-w-3xl space-y-4 break-words px-4 py-5 text-[15px] last:min-h-full sm:px-6">
                <div className="flex justify-end">
                  <p className="max-w-[85%] whitespace-pre-wrap border border-[#FFB800]/25 bg-[#FFB800]/10 px-4 py-3 leading-relaxed text-white">
                    {turn.query}
                  </p>
                </div>
                <div className="border-l-2 border-[#FFB800]/60 pl-4 sm:pl-5">
                  {turn.result ? <Answer result={turn.result} debug={debug} /> : turn.error ? (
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
          </Panel>
        </div>
      </main>
    </div>
  );
}
