import { FormEvent, useEffect, useState } from "react";
import { I } from "../icons";
import { api, errorText, ServerProfile, TunnelEntry, TunnelSpec } from "../api";
import { useStore } from "../store";

const same = (a: TunnelSpec, b: TunnelSpec) =>
  a.bindHost === b.bindHost && a.localPort === b.localPort && a.remoteHost === b.remoteHost && a.remotePort === b.remotePort;
const fmtBytes = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KiB` : `${(b / 1048576).toFixed(1)} MiB`);

/** Local port forwards (ssh -L) over this server's connection. */
export function Tunnels({ server }: { server: ServerProfile }) {
  const upsert = useStore((s) => s.upsert);
  const [running, setRunning] = useState<TunnelEntry[]>([]);
  const [err, setErr] = useState("");
  const [form, setForm] = useState({ localPort: "", remoteHost: "127.0.0.1", remotePort: "", lan: false });
  const saved = server.tunnels ?? [];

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
    const spec: TunnelSpec = {
      bindHost: form.lan ? "0.0.0.0" : "127.0.0.1",
      localPort: Number(form.localPort) || 0,
      remoteHost: form.remoteHost.trim(),
      remotePort: Number(form.remotePort),
    };
    if (!spec.remoteHost || !spec.remotePort) return;
    if (!saved.some((s) => same(s, spec))) await save([...saved, spec]);
    await start(spec);
    setForm({ ...form, localPort: "", remotePort: "" });
  };

  const rows = [
    ...saved.map((spec) => ({ spec, run: running.find((r) => same(r.status.spec, spec)) })),
    // Tunnels started with port 0 resolve to a real port; still list them.
    ...running.filter((r) => !saved.some((s) => same(s, r.status.spec))).map((run) => ({ spec: run.status.spec, run })),
  ];

  return (
    <div className="tunnels">
      <form className="tunnel-form" onSubmit={add}>
        <label>Local port<input inputMode="numeric" placeholder="auto" value={form.localPort} onChange={(e) => setForm({ ...form, localPort: e.target.value })} /></label>
        <span className="arrow"><I n="tunnel" /></span>
        <label className="grow">Host (as seen from the server)<input value={form.remoteHost} onChange={(e) => setForm({ ...form, remoteHost: e.target.value })} /></label>
        <label>Port<input required inputMode="numeric" placeholder="5432" value={form.remotePort} onChange={(e) => setForm({ ...form, remotePort: e.target.value })} /></label>
        <label className="check" title="Let other devices on your network use this tunnel">
          <input type="checkbox" checked={form.lan} onChange={(e) => setForm({ ...form, lan: e.target.checked })} /> LAN
        </label>
        <button className="primary" type="submit"><I n="plus" /> Add & start</button>
      </form>
      {err && <div className="banner error">{err}</div>}

      <div className="tunnel-list">
        {!rows.length && (
          <p className="sub">
            Forward a local port to a service the server can reach, e.g. local 5433 → 127.0.0.1:5432 to use the server's
            PostgreSQL from this computer. Traffic goes through the existing SSH connection.
          </p>
        )}
        {rows.map(({ spec, run }, i) => (
          <div key={i} className={`tunnel ${run ? "on" : ""}`}>
            <span className={`dot ${run ? "connected" : ""}`} />
            <code className="grow">
              {run ? run.status.local : `${spec.bindHost}:${spec.localPort || "auto"}`} → {spec.remoteHost}:{spec.remotePort}
              {spec.bindHost !== "127.0.0.1" && <span className="warn-text"> · LAN</span>}
            </code>
            {run && (
              <span className="sub">
                {run.status.active} open · {run.status.total} total · ↑{fmtBytes(run.status.bytesOut)} ↓{fmtBytes(run.status.bytesIn)}
                {run.status.failed > 0 && <span className="warn-text"> · {run.status.failed} refused by server</span>}
              </span>
            )}
            {run ? <button onClick={() => stop(run.id)}><I n="pause" /> Stop</button> : <button onClick={() => start(spec)}><I n="plug" /> Start</button>}
            {saved.some((s) => same(s, spec)) && (
              <button className="danger" title="Forget this tunnel" onClick={() => (run && stop(run.id), save(saved.filter((s) => !same(s, spec))))}>×</button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
