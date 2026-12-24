"use client";

import { apiFetch } from '../../lib/apiClient.mjs';
import { forgetSaved, getBackendState } from "../../lib/backendWake.mjs";
import { useBackend } from "../../lib/useBackend";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { dataProvenance, sourceLabel } from "../../lib/dataProvenance.mjs";
import { normalizePins } from "../../lib/globeData.mjs";

const Globe = dynamic(() => import("react-globe.gl"), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center" style={{ background: "#0a0806" }}>
      <span
        style={{
          color: "#FFB800",
          fontFamily: "monospace",
          fontSize: 11,
          letterSpacing: "0.2em",
          opacity: 0.7,
        }}
      >
        INITIALISING GLOBAL FEED
      </span>
    </div>
  ),
});

const PANEL = {
  background: "rgba(10, 8, 6, 0.42)",
  backdropFilter: "blur(20px)",
  border: "1px solid rgba(255, 184, 0, 0.1)",
  borderRadius: "0px",
};

const INNER = {
  background: "rgba(0, 0, 0, 0.25)",
  border: "1px solid rgba(255, 255, 255, 0.04)",
  borderRadius: "0px",
};


class TimeoutError extends Error {
  constructor(message = "Request timed out") {
    super(message);
    this.name = "TimeoutError";
  }
}

function isAbortLikeError(err) {
  return (
    err?.name === "AbortError" ||
    err?.name === "TimeoutError" ||
    /aborted|timed out/i.test(String(err?.message || ""))
  );
}

function apiUrl(path) {
  // Production requests always use the same-origin rewrite to the Render backend.
  if (process.env.NODE_ENV === "production") return path;
  const base = (process.env.NEXT_PUBLIC_API_BASE_URL || "").trim().replace(/\/$/, "");
  if (!base) return path;

  const normalizedPath = String(path || "").startsWith("/") ? String(path) : `/${String(path || "")}`;

  // Prevent accidental double /api/api/... when NEXT_PUBLIC_API_BASE_URL already includes /api.
  if (base.endsWith("/api") && normalizedPath.startsWith("/api/")) {
    return `${base}${normalizedPath.slice(4)}`;
  }

  return `${base}${normalizedPath}`;
}

async function fetchJson(path, options = {}, timeoutMs = 20000) {
  try {
    const res = await apiFetch(apiUrl(path), {
      ...options,
      timeoutMs,
      headers: {
        "Content-Type": "application/json",
        ...(options.headers || {}),
      },
    });
    return await res.json();
  } catch (err) {
    if (err?.name === "TimeoutError") {
      throw new TimeoutError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  }
}

/** Articles the pipeline already attached to an event. Instant, and uses no search quota. */
async function fetchStoredNews(pin) {
  const event = await fetchJson(`/api/globe/events/${encodeURIComponent(pin.event_id)}`, { method: "GET" }, 20000);
  const articles = (event.news_sources || []).map((source) => ({
    article_id: source.url,
    title: source.title,
    description: source.snippet,
    link: source.url,
    source_name: source.source,
  }));
  return { articles, provenance: dataProvenance({ ...pin, ...event }) };
}

function cleanSentence(value) {
  const raw = String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();

  if (!raw) return "";

  return raw.replace(/^[-*\d).\s]+/, "").trim();
}

function normalizeNewsArticles(payload) {
  const rawArticles = Array.isArray(payload?.articles) ? payload.articles : [];

  if (rawArticles.length > 0) {
    const dedup = new Set();
    return rawArticles
      .map((article) => {
        const title = cleanSentence(article?.title);
        const description = cleanSentence(article?.description);
        const key = `${title}|${article?.link || ""}`;
        if (!title || dedup.has(key)) return null;
        dedup.add(key);

        return {
          ...article,
          title,
          description,
        };
      })
      .filter(Boolean);
  }

  const topicSentences = Array.isArray(payload?.topic_sentences) ? payload.topic_sentences : [];
  return topicSentences
    .map((line, idx) => {
      const title = cleanSentence(line);
      if (!title) return null;
      return {
        article_id: `topic-${idx}`,
        title,
        description: "Context synthesized from correlated Reddit and news intelligence.",
        source_name: "Narrative Context",
        link: null,
      };
    })
    .filter(Boolean);
}

function severityColor(riskLevel) {
  const r = String(riskLevel || "").toLowerCase();
  if (r === "high") return "#FFB800";
  if (r === "medium") return "#F59E0B";
  return "#D97706";
}

function timeAgo(ts) {
  if (!ts) return "";
  const diffMs = Date.now() - new Date(ts).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function buildPinElement(pin, onClick) {
  const root = document.createElement("button");
  root.type = "button";
  root.title = pin.title;
  root.style.pointerEvents = "auto";
  root.style.cursor = "pointer";
  root.style.background = "transparent";
  root.style.border = "none";
  root.style.padding = "0";
  root.style.transform = "translate(-50%, -100%)";
  root.style.display = "flex";
  root.style.alignItems = "center";
  root.style.justifyContent = "center";

  const color = severityColor(pin.risk_level);

  const pinHead = document.createElement("span");
  pinHead.style.width = "14px";
  pinHead.style.height = "14px";
  pinHead.style.borderRadius = "9999px";
  pinHead.style.border = `2px solid ${color}`;
  pinHead.style.background = "#140f08";
  pinHead.style.boxShadow = `0 0 8px ${color}`;

  const pinTail = document.createElement("span");
  pinTail.style.position = "absolute";
  pinTail.style.top = "11px";
  pinTail.style.width = "0";
  pinTail.style.height = "0";
  pinTail.style.borderLeft = "5px solid transparent";
  pinTail.style.borderRight = "5px solid transparent";
  pinTail.style.borderTop = `8px solid ${color}`;
  pinTail.style.filter = "drop-shadow(0 0 4px rgba(255,184,0,0.45))";

  root.appendChild(pinHead);
  root.appendChild(pinTail);
  root.onclick = () => onClick(pin);

  return root;
}

export default function GlobePage() {
  const globeRef = useRef(null);
  const wrapRef = useRef(null);
  const selectedRef = useRef(null);
  const pinsLoadedRef = useRef(false);
  const { version } = useBackend();

  const [viewport, setViewport] = useState({ w: 900, h: 700 });
  const [pins, setPins] = useState([]);
  const [provenance, setProvenance] = useState(null);
  const [newsProvenance, setNewsProvenance] = useState(null);
  const [selected, _setSelected] = useState(null);
  // Keep a ref in sync so fetchPins can read selected without being a dep
  const setSelected = (val) => {
    selectedRef.current = val;
    _setSelected(val);
  };
  const [news, setNews] = useState([]);
  const [globeReady, setGlobeReady] = useState(false);
  const [loadingPins, setLoadingPins] = useState(true);
  const [loadingNews, setLoadingNews] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [pinsError, setPinsError] = useState("");
  const storedNewsRef = useRef(null); // id of the pin whose stored articles are shown
  const [analyzingEvent, setAnalyzingEvent] = useState(false);
  const [aiAnalysis, setAiAnalysis] = useState(null);

  const fetchPins = useCallback(async () => {
    // Later refreshes run behind the pins already on the globe.
    if (!pinsLoadedRef.current) {
      setLoadingPins(true);
    }
    const startTime = Date.now();

    try {
      const data = await fetchJson("/api/globe/events/map", { method: "GET" }, 30000);
      const mapped = normalizePins(data);
      pinsLoadedRef.current = true;
      setPins(mapped);
      setPinsError("");
      setProvenance(dataProvenance(data));

      const cur = selectedRef.current;
      if (cur) {
        const stillThere = mapped.find((p) => p.id === cur.id);
        if (!stillThere) {
          setSelected(null);
          forgetSaved("GET", "/api/globe/events/x");
        }
        if (stillThere && JSON.stringify(stillThere) !== JSON.stringify(cur)) {
          setSelected(stillThere);
        }
      }
    } catch (err) {
      if (!isAbortLikeError(err)) {
        console.error("Failed to load globe pins", err);
      }
      
      const isColdStart = (Date.now() - startTime) > 5000 || [404, 502, 503, 504].includes(err?.status);
      
      if (isColdStart) {
        setPinsError("Backend is waking up (Cold Start)... This may take 30-60 seconds on the first load.");
      } else {
        setPinsError(isAbortLikeError(err) ? "Request timed out while loading event locations." : "Failed to load event locations from backend.");
      }
    } finally {
      setLoadingPins(false);
    }
  }, []);

  const fetchNewsForPin = useCallback(async (pin) => {
    const current = () => selectedRef.current?.id === pin.id;
    storedNewsRef.current = null;
    setLoadingNews(true);
    setNewsProvenance(null);
    setNews([]);
    setErrorMsg("");

    try {
      // Search live only when the event has no stored articles: a search counts toward the daily limit.
      const stored = await fetchStoredNews(pin);
      if (!current()) return;
      if (stored.articles.length > 0 || getBackendState().phase !== "ready") {
        storedNewsRef.current = pin.id;
        setNews(normalizeNewsArticles(stored));
        setNewsProvenance(stored.provenance);
        return;
      }
      const data = await fetchJson(
        "/api/globe/events/news",
        {
          method: "POST",
          body: JSON.stringify({
            latitude: pin.lat,
            longitude: pin.lon,
            limit: 10,
          }),
        },
        25000
      );
      if (!current()) return;
      setNews(normalizeNewsArticles(data));
      setNewsProvenance(dataProvenance(data));
    } catch (err) {
      if (!isAbortLikeError(err)) {
        console.error("Failed to load location news", err);
      }
      if (!current()) return;

      if (isAbortLikeError(err)) {
        setErrorMsg("Request timed out while loading location news.");
        setNews([]);
        return;
      }

      // Backward-compatible fallback: some backends expose event-level news analysis instead.
      if (err?.status === 405 && pin?.event_id) {
        try {
          const fallback = await fetchJson(
            `/api/globe/events/${encodeURIComponent(pin.event_id)}/news-analysis?refresh_cache=true`,
            { method: "POST", body: JSON.stringify({}) },
            30000
          );
          if (!current()) return;
          const normalized = normalizeNewsArticles(fallback);
          setNews(normalized);
          setNewsProvenance(dataProvenance(fallback));
          if (normalized.length === 0) {
            setErrorMsg("No readable headlines were returned for this event.");
          }
          return;
        } catch (fallbackErr) {
          if (!isAbortLikeError(fallbackErr)) {
            console.error("Fallback news-analysis failed", fallbackErr);
          }
          if (!current()) return;
          err = fallbackErr;
        }
      }

      setErrorMsg(err.message || "Could not fetch location news from backend.");
      setNews([]);
    } finally {
      if (current()) setLoadingNews(false);
    }
  }, []);

  // Stored articles opened during start-up move to live data once the backend is up.
  useEffect(() => {
    const pin = selectedRef.current;
    if (!version || !pin || storedNewsRef.current !== pin.id) return;
    fetchStoredNews(pin).then((stored) => {
      if (selectedRef.current?.id !== pin.id || storedNewsRef.current !== pin.id) return;
      setNews(normalizeNewsArticles(stored));
      setNewsProvenance(stored.provenance);
    }).catch((err) => console.error("Stored news not refreshed", err));
  }, [version]);

  const handlePinClick = useCallback(
    async (pin) => {
      if (selected?.id === pin.id) return; // Prevent loop if clicking same pin
      setSelected(pin);
      setAnalyzingEvent(false);
      if (globeRef.current) {
        globeRef.current.pointOfView({ lat: pin.lat, lng: pin.lon, altitude: 1.55 }, 1000);
      }
      await fetchNewsForPin(pin);
    },
    [fetchNewsForPin, selected]
  );

  useEffect(() => {
    if (!aiAnalysis) forgetSaved("POST", "/api/globe/events/x/analyze");
  }, [aiAnalysis]);

  const handleAnalyzeEvent = useCallback(async () => {
    if (!selected) return;
    const current = () => selectedRef.current?.id === selected.id;
    setAnalyzingEvent(true);
    setAiAnalysis(null);
    setErrorMsg("");

    try {
      const data = await fetchJson(
        `/api/globe/events/${encodeURIComponent(selected.id)}/analyze?refresh_cache=true`,
        { method: "POST", body: JSON.stringify({}) },
        60000
      );
      if (current()) setAiAnalysis(data.analysis_report || "No analysis generated.");
    } catch (err) {
      if (!isAbortLikeError(err)) {
        console.error("AI Analysis failed", err);
      }
      if (current()) setErrorMsg(isAbortLikeError(err) ? "AI analysis request timed out. Try again." : err.message || "Failed to generate AI analysis.");
    } finally {
      if (current()) setAnalyzingEvent(false);
    }
  }, [selected]);

  useEffect(() => {
    fetchPins();
    
    // Background polling: Refresh pins every 2 minutes to reflect external updates
    const interval = setInterval(fetchPins, 120000);
    return () => clearInterval(interval);
  }, [fetchPins, version]);

  useEffect(() => {
    const updateSize = () => {
      if (!wrapRef.current) return;
      const rect = wrapRef.current.getBoundingClientRect();
      setViewport({ w: Math.floor(rect.width), h: Math.floor(rect.height) });
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    if (wrapRef.current) ro.observe(wrapRef.current);
    return () => ro.disconnect();
  }, []);

  const onGlobeReady = useCallback(() => {
    setGlobeReady(true);
    const globe = globeRef.current;
    if (!globe) return;

    globe.controls().autoRotate = true;
    globe.controls().autoRotateSpeed = 0.42;
    globe.controls().enableDamping = true;
    globe.controls().dampingFactor = 0.08;
    globe.controls().minDistance = 150;
    globe.controls().maxDistance = 650;
    globe.pointOfView({ lat: 20, lng: 15, altitude: 2.2 }, 0);
  }, []);

  const rings = useMemo(() => {
    if (!selected) return [];
    return [{ lat: selected.lat, lng: selected.lon, maxR: 6.5, propagationSpeed: 1.35, repeatPeriod: 750 }];
  }, [selected]);

  const renderPinElement = useCallback(
    (pin) => buildPinElement(pin, handlePinClick),
    [handlePinClick]
  );

  const globeView = useMemo(
    () => (
      <Globe
        ref={globeRef}
        width={viewport.w}
        height={viewport.h}
        backgroundColor="rgba(0,0,0,0)"
        backgroundImageUrl="//unpkg.com/three-globe/example/img/night-sky.png"
        globeImageUrl="//unpkg.com/three-globe/example/img/earth-night.jpg"
        bumpImageUrl="//unpkg.com/three-globe/example/img/earth-topology.png"
        atmosphereColor="#FFB800"
        atmosphereAltitude={0.1}
        htmlElementsData={pins}
        htmlLat="lat"
        htmlLng="lon"
        htmlElement={renderPinElement}
        ringsData={rings}
        ringLat="lat"
        ringLng="lng"
        ringColor={() => ["rgba(255,184,0,0.75)", "rgba(255,184,0,0.06)"]}
        ringMaxRadius="maxR"
        ringPropagationSpeed="propagationSpeed"
        ringRepeatPeriod="repeatPeriod"
        onGlobeReady={onGlobeReady}
      />
    ),
    [viewport.w, viewport.h, pins, renderPinElement, rings, onGlobeReady]
  );

  const selectedSeverityColor = severityColor(selected?.risk_level);

  return (
    <div className="h-screen max-h-screen overflow-hidden flex flex-col text-[#e6eaf0]" style={{ background: "#0a0806" }}>
      <header className="flex-shrink-0 px-8 py-5 flex items-center justify-between border-b border-white/5 bg-black/30">
        <div className="flex items-center gap-6">
          <div className="relative">
            <div className="absolute -inset-2 bg-gradient-to-r from-[#FFB800] to-[#8B7500] opacity-20 blur-lg animate-pulse" />
            <div className="relative h-10 w-1 bg-white" />
          </div>

          <div>
            <div className="flex items-center gap-3 mb-1">
              <span className="text-[10px] uppercase font-bold tracking-[0.4em] text-[#8B7500] font-mono">
                System.Narrative.Globe
              </span>
              <div className="h-px w-12 bg-white/10" />
              <span className="text-[10px] uppercase font-bold text-white/40 font-mono">
                Global Signal Network
              </span>
            </div>

            <h1 className="text-3xl font-black uppercase tracking-tighter leading-none text-white">
              Global Incident Intelligence
            </h1>
          </div>
        </div>

      </header>

      {provenance && (
        <div role="status" className="px-4 py-2 text-xs border-b border-white/10 text-amber-200">
          {sourceLabel(provenance)}
          {provenance.data_generated_at ? ` · Generated ${provenance.data_generated_at}` : ''}
          {provenance.data_notice ? ` · ${provenance.data_notice}` : ''}
        </div>
      )}

      <main className="flex-1 min-h-0 grid grid-cols-12 gap-4 p-4">
        <section className="col-span-12 lg:col-span-8 min-h-0 flex flex-col" style={PANEL}>
          <div className="flex items-center justify-between px-4 pt-4 pb-2 flex-shrink-0">
            <div className="flex items-center gap-3">
              <div className="w-1.5 h-6 bg-[#FFB800]" style={{ boxShadow: "0 0 15px rgba(255, 184, 0, 0.32)" }} />
              <h2 className="text-[11px] font-black uppercase tracking-[0.15em] text-white/90 font-manrope">
                Geospatial Event Surface
              </h2>
            </div>

            <div className="text-[10px] uppercase tracking-[0.2em] text-white/45 font-mono">
              {pins.length} Active Pins
            </div>
          </div>

          <div ref={wrapRef} className="flex-1 min-h-0 m-2 overflow-hidden relative" style={INNER}>
            <div
              className="absolute inset-0 pointer-events-none z-[1] flex items-center justify-center"
              aria-hidden="true"
            >
              <div
                style={{
                  width: "70%",
                  height: "70%",
                  borderRadius: "9999px",
                  background:
                    "radial-gradient(circle, rgba(255,215,96,0.14) 0%, rgba(255,184,0,0.09) 36%, rgba(255,184,0,0.035) 58%, rgba(255,184,0,0.01) 72%, rgba(255,184,0,0) 82%)",
                  filter: "blur(10px)",
                }}
              />
            </div>

            {!selected && globeReady && (
              <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-10 text-[10px] tracking-[0.2em] text-[#FFB800]/60 whitespace-nowrap">
                CLICK A LOCATION PIN TO INVESTIGATE
              </div>
            )}

            {loadingPins && (
              <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/40 backdrop-blur-sm text-[11px] tracking-[0.2em] text-[#FFB800]">
                LOADING INCIDENT LOCATIONS...
              </div>
            )}

            {globeView}
          </div>
        </section>

        <aside className="col-span-12 lg:col-span-4 min-h-0 flex flex-col" style={PANEL}>
          <div className="flex items-center gap-3 px-4 pt-4 pb-2 flex-shrink-0">
            <div className="w-1.5 h-6 bg-[#FFB800]" style={{ boxShadow: "0 0 15px rgba(255, 184, 0, 0.32)" }} />
            <h2 className="text-[11px] font-black uppercase tracking-[0.15em] text-white/90">Intelligence Feed</h2>
          </div>

          <div className="flex-1 min-h-0 m-2 p-4 overflow-y-auto" style={INNER}>
            {!selected && (
              <div className="h-full flex items-center justify-center text-center text-white/45 text-xs tracking-[0.12em] leading-6">
                Select a location pin to load
                <br />
                related live news intelligence.
              </div>
            )}

            {selected && (
              <>
                <div className="mb-4 pb-3 border-b border-white/10">
                  <span
                    className="inline-block px-2 py-1 text-[9px] uppercase tracking-[0.25em] font-bold mb-2"
                    style={{
                      color: selectedSeverityColor,
                      border: `1px solid ${selectedSeverityColor}44`,
                      background: `${selectedSeverityColor}22`,
                    }}
                  >
                    RISK SIGNAL
                  </span>

                  <h3 className="text-sm text-white font-semibold leading-5 mb-2">{selected.title}</h3>

                  <div className="text-[10px] tracking-[0.12em] text-white/50 flex flex-wrap gap-x-3 gap-y-1">
                    <span>{selected.location}</span>
                    <span>{timeAgo(selected.timestamp)}</span>
                    {selected.subreddit && <span>r/{selected.subreddit}</span>}
                  </div>

                  {selected.summary && (
                    <p className="text-xs text-white/65 mt-3 leading-5">{selected.summary}</p>
                  )}
                </div>

                <div className="flex items-center justify-between mb-3">
                  <div className="text-[9px] uppercase tracking-[0.28em] text-[#FFB800]/80 font-bold">
                    Related News
                  </div>
                  <button
                    onClick={handleAnalyzeEvent}
                    disabled={analyzingEvent}
                    className="px-3 py-1 text-[9px] font-bold uppercase tracking-widest border transition-all disabled:opacity-50"
                    style={{
                      borderColor: "rgba(255,184,0,0.4)",
                      color: "#FFB800",
                      background: "rgba(255,184,0,0.1)",
                    }}
                  >
                    {analyzingEvent ? "ANALYZING..." : "AI ANALYSIS"}
                  </button>
                </div>

                {loadingNews && (
                  <div className="space-y-2">
                    {[1, 2, 3].map((i) => (
                      <div key={i} className="h-16 border border-white/10 bg-white/5 animate-pulse" />
                    ))}
                  </div>
                )}

                {!loadingNews && news.length === 0 && (
                  <div className="text-center text-white/40 text-xs leading-6 py-8">
                    No fresh articles found for this location.
                  </div>
                )}

                {!loadingNews && news.length > 0 && (
                  <div className="space-y-2">
                    {newsProvenance && (
                      <p role="status" className="text-xs text-amber-200">
                        {sourceLabel(newsProvenance)}{newsProvenance.data_notice ? ` · ${newsProvenance.data_notice}` : ''}
                      </p>
                    )}
                    {news.map((article, idx) => (
                      <article
                        key={article.article_id || article.link || idx}
                        className="p-3 border border-white/10 bg-white/[0.03] hover:bg-[#FFB800]/[0.06] hover:border-[#FFB800]/30 transition-colors"
                      >
                        <p className="text-xs text-[#F5F0E8] leading-5 font-medium mb-1 line-clamp-2">{article.title}</p>
                        {article.description && (
                          <p className="text-[11px] text-white/55 leading-4 mb-2 line-clamp-2">{article.description}</p>
                        )}
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] text-[#FFB800]/75 tracking-[0.08em] uppercase line-clamp-1">
                            {article.source_name || "Source"}
                          </span>
                          {article.link && (
                            <a
                              href={article.link}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[10px] text-[#FFB800] tracking-[0.1em] no-underline"
                            >
                              READ →
                            </a>
                          )}
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </aside>
      </main>

      <footer
        className="flex-shrink-0 border-t px-4 py-3 overflow-x-auto"
        style={{ borderColor: "rgba(255,184,0,0.15)", background: "#030201" }}
      >
        <div className="flex gap-2 min-w-max">
          {pins.map((pin) => (
            <button
              key={pin.id}
              onClick={() => handlePinClick(pin)}
              className="px-3 py-1.5 text-[10px] tracking-[0.12em] border whitespace-nowrap transition-all"
              style={{
                borderColor: selected?.id === pin.id ? severityColor(pin.risk_level) : "rgba(255,255,255,0.14)",
                color: selected?.id === pin.id ? "#FFE082" : "rgba(255,255,255,0.48)",
                background: selected?.id === pin.id ? "rgba(255,184,0,0.08)" : "transparent",
              }}
            >
              {pin.location}
            </button>
          ))}
        </div>
      </footer>

      {(errorMsg || pinsError) && (
        <div
          className="fixed bottom-4 left-1/2 -translate-x-1/2 px-4 py-2 text-[10px] uppercase tracking-[0.16em] border z-[70]"
          style={{
            borderColor: "rgba(255,184,0,0.25)",
            background: "rgba(10,8,6,0.88)",
            color: "#FF4500",
          }}
        >
          {errorMsg || pinsError}
        </div>
      )}

      {/* AI Analysis Modal Overlay */}
      {aiAnalysis && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
          <div className="relative w-full max-w-3xl max-h-[85vh] flex flex-col bg-[#0a0806] border border-[#FFB800]/30 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-white/10 bg-black/40">
              <div className="flex items-center gap-3">
                <div className="w-1.5 h-6 bg-[#FFB800] shadow-[0_0_15px_rgba(255,184,0,0.32)]" />
                <h2 className="text-xs font-black uppercase tracking-[0.15em] text-[#FFB800]">
                  Tactical Intelligence Assessment
                </h2>
              </div>
              <button
                onClick={() => setAiAnalysis(null)}
                className="text-white/50 hover:text-white transition-colors"
                title="Close"
              >
                ✕
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-6 text-sm text-[#e6eaf0] prose prose-invert prose-p:leading-6 prose-headings:text-[#FFB800] max-w-none">
              {aiAnalysis.split("\n").map((line, i) => {
                if (line.startsWith("**") && line.endsWith("**")) {
                  return (
                    <h3 key={i} className="text-[#FFB800] font-bold uppercase tracking-wider text-xs mt-6 mb-2 border-b border-white/10 pb-1">
                      {line.replace(/\*\*/g, "")}
                    </h3>
                  );
                }
                if (line.startsWith("- ")) {
                  return <li key={i} className="ml-4 text-white/80">{line.substring(2).replace(/\*\*/g, "")}</li>;
                }
                if (!line.trim()) return <br key={i} />;
                return <p key={i} className="mb-2 text-white/80">{line.replace(/\*\*/g, "")}</p>;
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
