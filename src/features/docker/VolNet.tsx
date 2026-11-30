import { useCallback, useEffect, useState } from "react";
import { I } from "../../icons";
import { errorText } from "../../api";
import { dockerApi, Network, Volume } from "./api";
import { glyph } from "./util";

/** Read-only lists: `docker volume ls`, `docker network ls`. */
export function VolNetTab({ serverId }: { serverId: string }) {
  const [vols, setVols] = useState<Volume[] | null>(null);
  const [nets, setNets] = useState<Network[] | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    setErr("");
    const [v, n] = await Promise.allSettled([dockerApi.volumes(serverId), dockerApi.networks(serverId)]);
    if (v.status === "fulfilled") setVols(v.value);
    else setErr(errorText(v.reason));
    if (n.status === "fulfilled") setNets(n.value);
    else setErr(errorText(n.reason));
  }, [serverId]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="dk-pane">
      <div className="dk-bar">
        <span className="sub dk-grow">Listing only; nothing here changes the server.</span>
        <button onClick={load}><I n="refresh" /> <span className="dk-tl">Refresh</span></button>
      </div>
      {err && <div className="banner error dk-banner">{err}</div>}
      <div className="dk-two">
        <section className="card">
          <header><h3><I n="disk" /> Volumes</h3><span className="sub">{vols?.length ?? ""}</span></header>
          {vols === null ? <div className="empty"><span className="spinner" /></div> : (
            <div className="dk-scroll">
              <table className="dk-table small">
                <thead><tr><th>NAME</th><th>DRIVER</th><th>PROJECT</th><th>MOUNTPOINT</th></tr></thead>
                <tbody>
                  {vols.map((v) => (
                    <tr key={v.name}>
                      <td className="c-cyan wrapcell" title={v.name}>{v.name.length > 40 ? `${v.name.slice(0, 12)}…` : v.name}</td>
                      <td>{v.driver}</td>
                      <td>{v.labels["com.docker.compose.project"] ?? <span className="muted">—</span>}</td>
                      <td className="sub wrapcell">{v.mountpoint}</td>
                    </tr>
                  ))}
                  {!vols.length && <tr><td colSpan={4} className="muted">No volumes.</td></tr>}
                </tbody>
              </table>
            </div>
          )}
        </section>
        <section className="card">
          <header><h3><span className="nf">{glyph(0xf0e8)}</span> Networks</h3><span className="sub">{nets?.length ?? ""}</span></header>
          {nets === null ? <div className="empty"><span className="spinner" /></div> : (
            <div className="dk-scroll">
              <table className="dk-table small">
                <thead><tr><th>NAME</th><th>DRIVER</th><th>SCOPE</th><th>ID</th><th>FLAGS</th></tr></thead>
                <tbody>
                  {nets.map((n) => (
                    <tr key={n.id}>
                      <td className="c-green">{n.name}</td>
                      <td>{n.driver}</td>
                      <td>{n.scope}</td>
                      <td className="dk-id">{n.id.slice(0, 12)}</td>
                      <td>{n.internal && <span className="dk-badge pause">internal</span>}{n.ipv6 && <span className="dk-badge created">ipv6</span>}</td>
                    </tr>
                  ))}
                  {!nets.length && <tr><td colSpan={5} className="muted">No networks.</td></tr>}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
