"use client";

import { apiFetch } from '../../lib/apiClient.mjs';
import { forgetSaved, isSample } from '../../lib/backendWake.mjs';
import { useEffect, useRef, useState, useCallback } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export default function IntelligenceBrief({ subreddit = "politics" }) {
  const [brief, setBrief] = useState("");
  const [sample, setSample] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);

  const currentSubreddit = useRef(subreddit);
  useEffect(() => {
    currentSubreddit.current = subreddit;
    setBrief(""); setError(""); setLoading(false);
    return () => forgetSaved("POST", "/api/intelligence-brief");
  }, [subreddit]);

  const fetchBrief = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await apiFetch("/api/intelligence-brief", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subreddit }),
      });
      const json = await res.json();
      if (currentSubreddit.current !== subreddit) return;
      setSample(isSample(res));
      setBrief(json.brief || "No brief returned.");
    } catch (err) {
      if (currentSubreddit.current === subreddit) setError(err.message || "Brief generation failed.");
    } finally {
      if (currentSubreddit.current === subreddit) setLoading(false);
    }
  }, [subreddit]);

  return (
    <div className="h-full flex flex-col">
      {/* Header Controls */}
      <div className="border-b border-[#1B2330] pb-4 mb-2 flex items-center justify-between">
        <button type="button" disabled={loading} onClick={fetchBrief} className="text-xs text-blue-300 disabled:opacity-50">Generate brief</button>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 border border-[#1d4ed8]/30 px-2 py-1">
            <span className="w-1.5 h-1.5 bg-[#3b82f6] rounded-full" />
            <span className="text-[9px] font-mono text-[#3b82f6]">{!brief ? "BRIEF" : sample ? "SAMPLE" : "AI GENERATED"}</span>
          </div>
          <button
            onClick={() => setExpanded(!expanded)}
            className="text-[9px] font-mono text-[#52525b] hover:text-white border border-[#27272a] hover:border-[#52525b] px-2 py-1 transition-colors"
          >
            {expanded ? "COLLAPSE" : "EXPAND"}
          </button>
        </div>
      </div>

      {/* Content */}
      <div
        className={`px-6 py-5 overflow-hidden transition-all duration-500 ${expanded ? "max-h-[9999px]" : "max-h-96"
          }`}
      >
        {error && <p role="alert" className="mb-3 text-sm text-red-300">{error}</p>}
        {!brief && !loading && !error && <p className="text-sm text-slate-400">Generate a brief for this community.</p>}
        {loading ? (
          <div className="flex items-center gap-3 py-8">
            <div className="w-4 h-4 border border-[#3b82f6] border-t-transparent rounded-full animate-spin flex-shrink-0" />
            <p className="text-[10px] font-mono text-[#3b82f6] animate-pulse tracking-widest">
              SYNTHESIZING INTELLIGENCE BRIEF...
            </p>
          </div>
        ) : (
          <div className="prose-intelligence">
            <ReactMarkdown remarkPlugins={[remarkGfm]}
              components={{
                h1: ({ children }) => (
                  <h1 className="text-base font-mono font-bold text-white tracking-wider uppercase mb-4 pb-2 border-b border-[#1f1f23]">
                    {children}
                  </h1>
                ),
                h2: ({ children }) => (
                  <h2 className="text-xs font-mono font-bold text-[#60a5fa] tracking-widest uppercase mt-6 mb-2">
                    ▸ {children}
                  </h2>
                ),
                h3: ({ children }) => (
                  <h3 className="text-xs font-mono font-semibold text-[#a1a1aa] uppercase mt-4 mb-1">
                    {children}
                  </h3>
                ),
                p: ({ children }) => (
                  <p className="text-[12px] font-sans text-[#D1D5DB] leading-relaxed mb-4">
                    {children}
                  </p>
                ),
                strong: ({ children }) => (
                  <strong className="text-[#00E5FF] font-semibold">{children}</strong>
                ),
                ul: ({ children }) => (
                  <ul className="space-y-2 mb-4 ml-2">{children}</ul>
                ),
                li: ({ children }) => (
                  <li className="text-[12px] font-sans text-[#D1D5DB] flex items-start">
                    <span>{children}</span>
                  </li>
                ),
                table: ({ children }) => (
                  <div className="overflow-x-auto my-4 border border-white/25">
                    <table className="w-full border-collapse text-xs font-mono">
                      {children}
                    </table>
                  </div>
                ),
                thead: ({ children }) => (
                  <thead className="bg-white/10">{children}</thead>
                ),
                th: ({ children }) => (
                  <th className="border border-white/25 text-left align-top py-2 px-3 text-[9px] text-[#3b82f6] tracking-widest uppercase">
                    {children}
                  </th>
                ),
                td: ({ children }) => (
                  <td className="border border-white/20 align-top py-2 px-3 text-[#a1a1aa]">
                    {children}
                  </td>
                ),
                tr: ({ children }) => (
                  <tr className="hover:bg-[#111113] transition-colors">{children}</tr>
                ),
                hr: () => <hr className="border-[#1f1f23] my-4" />,
                em: ({ children }) => (
                  <em className="text-[#52525b] not-italic text-[10px]">{children}</em>
                ),
                code: ({ children }) => (
                  <code className="text-[#3b82f6] bg-[#0f172a] px-1.5 py-0.5 text-[10px]">
                    {children}
                  </code>
                ),
                a: ({ node, ...props }) => (
                  <a
                    className="text-[#3b82f6] hover:text-[#60a5fa] underline decoration-[#1e3a8a] hover:decoration-[#3b82f6] underline-offset-2 transition-colors cursor-pointer"
                    target="_blank"
                    rel="noopener noreferrer"
                    {...props}
                  />
                ),
              }}
            >
              {brief}
            </ReactMarkdown>
          </div>
        )}
      </div>

      {/* Fade + expand hint */}
      {!expanded && !loading && (
        <div className="relative">
          <div className="absolute -top-16 left-0 right-0 h-16 bg-gradient-to-t from-[#0c0c0e] to-transparent pointer-events-none" />
          <div className="border-t border-[#1f1f23] px-4 py-2 text-center">
            <button
              onClick={() => setExpanded(true)}
              className="text-[9px] font-mono text-[#3b82f6] hover:text-white transition-colors tracking-widest"
            >
              ↓ READ FULL INTELLIGENCE BRIEF
            </button>
          </div>
        </div>
      )}

    </div>
  );
}
