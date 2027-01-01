"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { reportMarkdown } from "../lib/reportMarkdown.mjs";

/** An AI-written report: headings, lists and tables. Text size comes from the parent. */
export default function AiReport({ children, accent = "#FFB800", streaming = false }) {
  const heading = ({ children: title }) => (
    <h3 className="mt-6 mb-2 border-b border-white/10 pb-1 font-bold uppercase tracking-wider first:mt-0" style={{ color: accent }}>
      {title}
    </h3>
  );
  return (
    <div className="leading-relaxed text-white/80 break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        disallowedElements={streaming ? ["a", "img"] : undefined}
        unwrapDisallowed
        components={{
          h1: heading, h2: heading, h3: heading,
          h4: ({ children: title }) => <h4 className="mt-4 mb-1 font-bold text-white">{title}</h4>,
          p: ({ children: text }) => <p className="mb-3 last:mb-0">{text}</p>,
          strong: ({ children: text }) => <strong className="font-semibold text-white">{text}</strong>,
          ul: ({ children: items }) => <ul className="mb-3 list-disc space-y-1 pl-5">{items}</ul>,
          ol: ({ children: items, start }) => <ol start={start} className="mb-3 list-decimal space-y-1 pl-5">{items}</ol>,
          hr: () => <hr className="my-4 border-white/10" />,
          a: ({ href, children: text }) => (
            <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2" style={{ color: accent }}>{text}</a>
          ),
          table: ({ children: rows }) => (
            <div className="mb-4 overflow-x-auto border border-white/25">
              <table className="w-full min-w-[480px] border-collapse text-left">{rows}</table>
            </div>
          ),
          thead: ({ children: rows }) => <thead className="bg-white/10">{rows}</thead>,
          tr: ({ children: cells }) => <tr className="even:bg-white/[0.03]">{cells}</tr>,
          th: ({ children: text, style }) => (
            <th className="border border-white/25 px-3 py-2 align-top font-semibold" style={{ ...style, color: accent }}>{text}</th>
          ),
          td: ({ children: text, style }) => <td className="border border-white/20 px-3 py-2 align-top" style={style}>{text}</td>,
        }}
      >
        {reportMarkdown(children)}
      </ReactMarkdown>
    </div>
  );
}
