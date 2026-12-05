import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { I } from "../../icons";
import { useStore } from "../../store";
import {
  errText, Interface, KillResult, Process, ProcessList, ServiceList, ServiceStatus, ServiceUnit, SysInventory, sysApi,
} from "./api";
import "./sysinfo.css";
import { ask } from "../../ask";
import { InfoTip } from "../../components/InfoTip";
import { DiskUsage, Firewall, ServiceActions, SudoForgetButton, Updates } from "./AdminSections";

const g = (cp: number) => String.fromCodePoint(cp);

/** Nerd Font distro logo + accent colour, chosen by os-release ID (then ID_LIKE). */
const DISTROS: Record<string, [number, string]> = {
  ubuntu: [0xf31b, "var(--orange)"],
  debian: [0xf306, "var(--pink)"],
  fedora: [0xf30a, "var(--blue)"],
  centos: [0xf304, "var(--purple)"],
  rhel: [0xf316, "var(--red)"],
  redhat: [0xf316, "var(--red)"],
  arch: [0xf303, "var(--cyan)"],
  alpine: [0xf300, "var(--blue)"],
  rocky: [0xf32b, "var(--green)"],
  opensuse: [0xf314, "var(--green)"],
  "opensuse-leap": [0xf314, "var(--green)"],
  "opensuse-tumbleweed": [0xf314, "var(--green)"],
  suse: [0xf314, "var(--green)"],
};
function distro(id: string | null, like: string | null): [string, string] {
  for (const k of [id, ...(like ?? "").split(/\s+/)]) {
    if (k && DISTROS[k]) return [g(DISTROS[k][0]), DISTROS[k][1]];
  }
  return [g(0xf17c), "var(--yellow)"];
}

const fmtKb = (kb: number | null | undefined) => {
  if (kb == null) return "—";
  if (kb < 1024) return `${kb} KiB`;
  if (kb < 1048576) return `${(kb / 1024).toFixed(kb < 10240 ? 1 : 0)} MiB`;
  return `${(kb / 1048576).toFixed(1)} GiB`;
};
const fmtUptime = (s: number | null) => {
  if (s == null) return "—";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m`;
};
const fmtElapsed = (s: number | null) => {
  if (s == null) return "—";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60);
  const p = (n: number) => String(n).padStart(2, "0");
  return d ? `${d}d${p(h)}h` : h ? `${h}:${p(m)}:${p(x)}` : `${m}:${p(x)}`;
};

/** Visible in the window right now (tabs may stay mounted while hidden). */
const isShown = (el: HTMLElement | null) => !!el && el.offsetParent !== null && !document.hidden;

export function SystemView({ serverId }: { serverId: string }) {
  const [inv, setInv] = useState<SysInventory | null>(null);
  const [ifs, setIfs] = useState<Interface[] | null>(null);
  const [ifErr, setIfErr] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [rev, setRev] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setErr("");
    setIfErr("");
    const a = sysApi.inventory(serverId).then(setInv, (e) => setErr(errText(e)));
    const b = sysApi.interfaces(serverId).then(setIfs, (e) => setIfErr(errText(e)));
    await Promise.all([a, b]);
    setLoading(false);
  }, [serverId]);

  useEffect(() => {
    setInv(null);
    setIfs(null);
    load();
  }, [load]);

  const refreshAll = () => {
    load();
    setRev((r) => r + 1);
  };

  return (
    <div className="si">
      <div className="si-bar">
        <span className="si-title"><I n="server" /> System</span>
        {loading && <span className="spinner" />}
        <SudoForgetButton serverId={serverId} />
        <button onClick={refreshAll} disabled={loading} title="Read the inventory again (SFTP reads, no load)"><I n="refresh" /> Refresh</button>
      </div>
      {err && <div className="banner error">{err}</div>}
      {!inv && !err && <div className="empty"><span className="spinner" /> Reading /proc, /etc and /sys over SFTP…</div>}
      {inv && (
        <>
          <Hero inv={inv} />
          <div className="si-grid">
            <Hardware inv={inv} />
            <Network inv={inv} ifs={ifs} ifErr={ifErr} />
          </div>
        </>
      )}
      <Processes serverId={serverId} rev={rev} />
      <Services serverId={serverId} rev={rev} />
      <DiskUsage serverId={serverId} />
      <div className="si-grid">
        <Updates serverId={serverId} />
        <Firewall serverId={serverId} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ hero

function Hero({ inv }: { inv: SysInventory }) {
  const [glyph, color] = distro(inv.os.id, inv.os.idLike);
  const name = inv.os.prettyName ?? inv.os.name ?? "Linux";
  const v = inv.virtualization;
  const virt =
    v?.kind === "container" ? { cls: "c", label: `container · ${v.name ?? "?"}`, icon: g(0xf4b7) }
    : v?.kind === "vm" ? { cls: "v", label: `VM${v.name ? ` · ${v.name}` : ""}`, icon: g(0xf108) }
    : v?.kind === "none" ? { cls: "m", label: "bare metal", icon: g(0xf2db) }
    : null;
  return (
    <div className="card si-hero" style={{ "--d": color } as React.CSSProperties}>
      <div className="si-logo" aria-hidden="true">{glyph}</div>
      <div className="si-hero-main">
        <div className="si-os">{name}</div>
        <div className="si-host">
          <span className="si-at">{inv.hostname ?? "?"}</span>
          {virt && <span className={`si-badge ${virt.cls}`}><span className="nf">{virt.icon}</span>{virt.label}</span>}
          {inv.cpu?.virtExt && <span className="si-badge x" title="CPU supports hardware virtualization">{inv.cpu.virtExt}</span>}
        </div>
        <div className="si-facts">
          <Fact k="kernel" v={inv.kernel} title={inv.kernelVersion ?? undefined} />
          <Fact k="arch" v={inv.arch} />
          <Fact k="uptime" v={fmtUptime(inv.uptimeSecs)} />
          <Fact k="timezone" v={inv.timezone} />
          {inv.os.versionId && <Fact k="version" v={inv.os.versionId} />}
        </div>
      </div>
    </div>
  );
}

function Fact({ k, v, title }: { k: string; v: string | null | undefined; title?: string }) {
  return (
    <div className="si-fact" title={title}>
      <span>{k}</span>
      <b>{v ?? "—"}</b>
    </div>
  );
}

// ------------------------------------------------------------------ hardware

function Hardware({ inv }: { inv: SysInventory }) {
  const c = inv.cpu;
  return (
    <section className="card">
      <header><h3><I n="cpu" /> Hardware</h3></header>
      <div className="si-cpu">{c?.model ?? "Unknown CPU"}</div>
      {c && (
        <div className="si-tiles">
          <Tile n={c.sockets} l="sockets" />
          <Tile n={c.cores} l="cores" />
          <Tile n={c.threads} l="threads" />
          <Tile n={c.mhz ? `${(c.mhz / 1000).toFixed(2)}` : "—"} l="GHz" />
        </div>
      )}
      <table className="si-kv">
        <tbody>
          <tr><th><I n="memory" /> RAM</th><td className="c-blue">{fmtKb(inv.memTotalKb)}</td></tr>
          <tr><th><I n="swap" /> Swap</th><td className="c-purple">{inv.swapTotalKb ? fmtKb(inv.swapTotalKb) : "none"}</td></tr>
          {inv.vendor && <tr><th>Vendor</th><td>{inv.vendor}</td></tr>}
          {inv.product && <tr><th>Product</th><td>{inv.product}</td></tr>}
          {inv.biosVersion && <tr><th>BIOS</th><td>{inv.biosVersion}</td></tr>}
          {c?.hypervisorFlag && <tr><th>CPU flag</th><td className="c-yellow">hypervisor (running in a VM)</td></tr>}
        </tbody>
      </table>
    </section>
  );
}

function Tile({ n, l }: { n: number | string; l: string }) {
  return (
    <div className="si-tile">
      <b>{n}</b>
      <span>{l}</span>
    </div>
  );
}

// ------------------------------------------------------------------ network

function Network({ inv, ifs, ifErr }: { inv: SysInventory; ifs: Interface[] | null; ifErr: string }) {
  const [all, setAll] = useState(false);
  const shown = all ? inv.listening : inv.listening.filter((l) => !isLoopback(l.address));
  const hiddenN = inv.listening.length - shown.length;
  return (
    <section className="card">
      <header><h3><I n="network" /> Network</h3></header>
      {ifErr && <div className="sub c-red">{ifErr}</div>}
      {!ifs && !ifErr && <div className="sub"><span className="spinner" /> ip addr…</div>}
      <div className="si-ifs">
        {ifs?.map((i) => (
          <div key={i.name} className="si-if">
            <div className="si-if-head">
              <span className={`si-led ${i.state === "UP" ? "on" : i.state === "DOWN" ? "off" : ""}`} />
              <b>{i.name}</b>
              {i.state && <span className="sub">{i.state.toLowerCase()}</span>}
              {i.mac && <span className="sub si-mac">{i.mac}</span>}
            </div>
            <div className="si-addrs">
              {i.addrs.length === 0 && <span className="sub">no address</span>}
              {i.addrs.map((a) => (
                <code key={a.address} className={a.family === "inet6" ? "v6" : "v4"}>
                  {a.address}
                  {a.prefix != null && <span className="muted">/{a.prefix}</span>}
                </code>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="si-sub-head">
        <span>Listening ports <b>{inv.listening.length}</b></span>
        {hiddenN > 0 || all ? (
          <button className="link" onClick={() => setAll(!all)}>{all ? "hide loopback" : `+${hiddenN} loopback`}</button>
        ) : null}
      </div>
      <div className="si-scroll">
        <table className="stat-table si-ports">
          <thead><tr><th>PROTO</th><th>ADDRESS</th><th className="num">PORT</th><th>USER</th></tr></thead>
          <tbody>
            {shown.map((l) => (
              <tr key={`${l.proto}|${l.address}|${l.port}`}>
                <td className={l.proto.startsWith("tcp") ? "c-cyan" : "c-purple"}>{l.proto}</td>
                <td className={isAny(l.address) ? "c-yellow" : ""} title={isAny(l.address) ? "all interfaces" : undefined}>{l.address}</td>
                <td className="num si-port">{l.port}</td>
                <td className="muted">{l.user ?? l.uid}</td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={4} className="muted">none</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}
const isLoopback = (a: string) => a.startsWith("127.") || a === "::1";
const isAny = (a: string) => a === "0.0.0.0" || a === "::";

// ------------------------------------------------------------------ processes

type SortKey = "pid" | "user" | "cpu" | "mem" | "rss" | "time" | "stat" | "command";
const STATES: Record<string, [string, string]> = {
  R: ["run", "c-green"], S: ["sleep", "muted"], D: ["io-wait", "c-orange"], Z: ["zombie", "c-red"],
  T: ["stopped", "c-yellow"], t: ["traced", "c-yellow"], I: ["idle", "muted"], X: ["dead", "c-red"],
};

function niceKill(r: KillResult, pid: number) {
  if (/not permitted/i.test(r.message)) return `PID ${pid}: Operation not permitted. The process belongs to another user; killing it needs root (run sudo kill in a terminal).`;
  if (/no such process/i.test(r.message)) return `PID ${pid} has already exited.`;
  return r.message.replace(/^sh: \d+: /, "");
}

function Processes({ serverId, rev }: { serverId: string; rev: number }) {
  const [list, setList] = useState<ProcessList | null>(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(false);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ k: SortKey; desc: boolean }>({ k: "cpu", desc: true });
  const hidden = useStore((s) => s.windowHidden);
  const ref = useRef<HTMLElement>(null);
  const inflight = useRef(false);

  const load = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    setBusy(true);
    try {
      setList(await sysApi.processes(serverId));
      setErr("");
    } catch (e) {
      setErr(errText(e));
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  }, [serverId]);

  useEffect(() => {
    load();
  }, [load, rev]);

  // Opt-in, ≥5 s, only while this view is actually on screen.
  useEffect(() => {
    if (!auto || hidden) return;
    const t = setInterval(() => isShown(ref.current) && load(), 5000);
    return () => clearInterval(t);
  }, [auto, hidden, load]);

  const kill = async (p: Process, force: boolean) => {
    const sig = force ? "SIGKILL (force quit, no cleanup)" : "SIGTERM (ask it to quit)";
    if (!(await ask(`Send ${sig} to PID ${p.pid} (${p.comm}, user ${p.user})?`, { ok: "Send" }))) return;
    setMsg(null);
    try {
      const r = await sysApi.kill(serverId, p.pid, force);
      setMsg({ ok: r.ok, text: r.ok ? `${force ? "SIGKILL" : "SIGTERM"} sent to ${p.pid} (${p.comm})` : niceKill(r, p.pid) });
      if (r.ok) setTimeout(load, 600);
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    }
  };

  const rows = useMemo(() => {
    const ps = list?.processes ?? [];
    const needle = q.trim().toLowerCase();
    const f = needle
      ? ps.filter((p) => p.args.toLowerCase().includes(needle) || p.user.toLowerCase().includes(needle) || String(p.pid) === needle)
      : ps;
    const val = (p: Process): number | string => {
      switch (sort.k) {
        case "pid": return p.pid;
        case "user": return p.user;
        case "cpu": return p.cpu ?? -1;
        case "mem": return p.mem ?? -1;
        case "rss": return p.rssKb ?? p.vszKb ?? -1;
        case "time": return p.elapsedSecs ?? -1;
        case "stat": return p.stat;
        case "command": return p.comm.toLowerCase();
      }
    };
    return [...f].sort((a, b) => {
      const x = val(a), y = val(b);
      const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return sort.desc ? -c : c;
    });
  }, [list, q, sort]);

  const full = list?.full ?? true;
  const th = (k: SortKey, label: string, num = false) => (
    <th className={`${num ? "num " : ""}si-sort${sort.k === k ? " on" : ""}`}
      onClick={() => setSort((s) => ({ k, desc: s.k === k ? !s.desc : k !== "user" && k !== "command" && k !== "stat" }))}>
      {label}{sort.k === k && <span className="si-arrow">{sort.desc ? "▾" : "▴"}</span>}
    </th>
  );

  return (
    <section className="card si-procs" ref={ref}>
      <header>
        <h3><I n="tasks" /> Processes {list && <span className="si-count">top {list.processes.length}</span>}</h3>
        <div className="si-tools">
          <input className="si-search" placeholder="filter…" value={q} onChange={(e) => setQ(e.target.value)} />
          <label className={`si-auto${auto ? " on" : ""}`} title="Re-run ps every 5 s while this view is visible (one short process per refresh)">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> auto 5s
          </label>
          <button onClick={load} disabled={busy} title="Run ps once"><I n="refresh" className={busy ? "si-spin" : ""} /></button>
        </div>
      </header>
      {err && <div className="banner error">{err}</div>}
      {msg && <div className={`si-msg ${msg.ok ? "ok" : "bad"}`} onClick={() => setMsg(null)}>{msg.text}</div>}
      {!full && <div className="sub">busybox ps: no CPU/memory percentages; VSZ shown instead of RSS.</div>}
      <div className="si-scroll si-proc-scroll">
        <table className="stat-table si-ptable">
          <thead>
            <tr>
              {th("pid", "PID", true)}
              {th("user", "USER")}
              {th("cpu", "CPU%")}
              {th("mem", "MEM%")}
              {th("rss", full ? "RSS" : "VSZ", true)}
              {th("time", "TIME", true)}
              {th("stat", "STATE")}
              {th("command", "COMMAND")}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const st = STATES[p.stat[0]] ?? [p.stat, ""];
              return (
                <tr key={p.pid}>
                  <td className="num c-cyan">{p.pid}</td>
                  <td className={p.user === "root" ? "c-red si-user" : "si-user"}>{p.user}</td>
                  <td><Bar v={p.cpu} tone="var(--green)" /></td>
                  <td><Bar v={p.mem} tone="var(--blue)" /></td>
                  <td className="num">{fmtKb(p.rssKb ?? p.vszKb)}</td>
                  <td className="num muted">{fmtElapsed(p.elapsedSecs)}</td>
                  <td className={st[1]} title={p.stat}>{st[0]}</td>
                  <td className="si-cmd" title={p.args}>
                    <b>{p.comm}</b> <span className="muted">{p.args === p.comm ? "" : p.args}</span>
                  </td>
                  <td className="si-acts">
                    <button className="si-act" title="Quit (SIGTERM)" onClick={() => kill(p, false)}><I n="close" /></button>
                    <button className="si-act danger" title="Force quit (SIGKILL)" onClick={() => kill(p, true)}><I n="power" /></button>
                  </td>
                </tr>
              );
            })}
            {list && !rows.length && <tr><td colSpan={9} className="muted">no match</td></tr>}
          </tbody>
        </table>
        {!list && !err && <div className="empty"><span className="spinner" /> ps…</div>}
      </div>
    </section>
  );
}

function Bar({ v, tone }: { v: number | null; tone: string }) {
  if (v == null) return <span className="muted">—</span>;
  const w = Math.min(100, Math.max(0, v));
  const cls = v >= 90 ? "crit" : v >= 60 ? "warn" : "";
  return (
    <span className={`si-bar ${cls}`} style={{ "--t": tone } as React.CSSProperties}>
      <i style={{ width: `${Math.max(w, v > 0 ? 2 : 0)}%` }} />
      <em>{v.toFixed(1)}</em>
    </span>
  );
}

// ------------------------------------------------------------------ services

function Services({ serverId, rev }: { serverId: string; rev: number }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ServiceList | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [only, setOnly] = useState<"all" | "running" | "failed" | "inactive">("all");
  const [status, setStatus] = useState<{ unit: string; res: ServiceStatus | null; err: string } | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      setData(await sysApi.services(serverId));
      setErr("");
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  }, [serverId]);

  // Loaded only when the section is expanded (and on Refresh while expanded).
  useEffect(() => {
    if (open) load();
  }, [open, load, rev]);

  const units = data?.units ?? [];
  const counts = useMemo(() => ({
    running: units.filter((u) => u.sub === "running").length,
    failed: units.filter((u) => u.active === "failed").length,
    inactive: units.filter((u) => u.active === "inactive").length,
  }), [units]);
  const rows = useMemo(() => {
    const n = q.trim().toLowerCase();
    return units
      .filter((u) => only === "all" || (only === "running" ? u.sub === "running" : u.active === only))
      .filter((u) => !n || u.unit.toLowerCase().includes(n) || u.description.toLowerCase().includes(n))
      .sort((a, b) => Number(b.active === "failed") - Number(a.active === "failed") || a.unit.localeCompare(b.unit));
  }, [units, q, only]);

  const show = async (u: ServiceUnit) => {
    setStatus({ unit: u.unit, res: null, err: "" });
    try {
      const res = await sysApi.serviceStatus(serverId, u.unit);
      setStatus({ unit: u.unit, res, err: "" });
    } catch (e) {
      setStatus({ unit: u.unit, res: null, err: errText(e) });
    }
  };

  return (
    <section className={`card si-svc${open ? " open" : ""}`}>
      <header className="si-collapse" onClick={() => setOpen(!open)}>
        <h3><span className="si-chev">{open ? "▾" : "▸"}</span> <I n="gauge" /> Services <span className="muted">systemd</span></h3>
        {open && data?.available && (
          <div className="si-counts" onClick={(e) => e.stopPropagation()}>
            <button className={`si-chip g${only === "running" ? " on" : ""}`} onClick={() => setOnly(only === "running" ? "all" : "running")}>{counts.running} running</button>
            <button className={`si-chip r${only === "failed" ? " on" : ""}`} onClick={() => setOnly(only === "failed" ? "all" : "failed")}>{counts.failed} failed</button>
            <button className={`si-chip m${only === "inactive" ? " on" : ""}`} onClick={() => setOnly(only === "inactive" ? "all" : "inactive")}>{counts.inactive} inactive</button>
          </div>
        )}
        {!open && <span className="sub">click to load (runs systemctl once)</span>}
      </header>
      {open && (
        <>
          {err && <div className="banner error">{err}</div>}
          {busy && !data && <div className="empty"><span className="spinner" /> systemctl list-units…</div>}
          {data && !data.available && <div className="empty"><I n="question" /> {data.message ?? "systemd is not available"}</div>}
          {data?.available && (
            <>
              <div className="si-tools si-svc-tools">
                <input className="si-search" placeholder="filter units…" value={q} onChange={(e) => setQ(e.target.value)} />
                <button onClick={load} disabled={busy}><I n="refresh" className={busy ? "si-spin" : ""} /></button>
                <span className="sub">Click a unit to manage it <InfoTip label="About managing units">Shows its status and Start / Stop / Restart / Enable / Disable buttons (through sudo).</InfoTip></span>
              </div>
              <div className="si-scroll si-svc-scroll">
                <table className="stat-table si-stable">
                  <thead><tr><th /><th>UNIT</th><th>ACTIVE</th><th>SUB</th><th>DESCRIPTION</th></tr></thead>
                  <tbody>
                    {rows.map((u) => (
                      <tr key={u.unit} className={u.active === "failed" ? "si-failed" : ""} onClick={() => show(u)} title="Show systemctl status">
                        <td><span className={`si-led ${u.sub === "running" ? "on" : u.active === "failed" ? "bad" : u.active === "active" ? "mid" : ""}`} /></td>
                        <td className="si-unit">{u.unit.replace(/\.service$/, "")}</td>
                        <td className={u.active === "active" ? "c-green" : u.active === "failed" ? "c-red" : "muted"}>{u.active}</td>
                        <td className="muted">{u.sub}</td>
                        <td className="si-desc">{u.load !== "loaded" ? <span className="c-orange">{u.load} · </span> : null}{u.description}</td>
                      </tr>
                    ))}
                    {!rows.length && <tr><td colSpan={5} className="muted">no match</td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
      {status && (
        <div className="modal-backdrop" onClick={() => setStatus(null)}>
          <div className="modal si-modal" onClick={(e) => e.stopPropagation()}>
            <header>
              <h2><I n="gauge" /> {status.unit}</h2>
              <button onClick={() => setStatus(null)}><I n="close" /></button>
            </header>
            <ServiceActions serverId={serverId} unit={status.unit} onDone={() => { show({ unit: status.unit } as ServiceUnit); load(); }} />
            {status.err && <div className="banner error">{status.err}</div>}
            {!status.res && !status.err && <div className="empty"><span className="spinner" /> systemctl status…</div>}
            {status.res && <pre className="si-pre">{status.res.output || "(no output)"}</pre>}
          </div>
        </div>
      )}
    </section>
  );
}
