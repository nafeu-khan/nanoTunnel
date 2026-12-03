import { useMemo, useState } from "react";
import { I } from "../../icons";
import { errorText } from "../../api";
import { Container, ContainerAction, dockerApi, validId } from "./api";
import { glyph, isUp, stateTone } from "./util";
import { ContainerDrawer } from "./ContainerDetail";
import { ask } from "../../ask";

type Filter = "all" | "running" | "stopped";

const ACTION_META: Record<ContainerAction, { label: string; glyph: string; confirm?: string; danger?: boolean }> = {
  start: { label: "Start", glyph: glyph(0xf04b) },
  stop: { label: "Stop", glyph: glyph(0xf04d), confirm: "Stop container {n}?" },
  restart: { label: "Restart", glyph: glyph(0xf01e), confirm: "Restart container {n}?" },
  pause: { label: "Pause", glyph: glyph(0xf04c) },
  unpause: { label: "Unpause", glyph: glyph(0xf04b) },
  remove: { label: "Remove", glyph: glyph(0xf1f8), confirm: "Remove container {n}? This deletes the container (not its volumes or image).", danger: true },
};

export function actionsFor(state: string): ContainerAction[] {
  switch (state) {
    case "running": return ["stop", "restart", "pause"];
    case "paused": return ["unpause", "stop"];
    case "restarting": return ["stop"];
    default: return ["start", "remove"];
  }
}

/** Runs one container action with confirmation; returns an error text or "". */
export async function runAction(serverId: string, c: Container, a: ContainerAction): Promise<string> {
  const meta = ACTION_META[a];
  if (!validId(c.id)) return `invalid container id: ${c.id}`;
  if (a === "remove" && isUp(c.state)) return "Stop the container before removing it.";
  if (meta.confirm && !(await ask(meta.confirm.replace("{n}", c.name || c.id.slice(0, 12))))) return "";
  try {
    await dockerApi.action(serverId, c.id, a);
    return "";
  } catch (e) {
    return errorText(e);
  }
}

export function ActionButtons({ serverId, c, after, onError }: { serverId: string; c: Container; after: () => void; onError: (e: string) => void }) {
  const [busy, setBusy] = useState<ContainerAction | null>(null);
  return (
    <span className="dk-acts" onClick={(e) => e.stopPropagation()}>
      {actionsFor(c.state).map((a) => {
        const m = ACTION_META[a];
        return (
          <button
            key={a}
            className={`dk-icon ${m.danger ? "danger" : ""}`}
            title={m.label}
            disabled={busy !== null}
            onClick={async () => {
              setBusy(a);
              const err = await runAction(serverId, c, a);
              setBusy(null);
              if (err) onError(err);
              after();
            }}
          >
            {busy === a ? <span className="spinner" /> : <span className="nf">{m.glyph}</span>}
          </button>
        );
      })}
    </span>
  );
}

export function ContainersTab({ serverId, containers, reload }: { serverId: string; containers: Container[] | null; reload: () => Promise<void> }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = (containers ?? []).filter((c) => {
      if (filter === "running" && !isUp(c.state)) return false;
      if (filter === "stopped" && isUp(c.state)) return false;
      if (!needle) return true;
      return [c.name, c.image, c.id, c.project ?? "", c.service ?? "", c.ports].some((s) => s.toLowerCase().includes(needle));
    });
    const map = new Map<string, Container[]>();
    for (const c of list) {
      const k = c.project ?? "";
      if (!map.has(k)) map.set(k, []);
      map.get(k)!.push(c);
    }
    for (const arr of map.values()) arr.sort((a, b) => Number(isUp(b.state)) - Number(isUp(a.state)) || a.name.localeCompare(b.name));
    return [...map.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  }, [containers, filter, q]);

  const counts = useMemo(() => {
    const c = containers ?? [];
    return { all: c.length, running: c.filter((x) => isUp(x.state)).length, stopped: c.filter((x) => !isUp(x.state)).length };
  }, [containers]);

  const refresh = async () => {
    setRefreshing(true);
    await reload();
    setRefreshing(false);
  };

  const opened = containers?.find((c) => c.id === open) ?? null;

  return (
    <div className="dk-pane">
      <div className="dk-bar">
        <div className="dk-seg">
          {(["all", "running", "stopped"] as Filter[]).map((f) => (
            <button key={f} className={filter === f ? "active" : ""} onClick={() => setFilter(f)}>
              {f} <small>{counts[f]}</small>
            </button>
          ))}
        </div>
        <input className="dk-search" placeholder="Search name, image, port…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button onClick={refresh} disabled={refreshing} title="Refresh">
          {refreshing ? <span className="spinner" /> : <I n="refresh" />} <span className="dk-tl">Refresh</span>
        </button>
      </div>
      {err && <div className="banner error dk-banner" onClick={() => setErr("")}>{err}</div>}
      {containers === null && <div className="empty"><span className="spinner" /> Loading containers…</div>}
      {containers && !groups.length && <div className="empty">{containers.length ? "No containers match." : "No containers on this server."}</div>}
      {groups.map(([project, list]) => (
        <section key={project || "-"} className="card dk-group">
          <header>
            <h3>
              {project ? <><span className="nf c-cyan">{glyph(0xf1b3)}</span> {project}</> : <><span className="nf">{glyph(0xf1b2)}</span> standalone</>}
            </h3>
            <span className="sub">{list.filter((c) => c.state === "running").length}/{list.length} running</span>
          </header>
          <div className="dk-scroll">
            <table className="dk-table">
              <thead>
                <tr><th /><th>NAME</th><th>IMAGE</th><th>STATUS</th><th>PORTS</th><th className="r">ACTIONS</th></tr>
              </thead>
              <tbody>
                {list.map((c) => (
                  <tr key={c.id} className={open === c.id ? "sel" : ""} onClick={() => setOpen(c.id)}>
                    <td className="dot-cell"><i className={`dk-dot ${stateTone(c.state)}`} title={c.state} /></td>
                    <td className="name">
                      <b>{c.name}</b>
                      {c.service && <span className="dk-svc">{c.service}</span>}
                      <div className="dk-id">{c.id.slice(0, 12)}</div>
                    </td>
                    <td className="img" title={c.image}>{c.image}</td>
                    <td><span className={`dk-badge ${stateTone(c.state)}`}>{c.state}</span> <span className="sub">{c.status}</span></td>
                    <td className="ports" title={c.ports}>{c.ports ? fmtPorts(c.ports) : <span className="muted">—</span>}</td>
                    <td className="r"><ActionButtons serverId={serverId} c={c} after={reload} onError={setErr} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      {opened && <ContainerDrawer serverId={serverId} c={opened} onClose={() => setOpen(null)} reload={reload} />}
    </div>
  );
}

/** "0.0.0.0:8080->80/tcp, :::8080->80/tcp" → unique "8080→80/tcp" chips. */
function fmtPorts(p: string) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of p.split(",")) {
    const s = raw.trim();
    const m = s.match(/:(\d+(?:-\d+)?)->(.+)$/);
    const t = m ? `${m[1]}→${m[2]}` : s;
    if (t && !seen.has(t)) (seen.add(t), out.push(t));
  }
  return out.map((t) => <span key={t} className={`dk-port ${t.includes("→") ? "pub" : ""}`}>{t}</span>);
}
