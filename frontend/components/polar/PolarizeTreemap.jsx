"use client";
import { useEffect, useRef, useState } from "react";
import * as d3 from "d3";
import { apiFetch } from "@/lib/apiClient.mjs";
import { useBackend } from "@/lib/useBackend";
import SourceDetailModal from "./SourceDetailModal";

const CATEGORY_COLORS = {
  News: "#FFB800",
  Blogs: "#D4AF37",
  Advocacy: "#8B7500",
  Research: "#a39171",
  Government: "#C0A000",
};

export default function PolarizeTreemap({ subreddit = "politics" }) {
  const svgRef = useRef(null);
  const containerRef = useRef(null);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const { version } = useBackend();
  const [selectedSource, setSelectedSource] = useState(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [currentView, setCurrentView] = useState("root");
  const [currentCategory, setCurrentCategory] = useState(null);
  const [dimensions, setDimensions] = useState({ width: 600, height: 400 });

  useEffect(() => {
    const obs = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setDimensions({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        });
      }
    });
    if (containerRef.current) obs.observe(containerRef.current);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    setCurrentView("root");
    setCurrentCategory(null);
    setData(null);
    setLoading(true);
  }, [subreddit]);

  // Runs again when live data replaces a snapshot, without leaving the open category.
  useEffect(() => {
    if (!subreddit) return undefined;
    let stale = false;
    apiFetch(`/api/treemap/${subreddit}`)
      .then((res) => res.json())
      .then((json) => {
        if (stale) return;
        if (!json?.children?.length) throw new Error(`No sources recorded for ${subreddit}.`);
        setData(json);
        setError("");
      })
      .catch((err) => { if (!stale) setError(err.message); })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [subreddit, version]);

  useEffect(() => {
    if (!data || !svgRef.current || dimensions.width === 0) return;
    drawTreemap();
  }, [data, dimensions, currentView, currentCategory]);

  const drawTreemap = () => {
    const { width, height: containerHeight } = dimensions;
    if (!width || !containerHeight) return;

    const svg = d3.select(svgRef.current);
    svg.selectAll("*").remove();

    let displayData;
    let isUniform = true;

    if (currentView === "root") {
      // Aggregate into category nodes
      displayData = {
        name: data.name,
        children: data.children.map((c) => ({
          name: c.name,
          loc: c.children.reduce((sum, child) => sum + (child.loc || 0), 0),
          sourceCount: c.children.length,
          category: c.name
        }))
      };
    } else {
      const cat = data.children.find((c) => c.name === currentCategory);
      displayData = cat ? { name: cat.name, children: cat.children } : data;
    }

    const root = d3
      .hierarchy(displayData)
      .sum(() => 1) // Uniform size for all mentioned sources
      .sort((a, b) => b.value - a.value);

    // Calculate dynamic height for large categories
    const leafCount = root.leaves().length;
    let drawHeight = containerHeight;
    if (currentView === "category" && leafCount > 12) {
      const columns = width > 1000 ? 5 : width > 700 ? 4 : 3;
      const rows = Math.ceil(leafCount / columns);
      drawHeight = Math.max(containerHeight, rows * 110);
    }

    svg.attr("width", "100%")
      .attr("height", drawHeight)
      .attr("viewBox", `0 0 ${width} ${drawHeight}`);

    d3.treemap()
      .size([width, drawHeight])
      .paddingInner(2)
      .tile(d3.treemapBinary)(root);

    const cells = svg
      .selectAll(".cell")
      .data(root.leaves())
      .join("g")
      .attr("class", "cell")
      .attr("transform", (d) => `translate(${d.x0},${d.y0})`)
      .style("cursor", "pointer")
      .on("click", (_, d) => {
        if (currentView === "root") {
          setCurrentView("category");
          setCurrentCategory(d.data.name);
        } else {
          setSelectedSource({
            ...d.data,
            category: currentCategory
          });
          setIsModalOpen(true);
        }
      });

    cells
      .append("rect")
      .attr("width", (d) => Math.max(0, d.x1 - d.x0))
      .attr("height", (d) => Math.max(0, d.y1 - d.y0))
      .attr("fill", (d) => {
        const cat = currentView === "root" ? d.data.name : (d.data.category || currentCategory);
        return CATEGORY_COLORS[cat] || "#FFB800";
      })
      .attr("fill-opacity", 0.6)
      .attr("stroke", "#FFB800")
      .attr("stroke-opacity", 0.3)
      .attr("stroke-width", 1.5);

    cells
      .append("title")
      .text((d) => currentView === "root" ? `${d.data.name}: ${d.data.sourceCount} sources, ${d.data.loc} refs` : `${d.data.name} (${d.data.loc} refs)`);

    cells
      .append("text")
      .attr("x", 10)
      .attr("y", 24)
      .attr("fill", "white")
      .attr("font-size", 12)
      .attr("font-family", "Inter")
      .attr("font-weight", "700")
      .attr("pointer-events", "none")
      .text((d) => {
        const w = d.x1 - d.x0;
        const name = d.data.name;
        // Ensure text is always visible, though we might still truncate very long names
        const limit = Math.max(8, Math.floor(w / 8.5));
        return name.length > limit ? name.slice(0, limit) + "…" : name;
      });

    cells
      .filter((d) => (d.x1 - d.x0) > 60 && (d.y1 - d.y0) > 50)
      .append("text")
      .attr("x", 10)
      .attr("y", 42)
      .attr("fill", "rgba(255,255,255,0.4)")
      .attr("font-size", 10)
      .attr("font-family", "JetBrains Mono")
      .attr("pointer-events", "none")
      .text((d) => currentView === "root" ? `${d.data.sourceCount} SOURCES / ${d.data.loc} REFS` : `${d.data.loc} REFS`);
  };

  return (
    <div className="h-full flex flex-col bg-[#0a0806]/40 font-inter">
      <div className="px-4 py-3 flex items-center justify-between border-b border-white/5 bg-black/20">
        <div className="flex items-center gap-3">
          <button
            onClick={() => { setCurrentView("root"); setCurrentCategory(null); }}
            className={`text-[10px] uppercase tracking-widest font-mono transition-colors ${currentView === "root" ? "text-[#FFB800]" : "text-white/40 hover:text-white"
              }`}
          >
            r/{subreddit}
          </button>
          {currentCategory && (
            <>
              <span className="text-white/20 font-mono text-xs">/</span>
              <span className="text-[10px] uppercase tracking-widest font-mono text-[#8B7500]">
                {currentCategory}
              </span>
            </>
          )}
        </div>

        {currentView === "category" && (
          <button
            onClick={() => { setCurrentView("root"); setCurrentCategory(null); }}
            className="text-[10px] uppercase font-bold text-[#FFB800] flex items-center gap-1 hover:underline"
          >
            ← Back to Categories
          </button>
        )}
      </div>

      <div ref={containerRef} className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
        {!data && (
          <p role="status" className="p-4 text-xs text-white/50">{loading ? "Loading sources..." : error}</p>
        )}
        <svg ref={svgRef} className="block w-full" />
      </div>

      <SourceDetailModal
        key={subreddit}
        source={selectedSource}
        isOpen={isModalOpen}
        subreddit={subreddit}
        onClose={() => setIsModalOpen(false)}
      />
    </div>
  );
}
