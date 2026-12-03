import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { I } from "../../icons";
import { errText, FollowEvent, JournalFilter, logsApi, LogSource, PERMISSION_HINT } from "./api";
import { ago, countLevels, escapeRe, fmtSize, Level, LEVELS, levelOf, loadLevels, saveLevels, splitStamp } from "./util";
import { copyText } from "../../clipboard";

export type Src = { kind: "file"; source: LogSource } | { kind: "journal" };

type Line = { id: number; text: string; level: Level; marker?: boolean };

const LINE_CAP = 5000;
const COUNTS = [100, 200, 500, 1000, 5000];
const PRIOS = [
  { v: "", label: "all priorities" },
  { v: "err", label: "err & worse" },
  { v: "warning", label: "warning & worse" },
  { v: "info", label: "info & worse" },
  { v: "debug", label: "debug (all)" },
];

const isPermission = (msg: string) => /permission denied|insufficient permissions|not seeing messages/i.test(msg);

export function PermissionHint() {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    copyText(PERMISSION_HINT).then(() => setCopied(true), () => {});
  };
  return (
    <div className="lg-hint">
      <span>Run this on the server (once), then disconnect and reconnect:</span>
      <code>{PERMISSION_HINT}</code>
      <button className="link" onClick={copy}>{copied ? "copied" : "copy"}</button>
    </div>
  );
}

const LineRow = memo(function LineRow({ line, re }: { line: Line; re: RegExp | null }) {
  if (line.marker) return <div className="lg-line lg-marker">{line.text}</div>;
  const [stamp, rest] = splitStamp(line.text);
  return (
    <div className={`lg-line lg-l-${line.level}`}>
      {stamp && <span className="lg-ts">{mark(stamp, re)}</span>}
      {mark(rest, re)}
    </div>
  );
});

function mark(text: string, re: RegExp | null) {
  if (!re || !text) return text;
  const parts = text.split(re);
  if (parts.length === 1) return text;
  return parts.map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : p));
}

let nextId = 1;
const toLines = (texts: string[]): Line[] => texts.map((text) => ({ id: nextId++, text, level: levelOf(text) }));
const markerLine = (text: string): Line => ({ id: nextId++, text, level: "other", marker: true });
const cap = (v: Line[]) => (v.length > LINE_CAP ? v.slice(v.length - LINE_CAP) : v);

export function LogViewer({ serverId, src, onBack }: { serverId: string; src: Src; onBack?: () => void }) {
  const [count, setCount] = useState(200);
  const [lines, setLines] = useState<Line[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [warning, setWarning] = useState("");
  const [notice, setNotice] = useState("");
  const [follow, setFollow] = useState(false);
  const [live, setLive] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [query, setQuery] = useState("");
  const [unitInput, setUnitInput] = useState("");
  const [unit, setUnit] = useState("");
  const [prio, setPrio] = useState("");
  const [units, setUnits] = useState<string[] | null>(null);
  const [stuck, setStuck] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const [reload, setReload] = useState(0);
  const levelKey = `${serverId}\n${src.kind === "file" ? src.source.path : "journal"}`;
  const [levels, setLevelsState] = useState<Level[]>(() => loadLevels(levelKey));

  const scroller = useRef<HTMLDivElement>(null);
  const stuckRef = useRef(true);
  const followRef = useRef(false);
  const sizeRef = useRef(0);
  const loadingRef = useRef(false);
  const pending = useRef<Line[]>([]);
  const raf = useRef<number | null>(null);
  const stream = useRef<{ id: number | null; dead: boolean } | null>(null);

  const srcKey = src.kind === "file" ? src.source.path : "journal";
  const compressed = src.kind === "file" && src.source.compressed;
  const filter: JournalFilter = useMemo(() => ({ unit: unit || null, priority: prio || null }), [unit, prio]);

  const flush = useCallback(() => {
    raf.current = null;
    const add = pending.current;
    pending.current = [];
    if (!add.length) return;
    setLines((prev) => cap(prev.concat(add)));
    if (!stuckRef.current) setUnseen((u) => u + add.length);
  }, []);
  const push = useCallback(
    (add: Line[]) => {
      pending.current.push(...add);
      if (pending.current.length > LINE_CAP) pending.current = pending.current.slice(-LINE_CAP);
      if (raf.current == null) raf.current = requestAnimationFrame(flush);
    },
    [flush],
  );

  const stopStream = useCallback(() => {
    const s = stream.current;
    stream.current = null;
    if (s) {
      s.dead = true;
      if (s.id != null) logsApi.stop(s.id).catch(() => {});
    }
    setLive(false);
  }, []);

  const startStream = useCallback(() => {
    stopStream();
    const tok = { id: null as number | null, dead: false };
    stream.current = tok;
    const on = (e: FollowEvent) => {
      if (tok.dead) return;
      switch (e.kind) {
        case "lines":
          push(toLines(e.lines));
          break;
        case "rotated":
          push([markerLine("──── file was truncated or rotated; reading the new file from the start ────")]);
          break;
        case "skipped":
          push([markerLine(`──── ${fmtSize(e.bytes)} written too fast; skipped to the latest part ────`)]);
          break;
        case "error":
          if (e.permission || isPermission(e.message)) setErr(e.message);
          else push([markerLine(`──── ${e.message} ────`)]);
          break;
        case "ended":
          if (stream.current === tok) {
            stream.current = null;
            setLive(false);
            followRef.current = false;
            setFollow(false);
            push([markerLine("──── follow stopped (stream ended) ────")]);
          }
          break;
      }
    };
    const p =
      src.kind === "file"
        ? logsApi.follow(serverId, src.source.path, sizeRef.current, on)
        : logsApi.journalFollow(serverId, filter, on);
    p.then(
      (id) => {
        tok.id = id;
        if (tok.dead) logsApi.stop(id).catch(() => {});
        else setLive(true);
      },
      (e) => {
        if (tok.dead) return;
        stream.current = null;
        followRef.current = false;
        setFollow(false);
        setErr(errText(e));
      },
    );
  }, [serverId, src, filter, push, stopStream]);

  // Load the last N lines whenever the source, count or journal filter changes;
  // resume following afterwards if it was on. Cleanup stops any stream.
  useEffect(() => {
    let cancelled = false;
    stopStream();
    pending.current = [];
    setErr("");
    setWarning("");
    setNotice("");
    setUnseen(0);
    stuckRef.current = true;
    setStuck(true);
    if (compressed) {
      setLines([]);
      followRef.current = false;
      setFollow(false);
      return;
    }
    setLoading(true);
    loadingRef.current = true;
    (async () => {
      try {
        if (src.kind === "file") {
          const r = await logsApi.tail(serverId, src.source.path, count);
          if (cancelled) return;
          sizeRef.current = r.size;
          setLines(toLines(r.lines));
          if (r.capped) setNotice(`Read the last 8 MiB only; it held ${r.lines.length} lines.`);
        } else {
          const r = await logsApi.journalView(serverId, filter, count);
          if (cancelled) return;
          setLines(toLines(r.lines));
          setWarning(r.warning ?? "");
        }
        if (followRef.current) startStream();
      } catch (e) {
        if (cancelled) return;
        setLines([]);
        setErr(errText(e));
        followRef.current = false;
        setFollow(false);
      } finally {
        if (!cancelled) {
          setLoading(false);
          loadingRef.current = false;
        }
      }
    })();
    return () => {
      cancelled = true;
      stopStream();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId, srcKey, count, filter, reload]);

  useEffect(() => () => {
    if (raf.current != null) cancelAnimationFrame(raf.current);
  }, []);

  const toggleFollow = () => {
    const v = !follow;
    setFollow(v);
    followRef.current = v;
    if (v) {
      stuckRef.current = true;
      setStuck(true);
      if (!loadingRef.current) startStream();
    } else stopStream();
  };

  // Auto-scroll: stick to the bottom unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stuckRef.current) el.scrollTop = el.scrollHeight;
  });
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (atBottom !== stuckRef.current) {
      stuckRef.current = atBottom;
      setStuck(atBottom);
    }
    if (atBottom) setUnseen(0);
  };
  const jumpLatest = () => {
    stuckRef.current = true;
    setStuck(true);
    setUnseen(0);
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const setLevels = (v: Level[]) => {
    setLevelsState(v);
    saveLevels(levelKey, v);
  };
  const toggleLevel = (id: Level) => {
    const next = levels.includes(id) ? levels.filter((l) => l !== id) : LEVELS.map((l) => l.id).filter((l) => l === id || levels.includes(l));
    setLevels(next.length === LEVELS.length ? [] : next); // every type on = All
  };

  // Type counts over the loaded lines (markers excluded); recomputed as followed lines arrive.
  const { levelCounts, total } = useMemo(() => {
    let total = 0;
    const lv: Level[] = [];
    for (const l of lines) if (!l.marker) { lv.push(l.level); total++; }
    return { levelCounts: countLevels(lv), total };
  }, [lines]);

  const re = useMemo(() => (query ? new RegExp(`(${escapeRe(query)})`, "gi") : null), [query]);
  const { shown, matches, shownCount } = useMemo(() => {
    const byLevel = levels.length > 0;
    if (!query && !byLevel) return { shown: lines, matches: 0, shownCount: total };
    const q = query.toLowerCase();
    let matches = 0;
    const shown = lines.filter((l) => {
      if (l.marker) return !query; // keep rotate/skip markers when only filtering by type
      if (byLevel && !levels.includes(l.level)) return false;
      if (!q) return true;
      const t = l.text.toLowerCase();
      let i = t.indexOf(q);
      if (i < 0) return false;
      while (i >= 0) {
        matches++;
        i = t.indexOf(q, i + q.length);
      }
      return true;
    });
    return { shown, matches, shownCount: query ? shown.length : shown.filter((l) => !l.marker).length };
  }, [lines, query, levels, total]);

  const loadUnits = () => {
    if (units !== null) return;
    setUnits([]);
    logsApi.journalUnits(serverId).then(setUnits, () => setUnits([]));
  };
  const commitUnit = () => setUnit(unitInput.trim());

  const download = async () => {
    if (src.kind !== "file") return;
    const name = src.source.path.split("/").pop() || "log.txt";
    const local = await save({ defaultPath: name, title: "Save log as" });
    if (!local) return;
    setNotice("Downloading…");
    try {
      const r = await logsApi.download(serverId, src.source.path, local);
      setNotice(`Saved ${fmtSize(r.bytes)} to ${local}${r.truncated ? " (last 50 MiB only)" : ""}`);
    } catch (e) {
      setNotice("");
      setErr(errText(e));
    }
  };

  const title = src.kind === "file" ? src.source.name : unit ? `journal · ${unit}` : "systemd journal";
  const permission = isPermission(err) || isPermission(warning);

  return (
    <section className="lg-viewer">
      <header className="lg-head">
        {onBack && (
          <button className="lg-back" onClick={onBack} title="Back to sources"><I n="back" /></button>
        )}
        <div className="lg-title">
          <span className="lg-name" title={src.kind === "file" ? src.source.path : "journalctl"}>{title}</span>
          {src.kind === "file" && (
            <span className="sub">{fmtSize(src.source.size)}{src.source.mtime != null && ` · updated ${ago(src.source.mtime)}`}</span>
          )}
        </div>
        {live && <span className="lg-live"><i />LIVE</span>}
        <div className="lg-tools">
          <button className="icon" onClick={() => setReload((r) => r + 1)} disabled={loading || compressed} title="Reload"><I n="refresh" /></button>
          {src.kind === "file" && (
            <button className="icon" onClick={download} title="Download (last 50 MiB)"><I n="import" /></button>
          )}
        </div>
      </header>

      <div className="lg-bar">
        <div className="lg-search">
          <input placeholder="filter loaded lines…" value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} />
          {query && <span className="lg-count">{matches} match{matches === 1 ? "" : "es"}</span>}
        </div>
        {src.kind === "journal" && (
          <>
            <input
              className="lg-unit"
              list="lg-units"
              placeholder="unit (all)"
              value={unitInput}
              onFocus={loadUnits}
              onChange={(e) => setUnitInput(e.target.value)}
              onBlur={commitUnit}
              onKeyDown={(e) => e.key === "Enter" && commitUnit()}
              spellCheck={false}
            />
            <datalist id="lg-units">{units?.map((u) => <option key={u} value={u} />)}</datalist>
            <select value={prio} onChange={(e) => setPrio(e.target.value)}>
              {PRIOS.map((p) => <option key={p.v} value={p.v}>{p.label}</option>)}
            </select>
          </>
        )}
        <select value={count} onChange={(e) => setCount(Number(e.target.value))} title="Lines to load">
          {COUNTS.map((c) => <option key={c} value={c}>last {c}</option>)}
        </select>
        <label className="lg-check"><input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} /> wrap</label>
        <button className={follow ? "lg-follow on" : "lg-follow"} onClick={toggleFollow} disabled={compressed || (!!err && !follow)}>
          {follow ? <><I n="pause" /> Following</> : <><I n="eye" /> Follow</>}
        </button>
      </div>

      <div className="lg-types" role="group" aria-label="Filter by type">
        <button className={levels.length ? "lg-chip" : "lg-chip on"} aria-pressed={!levels.length} onClick={() => setLevels([])}>
          All <b>{total}</b>
        </button>
        {LEVELS.map((l) => (
          <button
            key={l.id}
            className={`lg-chip lg-chip-${l.id}${levels.includes(l.id) ? " on" : ""}`}
            aria-pressed={levels.includes(l.id)}
            onClick={() => toggleLevel(l.id)}
          >
            <i />{l.label} <b>{levelCounts[l.id]}</b>
          </button>
        ))}
        {(query || levels.length > 0) && (
          <span className="lg-shown">showing {shownCount} of {total} lines</span>
        )}
      </div>

      {err && (
        <div className="banner error lg-banner">
          {permission ? err.split("\n")[0] : err}
          {permission && <PermissionHint />}
        </div>
      )}
      {warning && (
        <div className="lg-warn">
          {isPermission(warning) ? warning.split("\n").filter((l) => !l.includes("usermod") && !l.includes("Add it to the log groups")).join("\n") : warning}
          {isPermission(warning) && !err && <PermissionHint />}
        </div>
      )}
      {notice && <div className="lg-notice">{notice}</div>}

      <div className="lg-body">
        {compressed ? (
          <div className="empty hero">
            <I n="fileArchive" />
            <p>This is a compressed rotated log. It can't be shown here; use Download to copy it to this computer.</p>
            <button onClick={download}><I n="import" /> Download</button>
          </div>
        ) : (
          <div ref={scroller} className={wrap ? "lg-lines wrap" : "lg-lines"} onScroll={onScroll}>
            {loading && !lines.length && <div className="empty"><span className="spinner" /> Reading…</div>}
            {!loading && !err && !lines.length && <div className="empty">Empty.</div>}
            {!loading && total > 0 && shownCount === 0 && <div className="empty">No lines match the filter.</div>}
            {shown.map((l) => <LineRow key={l.id} line={l} re={re} />)}
          </div>
        )}
        {!stuck && (follow || unseen > 0) && (
          <button className="lg-pill" onClick={jumpLatest}>
            <I n="down" /> {unseen > 0 ? `${unseen} new · ` : ""}jump to latest
          </button>
        )}
      </div>
    </section>
  );
}
