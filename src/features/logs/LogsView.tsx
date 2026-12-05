import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { I } from "../../icons";
import { InfoTip } from "../../components/InfoTip";
import { Discovery, errText, logsApi, LogSource } from "./api";
import { LogViewer, PermissionHint, Src } from "./LogViewer";
import { ago, fmtSize, GROUPS, loadCustom, saveCustom } from "./util";
import "./logs.css";

const NARROW = "(max-width: 700px)";
const JOURNAL = "journal";
const GLYPH_JOURNAL = String.fromCodePoint(0xf0ae); // tasks (list) glyph

function useNarrow() {
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(NARROW).matches ?? false);
  useEffect(() => {
    const m = window.matchMedia?.(NARROW);
    if (!m) return;
    const on = () => setNarrow(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return narrow;
}

type Custom = { path: string; source?: LogSource; error?: string };

/** Logs: /var/log discovery + systemd journal, tail and follow without extra processes. */
export function LogsView({ serverId }: { serverId: string }) {
  const narrow = useNarrow();
  const [disc, setDisc] = useState<Discovery | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [custom, setCustom] = useState<Custom[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [showRotated, setShowRotated] = useState(false);
  const [adding, setAdding] = useState("");
  const [addErr, setAddErr] = useState("");
  const [mobilePane, setMobilePane] = useState<"list" | "view">("list");
  const [now, setNow] = useState(Date.now() / 1000);

  const statCustom = useCallback(
    (paths: string[]) =>
      Promise.all(
        paths.map((path) =>
          logsApi.stat(serverId, path).then(
            (source): Custom => ({ path, source }),
            (e): Custom => ({ path, error: errText(e) }),
          ),
        ),
      ),
    [serverId],
  );

  const discover = useCallback(async () => {
    setLoading(true);
    setErr("");
    try {
      const [d, c] = await Promise.all([logsApi.discover(serverId), statCustom(loadCustom(serverId))]);
      setDisc(d);
      setCustom(c);
      setNow(Date.now() / 1000);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setLoading(false);
    }
  }, [serverId, statCustom]);

  // Once when the view opens (SFTP listing + one `command -v journalctl`).
  useEffect(() => {
    setSelected(null);
    setMobilePane("list");
    discover();
  }, [discover]);

  const all: LogSource[] = useMemo(
    () => [...(disc?.sources ?? []), ...custom.flatMap((c) => (c.source ? [c.source] : []))],
    [disc, custom],
  );

  const src: Src | null = useMemo(() => {
    if (selected === JOURNAL) return { kind: "journal" };
    const s = all.find((x) => x.path === selected);
    return s ? { kind: "file", source: s } : null;
  }, [selected, all]);

  const pick = (key: string) => {
    setSelected(key);
    setMobilePane("view");
  };

  const addCustom = async (e: FormEvent) => {
    e.preventDefault();
    const path = adding.trim();
    if (!path) return;
    if (!path.startsWith("/")) return setAddErr("Use an absolute path, e.g. /opt/app/logs/app.log");
    setAddErr("");
    try {
      const source = await logsApi.stat(serverId, path);
      const paths = [...new Set([...custom.map((c) => c.path), path])];
      saveCustom(serverId, paths);
      setCustom((c) => [...c.filter((x) => x.path !== path), { path, source }]);
      setAdding("");
      pick(path);
    } catch (e) {
      setAddErr(errText(e));
    }
  };
  const removeCustom = (path: string) => {
    const next = custom.filter((c) => c.path !== path);
    saveCustom(serverId, next.map((c) => c.path));
    setCustom(next);
    if (selected === path) setSelected(null);
  };

  const q = filter.trim().toLowerCase();
  const visible = (s: LogSource) => (showRotated || !s.rotated || s.path === selected) && (!q || s.name.toLowerCase().includes(q));
  const rotatedCount = disc?.sources.filter((s) => s.rotated).length ?? 0;
  const rotatedOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of disc?.sources ?? []) if (s.rotated) m.set(s.base, (m.get(s.base) ?? 0) + 1);
    return m;
  }, [disc]);

  const permissionErr = /permission denied/i.test(err);

  const list = (
    <aside className="lg-sources">
      <div className="lg-src-head">
        <div className="lg-search">
          <input placeholder="search sources…" value={filter} onChange={(e) => setFilter(e.target.value)} spellCheck={false} />
        </div>
        <button className="icon" onClick={discover} disabled={loading} title="Rescan /var/log"><I n="refresh" /></button>
      </div>
      <label className="lg-check lg-rot">
        <input type="checkbox" checked={showRotated} onChange={(e) => setShowRotated(e.target.checked)} />
        show rotated ({rotatedCount})
      </label>

      <div className="lg-src-list">
        {loading && !disc && <div className="empty"><span className="spinner" /> Scanning /var/log…</div>}
        {err && (
          <div className="banner error lg-banner">
            {permissionErr ? err.split("\n")[0] : err}
            {permissionErr && <PermissionHint />}
          </div>
        )}

        {disc?.journal && (!q || "systemd journal journalctl".includes(q)) && (
          <div className="lg-group">
            <h4>Journal</h4>
            <button className={selected === JOURNAL ? "lg-src on" : "lg-src"} onClick={() => pick(JOURNAL)}>
              <span className="nf lg-ic c-cyan">{GLYPH_JOURNAL}</span>
              <span className="lg-src-name">systemd journal</span>
              <span className="lg-src-meta">journalctl</span>
            </button>
          </div>
        )}

        {GROUPS.filter((g) => g.id !== "custom").map((g) => {
          const items = (disc?.sources ?? []).filter((s) => s.group === g.id && visible(s));
          if (!items.length) return null;
          return (
            <div className="lg-group" key={g.id}>
              <h4>{g.label} <span className="lg-n">{items.length}</span></h4>
              {items.map((s) => (
                <SourceRow key={s.path} s={s} now={now} on={selected === s.path} onPick={() => pick(s.path)}
                  extra={!s.rotated && !showRotated && rotatedOf.get(s.base) ? `+${rotatedOf.get(s.base)}` : ""} />
              ))}
            </div>
          );
        })}

        <div className="lg-group">
          <h4>Custom</h4>
          {custom
            .filter((c) => !q || c.path.toLowerCase().includes(q))
            .map((c) => (
              <div className="lg-custom" key={c.path}>
                {c.source ? (
                  <SourceRow s={c.source} now={now} on={selected === c.path} onPick={() => pick(c.path)} />
                ) : (
                  <div className="lg-src lg-missing" title={c.error}>
                    <span className="nf lg-ic c-red">{String.fromCodePoint(0xf071)}</span>
                    <span className="lg-src-name">{c.path}</span>
                    <span className="lg-src-meta">{c.error && /permission/i.test(c.error) ? "no access" : "missing"}</span>
                  </div>
                )}
                <button className="lg-x" onClick={() => removeCustom(c.path)} title="Remove from this list (the file is not touched)"><I n="close" /></button>
              </div>
            ))}
          <form className="lg-add" onSubmit={addCustom}>
            <input placeholder="/opt/app/logs/app.log" value={adding} onChange={(e) => setAdding(e.target.value)} spellCheck={false} />
            <button type="submit" title="Add a log path"><I n="plus" /></button>
          </form>
          {addErr && <div className="lg-add-err">{addErr}</div>}
        </div>

        {disc && disc.denied.length > 0 && (
          <div className="lg-denied">
            <span className="c-yellow">Unreadable:</span> {disc.denied.map((d) => d.replace("/var/log/", "")).join(", ")}
            <PermissionHint />
          </div>
        )}
        {disc?.truncated && <div className="sub lg-pad">Only the first 3000 files are listed.</div>}
      </div>
    </aside>
  );

  const viewer = src ? (
    <LogViewer key={selected!} serverId={serverId} src={src} onBack={narrow ? () => setMobilePane("list") : undefined} />
  ) : (
    <section className="lg-viewer">
      <div className="empty hero">
        <span className="nf lg-hero-ic">{String.fromCodePoint(0xf0f6)}</span>
        <h1>Logs</h1>
        <p>
          Pick a log on the left.
          <InfoTip label="How logs are read">Files are read over the existing SFTP channel, and following polls the file size every 1.5 s, so no extra process runs on the server.</InfoTip>
        </p>
      </div>
    </section>
  );

  return (
    <div className={narrow ? "lg narrow" : "lg"}>
      {(!narrow || mobilePane === "list" || !src) && list}
      {(!narrow || (mobilePane === "view" && src)) && viewer}
    </div>
  );
}

function SourceRow({ s, now, on, onPick, extra }: { s: LogSource; now: number; on: boolean; onPick: () => void; extra?: string }) {
  const icon = s.compressed ? 0xf1c6 : 0xf0f6;
  const fresh = s.mtime != null && now - s.mtime < 300;
  return (
    <button className={`lg-src${on ? " on" : ""}${s.rotated ? " rot" : ""}`} onClick={onPick} title={s.compressed ? `${s.path} (compressed: download only)` : s.path}>
      <span className={`nf lg-ic ${s.compressed ? "c-red" : fresh ? "c-green" : "c-muted"}`}>{String.fromCodePoint(icon)}</span>
      <span className="lg-src-name">{s.name}{extra && <em className="lg-extra">{extra}</em>}</span>
      <span className="lg-src-meta">
        {fmtSize(s.size)}
        {s.mtime != null && <> · <span className={fresh ? "c-green" : ""}>{ago(s.mtime, now)}</span></>}
      </span>
    </button>
  );
}
