import { useEffect, useState } from "react";
import { api, errorText, ProcUsage, UsageNode } from "../api";
import { I, IconName } from "../icons";
import { useStore } from "../store";
import { InfoTip } from "./InfoTip";

/** How often an open usage panel asks the server. Nothing is asked while every panel is closed. */
const POLL_MS = 3000;
const SHOW = 8; // rows per level before "+ N more"

const fmtMem = (b: number) => {
  const u = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) (b /= 1024), i++;
  return `${b.toFixed(b >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
};
const KIND_ICON: Partial<Record<UsageNode["kind"], IconName>> = {
  containers: "docker", container: "docker", services: "cog", service: "cog",
  user: "terminal", kernel: "linux", other: "server",
};

/** Remembered per viewer (this browser profile only); failures just mean "closed". */
export function usePersistedFlag(key: string): [boolean, (v: boolean) => void] {
  const [v, setV] = useState(() => {
    try { return localStorage.getItem(key) === "1"; } catch { return false; }
  });
  const set = (x: boolean) => {
    setV(x);
    try { localStorage.setItem(key, x ? "1" : "0"); } catch { /* private mode etc. */ }
  };
  return [v, set];
}

/**
 * Samples per-program usage only while `enabled` (a panel is open on the visible
 * dashboard) and the window isn't minimized. Turning it off ends the server-side reader.
 */
export function useProcUsage(serverId: string, enabled: boolean) {
  const hidden = useStore((s) => s.windowHidden);
  const on = enabled && !hidden;
  const [data, setData] = useState<ProcUsage | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => setData(null), [serverId]);
  useEffect(() => {
    if (!on) return;
    let alive = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const u = await api.procsSample(serverId);
        if (alive) (setData(u), setErr(""));
      } catch (e) {
        if (alive) setErr(errorText(e));
      }
      if (alive) timer = window.setTimeout(tick, POLL_MS);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
      api.procsStop(serverId).catch(() => {});
    };
  }, [serverId, on]);

  return { data, err, active: on };
}

/** Collapsible Task-Manager-style tree, sorted by the card's metric. */
export function UsageBreakdown({ usage, metric, open, onToggle, memTotal }: {
  usage: ReturnType<typeof useProcUsage>;
  metric: "cpu" | "mem";
  open: boolean;
  onToggle: (v: boolean) => void;
  memTotal: number;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [limits, setLimits] = useState<Record<string, number>>({});
  const { data, err, active } = usage;
  const key = (n: UsageNode) => (metric === "cpu" ? n.cpu_percent : n.mem_bytes);
  const sorted = (ns: UsageNode[]) => [...ns].sort((a, b) => key(b) - key(a) || b.mem_bytes - a.mem_bytes);
  const toggle = (id: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });

  const rows: React.ReactNode[] = [];
  const walk = (nodes: UsageNode[], depth: number, parent: string) => {
    const list = sorted(nodes);
    const limit = limits[parent] ?? SHOW;
    for (const n of list.slice(0, limit)) {
      const kids = n.children.length > 0;
      const isOpen = kids && expanded.has(n.id);
      const cpu = data?.cpu_ready ? `${n.cpu_percent.toFixed(n.cpu_percent < 10 ? 1 : 0)}%` : "…";
      const memPct = memTotal ? (n.mem_bytes / memTotal) * 100 : 0;
      const ico = KIND_ICON[n.kind];
      const bar = metric === "cpu" ? Math.min(n.cpu_percent, 100) : memPct;
      rows.push(
        <tr key={n.id} className={`u-row d${depth} ${kids ? "kids" : ""}`} onClick={kids ? () => toggle(n.id) : undefined}>
          <td className="u-name" style={{ paddingLeft: 6 + depth * 16 }} title={n.pid ? `pid ${n.pid}` : n.label}>
            <span className="u-tw">{kids && <I n={isOpen ? "chevDown" : "chevRight"} />}</span>
            {ico && <I n={ico} className="u-ico" />}
            <span className="u-label">{n.label}</span>
            {n.pid != null && <span className="u-pid">{n.pid}</span>}
            {n.procs > 1 && <span className="u-cnt">×{n.procs}</span>}
          </td>
          <td className="u-bar"><i style={{ width: `${Math.max(bar, 0.5)}%` }} className={metric === "cpu" ? "cpu" : "mem"} /></td>
          {metric === "cpu" ? (
            <><td className="num u-main">{cpu}</td><td className="num muted">{fmtMem(n.mem_bytes)}</td></>
          ) : (
            <><td className="num u-main">{fmtMem(n.mem_bytes)}</td><td className="num muted">{cpu}</td></>
          )}
        </tr>,
      );
      if (isOpen) walk(n.children, depth + 1, n.id);
    }
    if (list.length > limit) {
      rows.push(
        <tr key={`${parent}#more`} className="u-more">
          <td colSpan={4} style={{ paddingLeft: 28 + depth * 16 }}>
            <button className="link" onClick={() => setLimits((l) => ({ ...l, [parent]: limit + 25 }))}>
              + {list.length - limit} more
            </button>
          </td>
        </tr>,
      );
    }
  };
  if (data) walk(data.groups, 0, "");

  return (
    <div className={`usage ${open ? "open" : ""}`}>
      <button className="usage-toggle" onClick={() => onToggle(!open)} aria-expanded={open}
        title={open ? "Stop sampling programs on the server" : "Show which programs use the most " + (metric === "cpu" ? "CPU" : "memory")}>
        <I n={open ? "chevDown" : "chevRight"} /> Usage by program
        {open && <span className={`u-live ${active ? "on" : ""}`}>{active ? `live · ${POLL_MS / 1000}s` : "paused"}</span>}
        {!open && <span className="sub"> · sampled only while open</span>}
      </button>
      {open && (
        <>
          {err && <div className="banner error">{err}</div>}
          {!data && !err && <p className="sub"><span className="spinner" /> reading /proc…</p>}
          {data && (
            <table className="stat-table usage-table">
              <thead>
                <tr>
                  <th>PROGRAM</th><th />
                  {metric === "cpu" ? <><th className="num">CPU</th><th className="num">MEM</th></> : <><th className="num">MEM</th><th className="num">CPU</th></>}
                </tr>
              </thead>
              <tbody>{rows}</tbody>
            </table>
          )}
          {data && (
            <p className="sub">
              {data.total_procs} processes{data.cpu_ready ? "" : " · measuring CPU…"}
              <InfoTip label="How usage is measured">
                CPU is the share of the whole machine. Memory is RSS (shared pages are counted per process).
                Programs are sampled only while this list is open.
              </InfoTip>
            </p>
          )}
        </>
      )}
    </div>
  );
}
