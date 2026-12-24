'use client';

import { useEffect, useState } from 'react';
import { useBackend } from '../lib/useBackend';

const SHOW_AFTER_MS = 1500; // a warm backend answers before this, so nothing flashes
const SETTLE_MS = 8000;     // time for live data to replace the saved copies

export default function BackendStatus() {
  const { phase, startedAt, savedData, savedAnswer, sampleAnswer } = useBackend();
  const [now, setNow] = useState(0);
  const [settled, setSettled] = useState(false);

  useEffect(() => {
    if (phase !== 'starting') return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [phase]);

  const leftover = phase === 'ready' && savedData;
  useEffect(() => {
    setSettled(false);
    if (!leftover) return undefined;
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [leftover]);

  const elapsed = now - startedAt;
  const starting = phase === 'starting' && elapsed > SHOW_AFTER_MS;
  if (!starting && !leftover && !savedAnswer) return null;

  const clock = `${Math.floor(elapsed / 60000)}:${String(Math.floor(elapsed / 1000) % 60).padStart(2, '0')}`;
  const text = starting
    ? `${sampleAnswer ? 'Sample answer · live' : savedData || savedAnswer ? 'Saved data · live' : 'Live'} backend starting ${clock}`
    : leftover
      ? (settled ? 'Saved data · live refresh failed, reload to retry' : 'Saved data · loading live data')
      : `${sampleAnswer ? 'Sample answer' : 'Saved AI result'} · run again for a live one`;

  return (
    <div role="status" title="Shown while the backend starts: saved responses from this project's own API, and samples built from that data."
      className="pointer-events-none fixed bottom-4 right-4 z-[200] flex items-center gap-2 border border-[#FFB800]/25 bg-[#0a0806]/90 px-3 py-2 font-mono text-[10px] text-white/70">
      <span className={`h-1.5 w-1.5 rounded-full bg-[#FFB800] ${starting ? 'animate-pulse' : ''}`} />
      {text}
    </div>
  );
}
