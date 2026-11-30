import { Fragment, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { I } from "../../icons";
import { errorText } from "../../api";
import { TerminalView } from "../../components/TerminalView";
import { Container, ContainerDetail, dockerApi, validId } from "./api";
import { ActionButtons } from "./Containers";
import { fmtBytes, glyph, isUp, stateTone } from "./util";

type Sub = "logs" | "inspect" | "shell";
const MAX_LINES = 5000;

export function ContainerDrawer({ serverId, c, onClose, reload }: { serverId: string; c: Container; onClose: () => void; reload: () => Promise<void> }) {
  const [sub, setSub] = useState<Sub>("logs");
  const [err, setErr] = useState("");

  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && sub !== "shell" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose, sub]);

  return (
    <div className="dk-drawer-back" onClick={onClose}>
      <aside className="dk-drawer" onClick={(e) => e.stopPropagation()}>
        <header className="dk-drawer-head">
          <i className={`dk-dot big ${stateTone(c.state)}`} />
          <div className="dk-drawer-title">
            <b>{c.name}</b>
            <span className="sub">{c.image} · {c.id.slice(0, 12)} · {c.status}</span>
          </div>
          <ActionButtons serverId={serverId} c={c} after={reload} onError={setErr} />
          <button className="dk-icon" onClick={onClose} title="Close"><I n="close" /></button>
        </header>
        {err && <div className="banner error dk-banner" onClick={() => setErr("")}>{err}</div>}
        <nav className="dk-subtabs">
          <button className={sub === "logs" ? "active" : ""} onClick={() => setSub("logs")}><I n="fileText" /> Logs</button>
          <button className={sub === "inspect" ? "active" : ""} onClick={() => setSub("inspect")}><span className="nf">{glyph(0xf002)}</span> Inspect</button>
          <button className={sub === "shell" ? "active" : ""} onClick={() => setSub("shell")}><I n="terminal" /> Shell</button>
        </nav>
        <div className="dk-drawer-body">
          {sub === "logs" && <LogsPanel serverId={serverId} c={c} />}
          {sub === "inspect" && <InspectPanel serverId={serverId} id={c.id} />}
          {sub === "shell" && <ShellPanel serverId={serverId} c={c} />}
        </div>
      </aside>
    </div>
  );
}

// ------------------------------------------------------------------ logs

const TS_RE = /^(\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))\s?/;
const ERR_RE = /\b(error|err|fatal|panic|crit|critical|emerg|alert)\b/i;
const WARN_RE = /\b(warn|warning)\b/i;
const INFO_RE = /\b(info|notice)\b/i;
const DEBUG_RE = /\b(debug|trace)\b/i;

function lineLevel(s: string): string {
  // Look only near the start, where loggers put the level; avoids colouring
  // a line red because a message mentions "error" somewhere far in.
  const head = s.slice(0, 120);
  if (ERR_RE.test(head)) return "err";
  if (WARN_RE.test(head)) return "warn";
  if (INFO_RE.test(head)) return "info";
  if (DEBUG_RE.test(head)) return "debug";
  return "";
}

function Highlight({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let i = 0;
  for (;;) {
    const j = lower.indexOf(q, i);
    if (j < 0) break;
    parts.push(<Fragment key={i}>{text.slice(i, j)}</Fragment>, <mark key={`m${j}`}>{text.slice(j, j + q.length)}</mark>);
    i = j + q.length;
  }
  parts.push(<Fragment key="end">{text.slice(i)}</Fragment>);
  return <>{parts}</>;
}

function LogsPanel({ serverId, c }: { serverId: string; c: Container }) {
  const [tail, setTail] = useState(500);
  const [lines, setLines] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [follow, setFollow] = useState(false);
  const [q, setQ] = useState("");
  const [onlyMatches, setOnlyMatches] = useState(true);
  const [wrap, setWrap] = useState(true);
  const [note, setNote] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const load = async () => {
    setLoading(true);
    setErr("");
    try {
      const text = await dockerApi.logs(serverId, c.id, tail);
      const ls = text.split("\n");
      if (ls[ls.length - 1] === "") ls.pop();
      setLines(ls.slice(-MAX_LINES));
      stick.current = true;
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [serverId, c.id, tail]);

  // One streaming `docker logs -f` while Follow is on; stopped on toggle-off / unmount.
  useEffect(() => {
    if (!follow) return;
    let cancelled = false;
    let sid: number | null = null;
    dockerApi
      .follow(serverId, c.id, (batch) => {
        if (cancelled) return;
        if (!batch.length) return setFollow(false); // stream ended on the server side
        setLines((prev) => (prev.length + batch.length > MAX_LINES ? [...prev, ...batch].slice(-MAX_LINES) : [...prev, ...batch]));
      })
      .then(
        (id) => {
          if (cancelled) dockerApi.stopStream(id);
          else sid = id;
        },
        (e) => {
          if (!cancelled) (setErr(errorText(e)), setFollow(false));
        },
      );
    return () => {
      cancelled = true;
      if (sid !== null) dockerApi.stopStream(sid);
    };
  }, [follow, serverId, c.id]);

  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines, q, onlyMatches]);

  const needle = q.trim().toLowerCase();
  const shown = useMemo(() => {
    const rows = lines.map((l, i) => ({ l, i }));
    return needle && onlyMatches ? rows.filter((r) => r.l.toLowerCase().includes(needle)) : rows;
  }, [lines, needle, onlyMatches]);

  const download = async () => {
    setNote("");
    const local = await save({ defaultPath: `${c.name || c.id.slice(0, 12)}.log`, title: "Save container log as" });
    if (!local) return;
    setNote("Downloading…");
    try {
      const n = await dockerApi.downloadLogs(serverId, c.id, local);
      setNote(`Saved ${fmtBytes(n)} to ${local}`);
    } catch (e) {
      setNote("");
      setErr(errorText(e));
    }
  };

  return (
    <div className="dk-logs">
      <div className="dk-bar">
        <label className="dk-inline">
          Tail
          <select value={tail} onChange={(e) => setTail(Number(e.target.value))}>
            {[100, 500, 1000, 5000].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button onClick={load} disabled={loading} title="Reload">{loading ? <span className="spinner" /> : <I n="refresh" />}</button>
        <button
          className={follow ? "dk-follow on" : "dk-follow"}
          onClick={() => setFollow((f) => !f)}
          disabled={!isUp(c.state) && !follow}
          title={isUp(c.state) ? "Stream new lines (one docker logs -f while on)" : "Container is not running"}
        >
          <i /> {follow ? "Following" : "Follow"}
        </button>
        <input className="dk-search" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="dk-inline check" title="Show only matching lines">
          <input type="checkbox" checked={onlyMatches} onChange={(e) => setOnlyMatches(e.target.checked)} /> only matches
        </label>
        <label className="dk-inline check">
          <input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} /> wrap
        </label>
        <button onClick={() => setLines([])} title="Clear view">Clear</button>
        <button onClick={download} title="Download the full log to a file"><I n="import" /> <span className="dk-tl">Download</span></button>
      </div>
      {err && <div className="banner error dk-banner">{err}</div>}
      {note && <div className="dk-note">{note}</div>}
      <div
        ref={box}
        className={`dk-logbox ${wrap ? "wrap" : ""}`}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {!shown.length && !loading && <div className="muted dk-pad">{lines.length ? "No lines match." : "No log output."}</div>}
        {shown.map(({ l, i }) => {
          const m = l.match(TS_RE);
          const body = m ? l.slice(m[0].length) : l;
          const hit = needle && body.toLowerCase().includes(needle);
          return (
            <div key={i} className={`dk-line ${lineLevel(body)} ${hit ? "hit" : ""}`}>
              {m && <span className="ts" title={m[1]}>{m[2]}</span>}
              <span className="msg"><Highlight text={body} q={needle} /></span>
            </div>
          );
        })}
      </div>
      <div className="dk-logfoot sub">
        {lines.length} line{lines.length === 1 ? "" : "s"}
        {needle && ` · ${shown.filter((r) => r.l.toLowerCase().includes(needle)).length} match`}
        {lines.length >= MAX_LINES && ` · showing the last ${MAX_LINES}`}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ inspect

function InspectPanel({ serverId, id }: { serverId: string; id: string }) {
  const [d, setD] = useState<ContainerDetail | null>(null);
  const [err, setErr] = useState("");
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [all, setAll] = useState(false);

  useEffect(() => {
    let alive = true;
    setD(null);
    setErr("");
    setRevealed(new Set());
    setAll(false);
    dockerApi.inspect(serverId, id).then((x) => alive && setD(x), (e) => alive && setErr(errorText(e)));
    return () => {
      alive = false;
    };
  }, [serverId, id]);

  if (err) return <div className="banner error dk-banner">{err}</div>;
  if (!d) return <div className="empty"><span className="spinner" /> Inspecting…</div>;

  const toggle = (k: string) =>
    setRevealed((s) => {
      const n = new Set(s);
      n.has(k) ? n.delete(k) : n.add(k);
      return n;
    });
  const labels = Object.entries(d.labels);

  return (
    <div className="dk-inspect">
      <section className="card">
        <header><h3>Overview</h3></header>
        <dl className="dk-kv">
          <dt>Image</dt><dd>{d.image}</dd>
          <dt>Status</dt><dd><span className={`dk-badge ${stateTone(d.status)}`}>{d.status}</span>{d.health && <span className={`dk-badge ${d.health === "healthy" ? "run" : d.health === "unhealthy" ? "dead" : "pause"}`}>{d.health}</span>}{d.status !== "running" && ` exit ${d.exitCode}`}</dd>
          <dt>Created</dt><dd>{d.created}</dd>
          <dt>Started</dt><dd>{d.startedAt}</dd>
          <dt>Restart</dt><dd>{d.restartPolicy || "no"}{d.restartMax ? ` (max ${d.restartMax})` : ""} · restarted {d.restartCount}×</dd>
          <dt>Command</dt><dd className="mono-wrap">{d.command || "—"}</dd>
          {d.workingDir && <><dt>Workdir</dt><dd>{d.workingDir}</dd></>}
          {d.user && <><dt>User</dt><dd>{d.user}</dd></>}
          <dt>Hostname</dt><dd>{d.hostname}</dd>
          <dt>ID</dt><dd className="mono-wrap muted">{d.id}</dd>
        </dl>
      </section>

      <section className="card">
        <header><h3>Ports</h3></header>
        {d.ports.length ? (
          <div className="dk-scroll"><table className="dk-table small">
            <thead><tr><th>CONTAINER</th><th>HOST</th></tr></thead>
            <tbody>{d.ports.map((p, i) => (
              <tr key={i}><td>{p.container}</td><td>{p.hostPort ? <span className="c-green">{p.hostIp || "*"}:{p.hostPort}</span> : <span className="muted">not published</span>}</td></tr>
            ))}</tbody>
          </table></div>
        ) : <p className="sub">No ports.</p>}
      </section>

      <section className="card">
        <header><h3>Mounts</h3></header>
        {d.mounts.length ? (
          <div className="dk-scroll"><table className="dk-table small">
            <thead><tr><th>TYPE</th><th>SOURCE</th><th>DESTINATION</th><th>MODE</th></tr></thead>
            <tbody>{d.mounts.map((m, i) => (
              <tr key={i}><td>{m.kind}</td><td className="wrapcell">{m.name ?? m.source}</td><td className="wrapcell c-cyan">{m.destination}</td><td>{m.rw ? "rw" : <span className="c-yellow">ro</span>}{m.mode ? ` ${m.mode}` : ""}</td></tr>
            ))}</tbody>
          </table></div>
        ) : <p className="sub">No mounts.</p>}
      </section>

      <section className="card">
        <header><h3>Networks</h3></header>
        {d.networks.length ? (
          <div className="dk-scroll"><table className="dk-table small">
            <thead><tr><th>NETWORK</th><th>IP</th><th>GATEWAY</th><th>ALIASES</th></tr></thead>
            <tbody>{d.networks.map((n) => (
              <tr key={n.name}><td>{n.name}</td><td className="c-green">{n.ip || "—"}</td><td>{n.gateway || "—"}</td><td className="wrapcell">{n.aliases.join(", ")}</td></tr>
            ))}</tbody>
          </table></div>
        ) : <p className="sub">No networks.</p>}
      </section>

      <section className="card">
        <header>
          <h3>Environment</h3>
          {d.env.length > 0 && <button className="link" onClick={() => (setAll(!all), setRevealed(new Set()))}><I n="eye" /> {all ? "Hide all" : "Reveal all"}</button>}
        </header>
        {d.env.length ? (
          <div className="dk-scroll"><table className="dk-table small">
            <tbody>{d.env.map((e, i) => {
              const k = `${i}:${e.key}`;
              const show = all !== revealed.has(k);
              return (
                <tr key={k}>
                  <td className="c-purple">{e.key}</td>
                  <td className="wrapcell">
                    <button className={`dk-secret ${show ? "shown" : ""}`} onClick={() => toggle(k)} title={show ? "Hide" : "Click to reveal"}>
                      {show ? e.value || <span className="muted">(empty)</span> : "••••••••"}
                    </button>
                  </td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <p className="sub">No environment variables.</p>}
      </section>

      <section className="card">
        <header><h3>Labels</h3></header>
        {labels.length ? (
          <div className="dk-scroll"><table className="dk-table small">
            <tbody>{labels.map(([k, v]) => <tr key={k}><td className="muted wrapcell">{k}</td><td className="wrapcell">{v}</td></tr>)}</tbody>
          </table></div>
        ) : <p className="sub">No labels.</p>}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ shell

function ShellPanel({ serverId, c }: { serverId: string; c: Container }) {
  if (!validId(c.id)) return <div className="banner error">Invalid container id.</div>;
  if (c.state !== "running") return <div className="empty">The container is {c.state}; start it to open a shell.</div>;
  const cmd = `docker exec -it ${c.id} sh -c 'command -v bash >/dev/null && exec bash || exec sh'\n`;
  return (
    <div className="dk-shell">
      <div className="sub dk-pad">A new SSH terminal running <code>docker exec</code> into <b>{c.name}</b>. Type <code>exit</code> to leave the container.</div>
      <div className="dk-shell-host">
        <TerminalView serverId={serverId} visible={true} initialInput={cmd} />
      </div>
    </div>
  );
}
