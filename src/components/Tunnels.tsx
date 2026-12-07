import { FormEvent, useEffect, useState } from "react";
import { I } from "../icons";
import { api, errorText, ServerProfile, TunnelEntry, TunnelKind, TunnelSpec } from "../api";
import { useStore } from "../store";
import { InfoTip } from "./InfoTip";
import { openTerminalLink } from "../openLink";

const kindOf = (t: TunnelSpec): TunnelKind => t.kind ?? "local";
/** Same tunnel (ignores the "start on connect" flag). */
const same = (a: TunnelSpec, b: TunnelSpec) =>
  kindOf(a) === kindOf(b) && a.bindHost === b.bindHost && a.localPort === b.localPort &&
  (kindOf(a) === "dynamic" || (a.remoteHost === b.remoteHost && a.remotePort === b.remotePort));
const fmtBytes = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KiB` : `${(b / 1048576).toFixed(1)} MiB`);

const KINDS: { kind: TunnelKind; label: string; hint: string }[] = [
  { kind: "local", label: "Local (-L)", hint: "A port on this computer reaches a service the server can reach." },
  { kind: "remote", label: "Remote (-R)", hint: "A port on the server reaches a service this computer can reach." },
  { kind: "dynamic", label: "SOCKS (-D)", hint: "A SOCKS5 proxy on this computer; connections leave from the server." },
];

/** Port forwards over this server's connection: local (ssh -L), remote (ssh -R) and SOCKS (ssh -D). */
export function Tunnels({ server }: { server: ServerProfile }) {
  const upsert = useStore((s) => s.upsert);
  const [running, setRunning] = useState<TunnelEntry[]>([]);
  const [err, setErr] = useState("");
  const [form, setForm] = useState({ kind: "local" as TunnelKind, localPort: "", remoteHost: "127.0.0.1", remotePort: "", lan: false, autoStart: false });
  const saved = server.tunnels ?? [];
  // Simple browser: last address per server (local only).
  const webKey = `nt.web.${server.id}`;
  const [web, setWeb] = useState(() => localStorage.getItem(webKey) ?? "");
  const [opening, setOpening] = useState(false);
  const openWeb = async (e: FormEvent) => {
    e.preventDefault();
    if (!web.trim()) return;
    setErr("");
    setOpening(true);
    try {
      localStorage.setItem(webKey, web.trim());
      const r = await api.browserOpen(server.id, server.name, web.trim());
      if (!r.window) await openTerminalLink(r.url);
      api.listTunnels(server.id).then(setRunning, () => {});
    } catch (x) {
      setErr(errorText(x));
    }
    setOpening(false);
  };

  // Local bookkeeping only: refreshing this list sends nothing to the server.
  useEffect(() => {
    let alive = true;
    const tick = () => api.listTunnels(server.id).then((r) => alive && setRunning(r), () => {});
    tick();
    const t = setInterval(tick, 2000);
    return () => ((alive = false), clearInterval(t));
  }, [server.id]);

  const start = async (spec: TunnelSpec) => {
    setErr("");
    try {
      const e = await api.startTunnel(server.id, spec);
      setRunning((r) => [...r, e]);
    } catch (e) {
      setErr(errorText(e));
    }
  };
  const stop = async (id: number) => {
    await api.stopTunnel(id);
    setRunning((r) => r.filter((x) => x.id !== id));
  };
  const save = (tunnels: TunnelSpec[]) => upsert({ ...server, tunnels });

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const dynamic = form.kind === "dynamic";
    const spec: TunnelSpec = {
      kind: form.kind,
      // For "remote" this is where the server listens; most servers only allow loopback anyway.
      bindHost: form.lan ? "0.0.0.0" : "127.0.0.1",
      localPort: Number(form.localPort) || (dynamic ? 1080 : 0),
      remoteHost: dynamic ? "" : form.remoteHost.trim(),
      remotePort: dynamic ? 0 : Number(form.remotePort),
      autoStart: form.autoStart,
    };
    if (!dynamic && (!spec.remoteHost || !spec.remotePort)) return;
    if (!saved.some((s) => same(s, spec))) await save([...saved, spec]);
    await start(spec);
    setForm({ ...form, localPort: "", remotePort: "" });
  };
  const toggleAuto = (spec: TunnelSpec) => save(saved.map((s) => (same(s, spec) ? { ...s, autoStart: !s.autoStart } : s)));

  const rows = [
    ...saved.map((spec) => ({ spec, run: running.find((r) => same(r.status.spec, spec)) })),
    // Tunnels started with port 0 resolve to a real port; still list them.
    ...running.filter((r) => !saved.some((s) => same(s, r.status.spec))).map((run) => ({ spec: run.status.spec, run })),
  ];
  const k = form.kind;

  return (
    <div className="tunnels">
      <form className="tunnel-form web-form" onSubmit={openWeb}>
        <label className="grow">Open in browser
          <input placeholder="localhost:3000" value={web} onChange={(e) => setWeb(e.target.value)} spellCheck={false} autoCapitalize="off" />
        </label>
        <button className="primary" disabled={opening || !web.trim()}><I n="network" /> {opening ? "Opening…" : "Open"}</button>
        <InfoTip label="About the browser">
          Opens a web page that only the server can reach (for example a port blocked by the firewall) through this SSH connection.
          Type a port, host:port or a full address. The window has Back, Reload and Developer tools (F12: console, network) in its menu;
          closing it stops its tunnel. Nothing is kept after it closes.
        </InfoTip>
      </form>
      <form className="tunnel-form" onSubmit={add}>
        <label title={KINDS.find((x) => x.kind === k)?.hint}>Type
          <select value={k} onChange={(e) => setForm({ ...form, kind: e.target.value as TunnelKind })}>
            {KINDS.map((x) => <option key={x.kind} value={x.kind}>{x.label}</option>)}
          </select>
        </label>
        <label>{k === "remote" ? "Server port" : k === "dynamic" ? "SOCKS port" : "Local port"}
          <input inputMode="numeric" placeholder={k === "dynamic" ? "1080" : "auto"} value={form.localPort} onChange={(e) => setForm({ ...form, localPort: e.target.value })} />
        </label>
        {k !== "dynamic" && (
          <>
            <span className="arrow"><I n="tunnel" /></span>
            <label className="grow">{k === "remote" ? "Host (as seen from this computer)" : "Host (as seen from the server)"}
              <input value={form.remoteHost} onChange={(e) => setForm({ ...form, remoteHost: e.target.value })} />
            </label>
            <label>Port<input required inputMode="numeric" placeholder={k === "remote" ? "3000" : "5432"} value={form.remotePort} onChange={(e) => setForm({ ...form, remotePort: e.target.value })} /></label>
          </>
        )}
        <label className="check" title={k === "remote"
          ? "Ask the server to listen on all its addresses (needs GatewayPorts in its sshd_config)"
          : "Let other devices on your network use this tunnel"}>
          <input type="checkbox" checked={form.lan} onChange={(e) => setForm({ ...form, lan: e.target.checked })} /> {k === "remote" ? "Public" : "LAN"}
        </label>
        <label className="check" title="Start this tunnel whenever this server connects or reconnects">
          <input type="checkbox" checked={form.autoStart} onChange={(e) => setForm({ ...form, autoStart: e.target.checked })} /> On connect
        </label>
        <button className="primary" type="submit"><I n="plus" /> Add & start</button>
      </form>
      {err && <div className="banner error">{err}</div>}

      <div className="tunnel-list">
        {!rows.length && (
          <p className="sub">
            No tunnels yet. Local, Remote or SOCKS.
            <InfoTip label="About tunnel types">
              Local: forward a port here to a service the server can reach, e.g. local 5433 → 127.0.0.1:5432 to use the
              server's PostgreSQL from this computer. Remote: let the server reach a service on this computer. SOCKS: point a
              browser at 127.0.0.1:1080 to browse from the server's network. Traffic goes through the existing SSH connection.
            </InfoTip>
          </p>
        )}
        {rows.map(({ spec, run }, i) => {
          const kind = kindOf(spec);
          const isSaved = saved.some((s) => same(s, spec));
          const listen = run ? run.status.local : `${spec.bindHost}:${spec.localPort || "auto"}`;
          return (
            <div key={i} className={`tunnel ${run ? "on" : ""}`}>
              <span className={`dot ${run ? "connected" : ""}`} />
              <span className="kind">{kind === "local" ? "-L" : kind === "remote" ? "-R" : "SOCKS"}</span>
              <code className="grow">
                {kind === "dynamic" ? `${listen} (SOCKS5)` : kind === "remote" ? `server ${listen} → ${spec.remoteHost}:${spec.remotePort} here` : `${listen} → ${spec.remoteHost}:${spec.remotePort}`}
                {spec.bindHost !== "127.0.0.1" && <span className="warn-text"> · {kind === "remote" ? "public" : "LAN"}</span>}
              </code>
              {run && (
                <span className="sub">
                  {run.status.active} open · {run.status.total} total · ↑{fmtBytes(run.status.bytesOut)} ↓{fmtBytes(run.status.bytesIn)}
                  {run.status.failed > 0 && <span className="warn-text"> · {run.status.failed} failed</span>}
                </span>
              )}
              {isSaved && (
                <label className="check" title="Start this tunnel whenever this server connects or reconnects">
                  <input type="checkbox" checked={!!spec.autoStart} onChange={() => toggleAuto(spec)} /> On connect
                </label>
              )}
              {run ? <button onClick={() => stop(run.id)}><I n="pause" /> Stop</button> : <button onClick={() => start(spec)}><I n="plug" /> Start</button>}
              {isSaved && (
                <button className="danger" title="Forget this tunnel" onClick={() => (run && stop(run.id), save(saved.filter((s) => !same(s, spec))))}>×</button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
