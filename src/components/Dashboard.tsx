import { useId, useState } from "react";
import { I, IconName } from "../icons";
import { HISTORY, Live } from "../store";
import { usePersistedFlag, useProcUsage, UsageBreakdown } from "./UsageBreakdown";

export const fmtBytes = (b: number) => {
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) (b /= 1024), i++;
  return `${b.toFixed(b >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
};
const fmtRate = (b: number) => `${fmtBytes(b)}/s`;
const fmtUptime = (s: number) => {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m`;
};
export const level = (pct: number) => (pct >= 90 ? "crit" : pct >= 70 ? "warn" : "ok");
const stats = (a: number[]) =>
  a.length ? { peak: Math.max(...a), avg: a.reduce((x, y) => x + y, 0) / a.length } : { peak: 0, avg: 0 };

/** Radial gauge (270° arc), btop/docker-desktop style. */
function Gauge({ pct, label, icon, value, sub, color }: { pct: number; label: string; icon: IconName; value: string; sub: string; color: string }) {
  const R = 50, C = 2 * Math.PI * R, arc = C * 0.75;
  const p = Math.max(0, Math.min(100, pct));
  return (
    <section className={`gauge tile ${level(p)}`} style={{ "--ok": color } as React.CSSProperties}>
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <circle className="track" cx="60" cy="60" r={R} strokeDasharray={`${arc} ${C}`} transform="rotate(135 60 60)" />
        <circle className="val" cx="60" cy="60" r={R} strokeDasharray={`${(arc * p) / 100} ${C}`} transform="rotate(135 60 60)" />
      </svg>
      <div className="g-center">
        <strong>{value}</strong>
        <span className="g-label"><I n={icon} /> {label}</span>
      </div>
      <div className="g-sub">{sub}</div>
    </section>
  );
}

/** Segmented LED meter: lights up green → amber → red along its length. */
/** `tone` = one fixed colour (for values where "high" is not bad, like free memory). */
function Meter({ pct, segs = 24, tone }: { pct: number; segs?: number; tone?: string }) {
  const lit = Math.round((Math.max(0, Math.min(100, pct)) / 100) * segs);
  return (
    <div className={tone ? "meter tone" : "meter"} style={{ gridTemplateColumns: `repeat(${segs}, 1fr)`, "--t": tone } as React.CSSProperties}>
      {Array.from({ length: segs }, (_, i) => {
        const at = (i + 1) / segs;
        return <i key={i} className={`${i < lit ? "on" : ""} ${at > 0.9 ? "crit" : at > 0.7 ? "warn" : "ok"}`} />;
      })}
    </div>
  );
}

type Series = { data: number[]; color: string };

/** Area chart with grid; data scrolls in from the right like `btop`. */
function Chart({ series, max, height = 110 }: { series: Series[]; max?: number; height?: number }) {
  const uid = useId().replace(/:/g, "");
  const W = 600, H = height;
  const top = max ?? Math.max(1, ...series.flatMap((s) => s.data)) * 1.2;
  const step = W / (HISTORY - 1);
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ height }}>
      <defs>
        {series.map((s, k) => (
          <linearGradient key={k} id={`${uid}g${k}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={s.color} stopOpacity=".45" />
            <stop offset="100%" stopColor={s.color} stopOpacity="0" />
          </linearGradient>
        ))}
      </defs>
      {[0.25, 0.5, 0.75].map((f) => <line key={f} className="grid" x1="0" x2={W} y1={H * f} y2={H * f} />)}
      {Array.from({ length: 9 }, (_, k) => <line key={k} className="grid v" y1="0" y2={H} x1={(W / 10) * (k + 1)} x2={(W / 10) * (k + 1)} />)}
      {series.map((s, k) => {
        if (s.data.length < 2) return null;
        const x0 = W - (s.data.length - 1) * step;
        const pts = s.data.map((v, i) => `${(x0 + i * step).toFixed(1)},${(H - Math.min(1, v / top) * (H - 2)).toFixed(1)}`).join(" ");
        return (
          <g key={k}>
            <polygon points={`${x0.toFixed(1)},${H} ${pts} ${W},${H}`} fill={`url(#${uid}g${k})`} />
            <polyline points={pts} className="line" stroke={s.color} />
          </g>
        );
      })}
    </svg>
  );
}

function Card({ icon, title, right, className, children }: {
  icon: IconName; title: string; right?: React.ReactNode; className?: string; children: React.ReactNode;
}) {
  return (
    <section className={`card ${className ?? ""}`}>
      <header>
        <h3><I n={icon} /> {title}</h3>
        {right}
      </header>
      {children}
    </section>
  );
}

/** Container/bridge plumbing: summed into one row in the compact network view. */
const VIRTUAL_IFACE = /^(veth|br-|docker\d|cni|flannel|cali|vxlan|virbr|kube-|weave)/;
const NET_TOP = 4;

export function Dashboard({ live, serverId }: { live: Live; serverId: string }) {
  // Hooks first (before any early return). Open state is remembered per viewer,
  // so people who always want the breakdown don't have to re-open it.
  const [cpuOpen, setCpuOpen] = usePersistedFlag("dash.usage.cpu");
  const [memOpen, setMemOpen] = usePersistedFlag("dash.usage.mem");
  const [netAll, setNetAll] = usePersistedFlag("dash.net.all");
  const [netPeek, setNetPeek] = useState(false);
  const usage = useProcUsage(serverId, cpuOpen || memOpen);
  const m = live.metrics;
  if (!m) return <div className="empty"><span className="spinner" /> Waiting for the first sample…</div>;
  const cores = m.per_core_percent.length || 1;
  const rx = live.rxHist[live.rxHist.length - 1] ?? 0, tx = live.txHist[live.txHist.length - 1] ?? 0;
  const memUsed = (m.mem.total_kb - m.mem.available_kb) * 1024, memTotal = m.mem.total_kb * 1024;
  const swapUsed = (m.mem.swap_total_kb - m.mem.swap_free_kb) * 1024, swapTotal = m.mem.swap_total_kb * 1024;
  const swapPct = swapTotal ? (swapUsed / swapTotal) * 100 : 0;
  const loadPct = (m.load.one / cores) * 100;
  const cpu = stats(live.cpuHist), mem = stats(live.memHist), rxs = stats(live.rxHist), txs = stats(live.txHist);
  const fg = live.mode === "foreground";

  // Network: busiest interfaces first. Compact view = top physical interfaces plus one
  // summed row for container/bridge interfaces; "all" lists every one. No extra polling.
  const showAllNet = netAll || netPeek;
  const byRate = [...m.net].sort((a, b) => b.rx_bytes_per_sec + b.tx_bytes_per_sec - (a.rx_bytes_per_sec + a.tx_bytes_per_sec));
  type NetRow = { iface: string; rx: number; tx: number; group?: boolean; title?: string };
  const asRow = (n: (typeof m.net)[number]): NetRow => ({ iface: n.iface, rx: n.rx_bytes_per_sec, tx: n.tx_bytes_per_sec });
  let netRows: NetRow[];
  if (showAllNet || m.net.length <= NET_TOP) netRows = byRate.map(asRow);
  else {
    const virt = byRate.filter((n) => VIRTUAL_IFACE.test(n.iface));
    const phys = byRate.filter((n) => !VIRTUAL_IFACE.test(n.iface));
    netRows = phys.slice(0, NET_TOP).map(asRow);
    if (virt.length)
      netRows.push({
        iface: `containers & bridges (${virt.length})`, group: true,
        rx: virt.reduce((a, n) => a + n.rx_bytes_per_sec, 0), tx: virt.reduce((a, n) => a + n.tx_bytes_per_sec, 0),
        title: virt.map((n) => n.iface).join(", "),
      });
  }

  return (
    <div className="dashboard">
      <div className="dash-meta">
        <span className={`live ${fg ? "on" : ""}`}><i /> {fg ? "LIVE · 2s" : live.mode === "paused" ? "PAUSED" : "SLOW · 15s"}</span>
        <span><I n="clock" /> up <b>{fmtUptime(m.uptime_secs)}</b></span>
        <span><I n="cpu" /> <b>{m.per_core_percent.length || "–"}</b> cores</span>
        <span><I n="tasks" /> <b>{m.load.running}</b>/{m.load.total_tasks} tasks</span>
        {m.procs_blocked > 0 && <span className="warn-text"><I n="bolt" /> {m.procs_blocked} blocked on I/O</span>}
        <span className="tier" title={live.tier === "sftp"
          ? "Reads /proc over the shared SFTP channel. Starts 0 processes per sample."
          : "One persistent bash using builtins only. Starts 0 processes per sample."}>
          <I n="heart" /> agentless · {live.tier === "sftp" ? "SFTP /proc" : "exec loop"}
        </span>
      </div>

      <div className="gauges">
        <Gauge pct={m.cpu_percent ?? 0} icon="cpu" color="var(--green)" label="CPU" value={m.cpu_percent == null ? "–" : `${m.cpu_percent.toFixed(0)}%`}
          sub={`peak ${cpu.peak.toFixed(0)}% · avg ${cpu.avg.toFixed(0)}%`} />
        <Gauge pct={m.mem_used_percent} icon="memory" color="var(--blue)" label="MEM" value={`${m.mem_used_percent.toFixed(0)}%`}
          sub={`${fmtBytes(memUsed)} / ${fmtBytes(memTotal)}`} />
        <Gauge pct={swapPct} icon="swap" color="var(--purple)" label="SWAP" value={swapTotal ? `${swapPct.toFixed(0)}%` : "off"}
          sub={swapTotal ? `${fmtBytes(swapUsed)} / ${fmtBytes(swapTotal)}` : "no swap configured"} />
        <Gauge pct={loadPct} icon="gauge" color="var(--cyan)" label="LOAD" value={m.load.one.toFixed(2)}
          sub={`${m.load.five.toFixed(2)} · ${m.load.fifteen.toFixed(2)} (5m · 15m)`} />
      </div>

      <div className="cards">
        <Card icon="cpu" title="CPU" className="span2"
          right={<span className={`big ${level(m.cpu_percent ?? 0)}`}>{m.cpu_percent == null ? "–" : `${m.cpu_percent.toFixed(1)}%`}</span>}>
          <Chart series={[{ data: live.cpuHist, color: "var(--green)" }]} max={100} />
          {cores <= 16 ? (
            <div className="corelist">
              {m.per_core_percent.map((c, i) => (
                <div key={i} className="corerow">
                  <span className="lbl">cpu{i}</span>
                  <Meter pct={c} segs={20} />
                  <b className={level(c)}>{c.toFixed(0).padStart(3, " ")}%</b>
                </div>
              ))}
            </div>
          ) : (
            <div className="heat">
              {m.per_core_percent.map((c, i) => (
                <div key={i} title={`cpu${i}: ${c.toFixed(0)}%`} style={{ "--p": c / 100 } as React.CSSProperties}
                  className={`hcell ${level(c)}`}>{c.toFixed(0)}</div>
              ))}
            </div>
          )}
          <UsageBreakdown usage={usage} metric="cpu" open={cpuOpen} onToggle={setCpuOpen} memTotal={memTotal} />
        </Card>

        <Card icon="memory" title="Memory" right={<span className={`big ${level(m.mem_used_percent)} c-blue`}>{m.mem_used_percent.toFixed(1)}%</span>}>
          <Chart series={[{ data: live.memHist, color: "var(--blue)" }]} max={100} />
          <div className="kv">
            <span>used</span><Meter pct={m.mem_used_percent} tone="var(--blue)" /><b>{fmtBytes(memUsed)}</b>
            <span>avail</span><Meter pct={100 - m.mem_used_percent} tone="var(--green)" /><b>{fmtBytes(m.mem.available_kb * 1024)}</b>
            {swapTotal > 0 && <><span>swap</span><Meter pct={swapPct} tone="var(--purple)" /><b>{fmtBytes(swapUsed)}</b></>}
          </div>
          <p className="sub">peak {mem.peak.toFixed(1)}% · avg {mem.avg.toFixed(1)}% · total {fmtBytes(memTotal)}</p>
          <UsageBreakdown usage={usage} metric="mem" open={memOpen} onToggle={setMemOpen} memTotal={memTotal} />
        </Card>

        <Card icon="network" title="Network"
          right={<span className="rates"><span className="c-cyan"><I n="down" /> {fmtRate(rx)}</span> <span className="c-pink"><I n="up" /> {fmtRate(tx)}</span></span>}>
          <Chart series={[{ data: live.rxHist, color: "var(--cyan)" }, { data: live.txHist, color: "var(--pink)" }]} />
          <table className="stat-table">
            <thead><tr><th>IFACE</th><th className="num">RX/s</th><th className="num">TX/s</th></tr></thead>
            <tbody>
              {netRows.map((n) => (
                <tr key={n.iface} className={n.group ? "net-group" : ""} title={n.title}>
                  <td>{n.iface}</td>
                  <td className="num c-cyan">{fmtRate(n.rx)}</td>
                  <td className="num c-pink">{fmtRate(n.tx)}</td>
                </tr>
              ))}
              {!m.net.length && <tr><td colSpan={3} className="sub">no interfaces</td></tr>}
            </tbody>
          </table>
          {m.net.length > NET_TOP && (
            <div className="net-foot">
              <button className="link" onClick={() => (netAll ? setNetAll(false) : setNetPeek(!netPeek))}>
                {showAllNet ? `Show top ${NET_TOP}` : `Show all ${m.net.length} interfaces`}
              </button>
              <label className="toggle" title="Remember: always list every interface">
                <input type="checkbox" checked={netAll} onChange={(e) => (setNetAll(e.target.checked), setNetPeek(false))} /> always
              </label>
            </div>
          )}
          <p className="sub">peak <I n="down" /> {fmtRate(rxs.peak)} · <I n="up" /> {fmtRate(txs.peak)}</p>
        </Card>

        <Card icon="disk" title="Filesystems" className="span2" right={<span className="sub">every 60 s · statvfs</span>}>
          <table className="stat-table disks">
            <thead><tr><th>MOUNT</th><th>USAGE</th><th className="num">USED</th><th className="num">SIZE</th><th className="num">USE%</th></tr></thead>
            <tbody>
              {(live.disks ?? []).map((d) => {
                const pct = d.total_bytes ? (d.used_bytes / d.total_bytes) * 100 : 0;
                return (
                  <tr key={d.mount}>
                    <td className="mount" title={d.mount}>{d.mount}</td>
                    <td className="usage"><Meter pct={pct} segs={30} /></td>
                    <td className="num">{fmtBytes(d.used_bytes)}</td>
                    <td className="num muted">{fmtBytes(d.total_bytes)}</td>
                    <td className={`num ${level(pct)}`}><b>{pct.toFixed(0)}%</b></td>
                  </tr>
                );
              })}
              {!live.disks && <tr><td colSpan={5} className="sub">loading…</td></tr>}
            </tbody>
          </table>
        </Card>
      </div>
    </div>
  );
}
