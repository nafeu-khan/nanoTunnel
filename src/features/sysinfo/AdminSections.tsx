import { useEffect, useRef, useState } from "react";
import { I } from "../../icons";
import { InfoTip } from "../../components/InfoTip";
import { ask } from "../../ask";
import { showMessage } from "../../promptText";
import { forgetSudo, isSudoCancelled, sudoErrText, withSudo } from "../../sudo";
import { adminApi, DuResult, FirewallInfo, isSshUnit, ServiceAction, UpdatesInfo, UpdateTask } from "./admin";
import "./admin.css";

/**
 * Admin parts of the System view: service control, disk usage, updates and
 * firewall. Nothing here runs by itself: every server command is a click.
 */

const fmtKb = (kb: number) => {
  if (kb < 1024) return `${kb} KiB`;
  if (kb < 1048576) return `${(kb / 1024).toFixed(kb < 10240 ? 1 : 0)} MiB`;
  return `${(kb / 1048576).toFixed(1)} GiB`;
};
const fmtAge = (s: number) => (s < 3600 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`);

/** Report an error unless the user just cancelled the sudo prompt. */
const errOf = (e: unknown) => (isSudoCancelled(e) ? "" : sudoErrText(e));

// ------------------------------------------------------------------ sudo

/** "Forget sudo password": local only (drops the in-memory password), no server traffic. */
export function SudoForgetButton({ serverId }: { serverId: string }) {
  return (
    <button
      title="Forget the sudo password held in memory for this connection"
      onClick={async () => {
        await forgetSudo(serverId).catch(() => {});
        await showMessage("The sudo password for this server was forgotten. The next admin action will ask again.");
      }}
    >
      <I n="lock" /> Forget sudo password
    </button>
  );
}

// ------------------------------------------------------------------ services

const ACTIONS: [ServiceAction, string][] = [
  ["start", "Start"], ["stop", "Stop"], ["restart", "Restart"], ["reload", "Reload"], ["enable", "Enable"], ["disable", "Disable"],
];

/** Start/Stop/Restart/Reload/Enable/Disable buttons for one unit (in the status dialog). */
export function ServiceActions({ serverId, unit, onDone }: { serverId: string; unit: string; onDone: () => void }) {
  const [busy, setBusy] = useState<ServiceAction | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const run = async (a: ServiceAction) => {
    const ssh = isSshUnit(unit);
    if (a === "stop" || a === "restart" || a === "disable") {
      const warn = ssh
        ? a === "disable"
          ? " This is the SSH server: after a reboot you may not be able to log in again."
          : " This is the SSH server: you may lose this connection (and with a stop, not get back in)."
        : "";
      if (!(await ask(`${a[0].toUpperCase() + a.slice(1)} ${unit}?${warn}`, { title: "Service", ok: a[0].toUpperCase() + a.slice(1) }))) return;
    }
    setBusy(a);
    setMsg(null);
    try {
      const r = await withSudo(serverId, () => adminApi.serviceAction(serverId, unit, a), `systemctl ${a} ${unit} needs root.`);
      const state = [r.active, r.enabled].filter(Boolean).join(", ");
      setMsg({ ok: r.ok, text: r.ok ? `${a}: done${state ? ` (now ${state})` : ""}${r.message ? `\n${r.message}` : ""}` : r.message || `systemctl ${a} failed` });
      onDone();
    } catch (e) {
      const t = errOf(e);
      if (t) setMsg({ ok: false, text: t });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="ad-svc-acts">
      <div className="si-tools">
        {ACTIONS.map(([a, label]) => (
          <button key={a} disabled={!!busy} className={a === "stop" || a === "disable" ? "danger" : ""} onClick={() => run(a)}
            title={`systemctl ${a} ${unit} (through sudo)`}>
            {busy === a ? <span className="spinner" /> : null} {label}
          </button>
        ))}
      </div>
      {msg && <div className={`si-msg ${msg.ok ? "ok" : "bad"}`} onClick={() => setMsg(null)}>{msg.text}</div>}
    </div>
  );
}

// ------------------------------------------------------------------ disk usage

/** On-demand `du -x -d1` explorer with drill-down; results are cached per path while open. */
export function DiskUsage({ serverId }: { serverId: string }) {
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("/");
  const [input, setInput] = useState("/");
  const [sudo, setSudo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const cache = useRef(new Map<string, DuResult>());
  const [, bump] = useState(0);

  // Forget everything when closed or the server changes (sizes go stale).
  useEffect(() => {
    if (!open) cache.current.clear();
  }, [open]);
  useEffect(() => {
    cache.current.clear();
    setPath("/");
    setInput("/");
  }, [serverId]);

  const key = (p: string, s: boolean) => `${s ? "S" : "U"}${p}`;
  const res = cache.current.get(key(path, sudo));

  const scan = async (p: string, force = false) => {
    p = p.trim() || "/";
    if (!p.startsWith("/")) return setErr("Enter an absolute path (starting with /)");
    if (p.length > 1) p = p.replace(/\/+$/, "");
    setPath(p);
    setInput(p);
    setErr("");
    if (!force && cache.current.has(key(p, sudo))) return;
    setBusy(true);
    try {
      const call = () => adminApi.diskUsage(serverId, p, sudo);
      const r = sudo ? await withSudo(serverId, call, `Reading every folder under ${p} needs root.`) : await call();
      cache.current.set(key(p, sudo), r);
      bump((n) => n + 1);
    } catch (e) {
      setErr(errOf(e));
    } finally {
      setBusy(false);
    }
  };

  const crumbs = path === "/" ? [] : path.split("/").filter(Boolean);
  const max = res?.entries[0]?.kb ?? 0;
  const filesKb = res ? Math.max(0, res.totalKb - res.entries.reduce((a, e) => a + e.kb, 0)) : 0;

  return (
    <section className={`card si-svc${open ? " open" : ""}`}>
      <header className="si-collapse" onClick={() => setOpen(!open)}>
        <h3><span className="si-chev">{open ? "▾" : "▸"}</span> <I n="disk" /> Disk usage <span className="muted">what's using space?</span></h3>
        {!open && <span className="sub">click to open (du runs only when you press Scan)</span>}
      </header>
      {open && (
        <>
          <form className="si-tools" onSubmit={(e) => { e.preventDefault(); scan(input, true); }}>
            <input className="si-search ad-path" value={input} onChange={(e) => setInput(e.target.value)} spellCheck={false} />
            <button type="submit" className="primary" disabled={busy}>{busy ? <span className="spinner" /> : <I n="refresh" />} Scan</button>
            <label className={`si-auto${sudo ? " on" : ""}`} title="Run du as root, for folders your user cannot read">
              <input type="checkbox" checked={sudo} onChange={(e) => setSudo(e.target.checked)} /> use sudo
            </label>
            <InfoTip label="How the scan runs">
              Runs <code>du -x -d1</code> at low CPU/IO priority with a {90} s limit, on the same filesystem only.
            </InfoTip>
          </form>
          <div className="ad-crumbs">
            <button className="link" onClick={() => scan("/")}>/</button>
            {crumbs.map((c, i) => {
              const p = "/" + crumbs.slice(0, i + 1).join("/");
              return <span key={p}><button className="link" onClick={() => scan(p)}>{c}</button>{i < crumbs.length - 1 ? " / " : ""}</span>;
            })}
          </div>
          {err && <div className="banner error">{err}</div>}
          {busy && !res && <div className="empty"><span className="spinner" /> du {path}…</div>}
          {!res && !busy && !err && <div className="empty">Press Scan to measure {path}.</div>}
          {res && (
            <>
              <div className="sub">
                <b>{fmtKb(res.totalKb)}</b> in {res.path}
                {res.unreadable > 0 && <span className="c-orange"> · {res.unreadable} folder{res.unreadable > 1 ? "s" : ""} not readable{res.sudo ? "" : " (try use sudo)"}</span>}
                {res.timedOut && <span className="c-orange"> · time limit hit, numbers are incomplete</span>}
                {busy && <> · <span className="spinner" /></>}
              </div>
              <div className="ad-du">
                {path !== "/" && (
                  <button className="ad-du-row up" onClick={() => scan(path.replace(/\/[^/]+$/, "") || "/")}>
                    <span className="ad-du-name"><I n="levelUp" /> ..</span>
                  </button>
                )}
                {res.entries.map((e) => (
                  <button key={e.path} className="ad-du-row" onClick={() => scan(e.path)} title={`${e.path}: ${fmtKb(e.kb)}`}>
                    <span className="ad-du-name"><I n="folder" /> {e.name}</span>
                    <span className="ad-du-bar"><i style={{ width: `${max ? Math.max(1, (e.kb / max) * 100) : 0}%` }} /></span>
                    <span className="ad-du-size">{fmtKb(e.kb)}</span>
                    <span className="ad-du-pct muted">{res.totalKb ? `${((e.kb / res.totalKb) * 100).toFixed(1)}%` : ""}</span>
                  </button>
                ))}
                {filesKb > 0 && (
                  <div className="ad-du-row files">
                    <span className="ad-du-name muted"><I n="file" /> files in this folder</span>
                    <span className="ad-du-bar"><i style={{ width: `${max ? Math.min(100, (filesKb / max) * 100) : 0}%` }} /></span>
                    <span className="ad-du-size">{fmtKb(filesKb)}</span>
                    <span className="ad-du-pct muted">{res.totalKb ? `${((filesKb / res.totalKb) * 100).toFixed(1)}%` : ""}</span>
                  </div>
                )}
                {!res.entries.length && <div className="muted">no sub-folders</div>}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ updates

export function Updates({ serverId }: { serverId: string }) {
  const [info, setInfo] = useState<UpdatesInfo | null>(null);
  const [busy, setBusy] = useState<"" | "check" | UpdateTask>("");
  const [err, setErr] = useState("");
  const [log, setLog] = useState("");
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [showAll, setShowAll] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    setInfo(null);
    setLog("");
    setResult(null);
    setErr("");
  }, [serverId]);
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);

  const check = async () => {
    setBusy("check");
    setErr("");
    try {
      setInfo(await adminApi.updatesCheck(serverId));
    } catch (e) {
      setErr(errOf(e));
    } finally {
      setBusy("");
    }
  };

  const run = async (task: UpdateTask) => {
    const mgr = info?.manager;
    if (!mgr) return;
    if (task === "apply") {
      const n = info?.updates.length ?? 0;
      const ok = await ask(
        `Install ${n ? `${n} pending update${n > 1 ? "s" : ""}` : "all pending updates"} on this server with ${mgr}? Services may restart while packages are upgraded.`,
        { title: "Apply updates", ok: "Install" },
      );
      if (!ok) return;
    }
    setBusy(task);
    setErr("");
    setResult(null);
    setLog("");
    try {
      const why = task === "apply" ? "Installing updates needs root." : "Refreshing the package lists needs root.";
      const o = await withSudo(serverId, () => adminApi.updatesRun(serverId, mgr, task, (s) => setLog((l) => (l + s).slice(-400_000))), why);
      const ok = o.code === 0;
      setResult({
        ok,
        text: o.timedOut ? "Still running after 1 hour; stopped waiting (it may still be running on the server)."
          : ok ? (task === "apply" ? "Updates installed." : "Package lists refreshed.")
          : `Exited with code ${o.code ?? "?"}${o.stderr.trim() ? `: ${o.stderr.trim()}` : ""}`,
      });
      if (ok) await check();
    } catch (e) {
      setErr(errOf(e));
    } finally {
      setBusy("");
    }
  };

  const list = info?.updates ?? [];
  const shown = showAll ? list : list.slice(0, 30);

  return (
    <section className="card ad-upd">
      <header>
        <h3><I n="import" /> Updates</h3>
        <div className="si-tools">
          <button onClick={check} disabled={!!busy} title="List pending updates (read-only, no package-list download)">
            {busy === "check" ? <span className="spinner" /> : <I n="refresh" />} Check
          </button>
          {info?.manager && info.manager !== "pacman" && (
            <button onClick={() => run("refresh")} disabled={!!busy} title="Download fresh package lists (apt-get update etc.); needs sudo">
              {busy === "refresh" ? <span className="spinner" /> : null} Refresh package lists
            </button>
          )}
          {info?.manager && (list.length > 0 || info.manager === "pacman") && (
            <button className="primary" onClick={() => run("apply")} disabled={!!busy} title="Install all pending updates; needs sudo">
              {busy === "apply" ? <span className="spinner" /> : null} Apply updates
            </button>
          )}
        </div>
      </header>
      {err && <div className="banner error">{err}</div>}
      {!info && !err && busy !== "check" && <div className="sub">Press Check to list pending updates. <InfoTip label="About update checks">Works with apt, dnf, yum, apk and pacman. Check is read-only and downloads no package lists.</InfoTip></div>}
      {info && (
        <>
          {info.message && <div className="sub">{info.message}</div>}
          {info.manager && (
            <div className="ad-upd-sum">
              <span className={`ad-big ${list.length ? "c-yellow" : "c-green"}`}>{list.length}</span>
              <span>pending ({info.manager})</span>
              {info.security != null && <span className={info.security ? "c-red" : "muted"}><b>{info.security}</b> security</span>}
              {info.rebootRequired && (
                <span className="si-badge c ad-reboot" title={info.rebootPackages.join(", ")}>reboot required</span>
              )}
              {info.listsAgeSecs != null && <span className="sub">package lists {fmtAge(info.listsAgeSecs)} old</span>}
            </div>
          )}
          {list.length > 0 && (
            <div className="si-scroll ad-upd-list">
              <table className="stat-table si-stable">
                <thead><tr><th>PACKAGE</th><th>INSTALLED</th><th>NEW</th><th>FROM</th></tr></thead>
                <tbody>
                  {shown.map((u) => (
                    <tr key={u.name}>
                      <td className={u.security ? "c-red" : "si-unit"}>{u.name}{u.security && <span className="muted"> · security</span>}</td>
                      <td className="muted">{u.current ?? "—"}</td>
                      <td>{u.available}</td>
                      <td className="muted">{u.origin ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {list.length > shown.length && <button className="link" onClick={() => setShowAll(true)}>show all {list.length}</button>}
            </div>
          )}
        </>
      )}
      {result && <div className={`si-msg ${result.ok ? "ok" : "bad"}`} onClick={() => setResult(null)}>{result.text}</div>}
      {(log || busy === "apply" || busy === "refresh") && <pre ref={logRef} className="si-pre ad-log">{log || "starting…"}</pre>}
    </section>
  );
}

// ------------------------------------------------------------------ firewall

export function Firewall({ serverId }: { serverId: string }) {
  const [info, setInfo] = useState<FirewallInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [details, setDetails] = useState(false);

  useEffect(() => {
    setInfo(null);
    setErr("");
  }, [serverId]);

  const check = async () => {
    setBusy(true);
    setErr("");
    try {
      setInfo(await withSudo(serverId, () => adminApi.firewall(serverId), "Reading the firewall rules needs root."));
    } catch (e) {
      setErr(errOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card ad-fw">
      <header>
        <h3><I n="lock" /> Firewall</h3>
        <div className="si-tools">
          <button onClick={check} disabled={busy} title="ufw / firewalld / nftables / iptables status (read-only, through sudo)">
            {busy ? <span className="spinner" /> : <I n="refresh" />} Check
          </button>
        </div>
      </header>
      {err && <div className="banner error">{err}</div>}
      {!info && !err && <div className="sub">Press Check to read the firewall status. <InfoTip label="About the firewall check">Read-only: shows the ufw, firewalld, nftables or iptables status (through sudo).</InfoTip></div>}
      {info && !info.tool && <div className="sub">No firewall tool found (ufw, firewalld, nft, iptables).</div>}
      {info?.tool && (
        <>
          <div className="ad-upd-sum">
            <span className={`si-led ${info.active ? "on" : info.active === false ? "off" : ""}`} />
            <b>{info.tool}</b>
            <span className={info.active ? "c-green" : info.active === false ? "c-orange" : "muted"}>
              {info.active ? "active" : info.active === false ? (info.tool === "nftables" || info.tool === "iptables" ? "no rules" : "inactive") : "unknown"}
            </span>
            {info.rules != null && <span className="muted">{info.rules} rule{info.rules === 1 ? "" : "s"}</span>}
            {info.details.trim() && <button className="link" onClick={() => setDetails(!details)}>{details ? "hide details" : "details"}</button>}
          </div>
          {details && <pre className="si-pre ad-log">{info.details}</pre>}
        </>
      )}
    </section>
  );
}
