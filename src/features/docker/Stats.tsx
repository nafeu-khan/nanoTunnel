import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { I } from "../../icons";
import { errorText } from "../../api";
import { ContainerStats, dockerApi } from "./api";
import { fmtBytes, Led, level, useAutoRefresh } from "./util";

type SortKey = "name" | "cpu" | "mem" | "net" | "block" | "pids";

/** `docker stats --no-stream`, on open + Refresh, optional 5 s auto-refresh (off by default). */
export function StatsTab({ serverId }: { serverId: string }) {
  const [rows, setRows] = useState<ContainerStats[] | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(false);
  const [at, setAt] = useState<Date | null>(null);
  const [sort, setSort] = useState<[SortKey, boolean]>(["cpu", true]);
  const inflight = useRef(false);

  const load = useCallback(async () => {
    if (inflight.current) return; // never stack docker stats calls
    inflight.current = true;
    setBusy(true);
    try {
      setRows(await dockerApi.stats(serverId));
      setAt(new Date());
      setErr("");
    } catch (e) {
      setErr(errorText(e));
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  }, [serverId]);

  useEffect(() => {
    load();
  }, [load]);
  useAutoRefresh(auto, load, 5000);

  const sorted = useMemo(() => {
    const [k, desc] = sort;
    const val = (r: ContainerStats): number | string => {
      switch (k) {
        case "name": return r.name;
        case "cpu": return r.cpuPct ?? -1;
        case "mem": return r.memUsed ?? -1;
        case "net": return (r.netRx ?? 0) + (r.netTx ?? 0);
        case "block": return (r.blockRead ?? 0) + (r.blockWrite ?? 0);
        case "pids": return r.pids ?? -1;
      }
    };
    return [...(rows ?? [])].sort((a, b) => {
      const x = val(a), y = val(b);
      const c = typeof x === "string" ? x.localeCompare(y as string) : x - (y as number);
      return desc ? -c : c;
    });
  }, [rows, sort]);

  const totals = useMemo(() => {
    const r = rows ?? [];
    const cpu = r.reduce((a, x) => a + (x.cpuPct ?? 0), 0);
    const mem = r.reduce((a, x) => a + (x.memUsed ?? 0), 0);
    const limit = r.reduce((m, x) => Math.max(m, x.memLimit ?? 0), 0);
    const pids = r.reduce((a, x) => a + (x.pids ?? 0), 0);
    const net = r.reduce((a, x) => a + (x.netRx ?? 0) + (x.netTx ?? 0), 0);
    return { cpu, mem, limit, pids, net, n: r.length };
  }, [rows]);

  const th = (k: SortKey, label: string, cls = "") => (
    <th className={`sortable ${cls} ${sort[0] === k ? "on" : ""}`} onClick={() => setSort(([s, d]) => [k, s === k ? !d : k !== "name"])}>
      {label}{sort[0] === k ? (sort[1] ? " ▾" : " ▴") : ""}
    </th>
  );

  const memPctTotal = totals.limit ? (totals.mem / totals.limit) * 100 : 0;

  return (
    <div className="dk-pane dk-stats">
      <div className="dk-bar">
        <button onClick={load} disabled={busy}>{busy ? <span className="spinner" /> : <I n="refresh" />} Refresh</button>
        <label className={`dk-auto ${auto ? "on" : ""}`} title="Runs docker stats every 5 s while this tab is visible">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
          <i /> auto 5s
        </label>
        <span className="sub dk-grow">{at ? `sampled ${at.toLocaleTimeString()}` : ""}</span>
        <span className={`dk-live ${auto ? "on" : ""}`}><i /> {auto ? "LIVE" : "SNAPSHOT"}</span>
      </div>
      {err && <div className="banner error dk-banner">{err}</div>}

      <div className="dk-tiles">
        <div className={`tile dk-tile ${level(Math.min(100, totals.cpu))}`}>
          <span className="lbl">CPU (all containers)</span>
          <strong>{totals.cpu.toFixed(1)}<small>%</small></strong>
          <Led pct={Math.min(100, totals.cpu)} segs={24} />
        </div>
        <div className={`tile dk-tile ${level(memPctTotal)}`}>
          <span className="lbl">Memory</span>
          <strong>{fmtBytes(totals.mem)}</strong>
          <Led pct={memPctTotal} segs={24} />
          <span className="sub">of {fmtBytes(totals.limit || null)}</span>
        </div>
        <div className="tile dk-tile cyan">
          <span className="lbl">Running</span>
          <strong>{totals.n}</strong>
          <span className="sub">{totals.pids} PIDs</span>
        </div>
        <div className="tile dk-tile purple">
          <span className="lbl">Net I/O (total)</span>
          <strong>{fmtBytes(totals.net)}</strong>
          <span className="sub">since container start</span>
        </div>
      </div>

      {rows === null && !err && <div className="empty"><span className="spinner" /> Sampling docker stats…</div>}
      {rows && !rows.length && <div className="empty">No running containers.</div>}
      {rows && rows.length > 0 && (
        <div className="card dk-stats-card">
          <div className="dk-scroll">
            <table className="dk-table dk-statt">
              <thead>
                <tr>
                  {th("name", "NAME")}
                  {th("cpu", "CPU %")}
                  {th("mem", "MEM USAGE / LIMIT")}
                  {th("net", "NET I/O", "r")}
                  {th("block", "BLOCK I/O", "r")}
                  {th("pids", "PIDS", "r")}
                </tr>
              </thead>
              <tbody>
                {sorted.map((r) => {
                  const cpu = r.cpuPct;
                  const mem = r.memPct;
                  return (
                    <tr key={r.id}>
                      <td className="name"><b>{r.name}</b><div className="dk-id">{r.id.slice(0, 12)}</div></td>
                      <td className="meter-cell">
                        <div className="dk-mrow">
                          <Led pct={cpu == null ? null : Math.min(100, cpu)} segs={16} />
                          <b className={cpu == null ? "muted" : level(Math.min(100, cpu))}>{cpu == null ? "--" : `${cpu.toFixed(2)}%`}</b>
                        </div>
                      </td>
                      <td className="meter-cell">
                        <div className="dk-mrow">
                          <Led pct={mem} segs={16} />
                          <b className={mem == null ? "muted" : level(mem)}>{mem == null ? "--" : `${mem.toFixed(1)}%`}</b>
                        </div>
                        <div className="dk-id">{r.memUsed != null ? `${fmtBytes(r.memUsed)} / ${fmtBytes(r.memLimit)}` : r.memUsage}</div>
                      </td>
                      <td className="r io">
                        {r.netRx != null ? <><span className="c-green">↓{fmtBytes(r.netRx)}</span> <span className="c-cyan">↑{fmtBytes(r.netTx)}</span></> : r.netIo}
                      </td>
                      <td className="r io">
                        {r.blockRead != null ? <><span className="c-purple">R {fmtBytes(r.blockRead)}</span> <span className="c-orange">W {fmtBytes(r.blockWrite)}</span></> : r.blockIo}
                      </td>
                      <td className="r num">{r.pids ?? "--"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
