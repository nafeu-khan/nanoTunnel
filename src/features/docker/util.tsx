import { useEffect, useRef } from "react";
import { I } from "../../icons";
import { useStore } from "../../store";
import type { CommandOutput } from "./api";

export const glyph = (cp: number) => String.fromCodePoint(cp);

export function fmtBytes(b: number | null | undefined): string {
  if (b == null || !isFinite(b)) return "--";
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) (v /= 1024), i++;
  return `${v < 10 && i ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

export const level = (pct: number) => (pct >= 85 ? "crit" : pct >= 60 ? "warn" : "ok");

/** LED segment meter, green → yellow → red by fill level. */
export function Led({ pct, segs = 20, className }: { pct: number | null; segs?: number; className?: string }) {
  const p = Math.max(0, Math.min(100, pct ?? 0));
  const on = Math.round((p / 100) * segs);
  return (
    <div className={`dk-led ${className ?? ""}`} style={{ gridTemplateColumns: `repeat(${segs}, 1fr)` }}>
      {Array.from({ length: segs }, (_, i) => {
        const at = ((i + 1) / segs) * 100;
        return <i key={i} className={i < on ? `on ${level(at)}` : ""} />;
      })}
    </div>
  );
}

/** Container state → colour class for dots/badges. */
export function stateTone(state: string): string {
  switch (state) {
    case "running": return "run";
    case "paused": return "pause";
    case "restarting": return "restart";
    case "created": return "created";
    case "dead": return "dead";
    default: return "exit";
  }
}

export const isUp = (state: string) => state === "running" || state === "paused" || state === "restarting";

/**
 * Opt-in auto refresh. Never runs unless `enabled`; interval ≥ 5 s; pauses
 * while the window/tab is hidden; stops on unmount.
 */
export function useAutoRefresh(enabled: boolean, fn: () => void, ms = 5000) {
  const hidden = useStore((s) => s.windowHidden);
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled || hidden) return;
    const t = setInterval(() => {
      if (!document.hidden) ref.current();
    }, Math.max(ms, 5000));
    return () => clearInterval(t);
  }, [enabled, hidden, ms]);
}

/** Modal showing a remote command and its output. `out === null` → still running. */
export function OutputModal({ title, command, out, onClose }: { title: string; command: string; out: CommandOutput | null; onClose: () => void }) {
  return (
    <div className="modal-backdrop" onClick={() => out && onClose()}>
      <div className="modal dk-out" onClick={(e) => e.stopPropagation()}>
        <header>
          <h2>{title}</h2>
          {out ? (
            <span className={`dk-badge ${out.ok ? "run" : "dead"}`}>{out.ok ? "OK" : `FAILED${out.code != null ? ` (${out.code})` : ""}`}</span>
          ) : (
            <span className="spinner" />
          )}
        </header>
        <code className="dk-cmd">$ {out?.command ?? command}</code>
        <pre className="dk-pre">{out ? out.output || "(no output)" : "running…"}</pre>
        <div className="actions">
          <button onClick={onClose} disabled={!out}><I n="close" /> Close</button>
        </div>
      </div>
    </div>
  );
}
