import { useCallback, useEffect, useRef, useState } from "react";
import { I } from "../../icons";
import { errorText } from "../../api";
import { JobForm } from "./JobForm";
import {
  CHANGED_MSG, CronChange, CronJob, JobSpec, RunResult, SystemCron, Timer, UserCrontab,
  cronApi, fmtIn, fmtServerTime,
} from "./api";
import "./cron.css";
import { ask } from "../../ask";

const g = (cp: number) => String.fromCodePoint(cp);
const GLYPH = { play: g(0xf04b), copy: g(0xf0c5), bell: g(0xf0f3), cog: g(0xf013), caret: g(0xf0da), caretDown: g(0xf0d7) };

type Editing = { job: CronJob | null } | null;
type Running = { job: CronJob; result: RunResult | null; error: string } | null;

/** Cron jobs of the login user + read-only system jobs and systemd timers. */
export function CronView({ serverId }: { serverId: string }) {
  const [user, setUser] = useState<UserCrontab | null>(null);
  const [system, setSystem] = useState<SystemCron | null>(null);
  const [loadedAt, setLoadedAt] = useState(Date.now());
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<Editing>(null);
  const [running, setRunning] = useState<Running>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [showSystem, setShowSystem] = useState(false);
  const [showTimers, setShowTimers] = useState(false);
  const [timers, setTimers] = useState<Timer[] | null>(null);
  const [timersErr, setTimersErr] = useState("");
  const [timersBusy, setTimersBusy] = useState(false);
  const [, tick] = useState(0);
  const alive = useRef(true);

  useEffect(() => () => void (alive.current = false), []);

  const load = useCallback(async () => {
    setLoading(true);
    setErr("");
    try {
      const o = await cronApi.load(serverId);
      if (!alive.current) return;
      setUser(o.user);
      setSystem(o.system);
      setLoadedAt(Date.now());
      setSelected(new Set());
    } catch (e) {
      if (alive.current) setErr(errorText(e));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [serverId]);

  useEffect(() => {
    setUser(null);
    setSystem(null);
    setTimers(null);
    load();
  }, [load]);

  // Re-render only so "in 4m" stays fresh: local clock, no server traffic.
  useEffect(() => {
    const t = setInterval(() => !document.hidden && tick((x) => x + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  const serverNow = useCallback(() => (user ? user.now + (Date.now() - loadedAt) / 1000 : Date.now() / 1000), [user, loadedAt]);

  const apply = async (change: CronChange) => {
    if (!user) return;
    setBusy(true);
    setErr("");
    try {
      const u = await cronApi.save(serverId, user.text, change);
      if (!alive.current) return;
      setUser(u);
      setLoadedAt(Date.now());
      setSelected(new Set());
    } catch (e) {
      if (alive.current) setErr(errorText(e));
      throw e;
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const act = (change: CronChange) => apply(change).catch(() => {});

  const saveForm = async (spec: JobSpec) => {
    const job = editing?.job;
    await apply(job ? { kind: "update", line: job.line, job: spec } : { kind: "add", job: spec });
    setEditing(null);
  };

  const runNow = async (job: CronJob) => {
    if (!user) return;
    if (!(await ask(`Run this job now as ${user.user}?\n\n${job.command}\n\nIt runs with a 300 s limit; output is shown when it finishes.`, { ok: "Run", danger: false }))) return;
    setRunning({ job, result: null, error: "" });
    try {
      const result = await cronApi.run(serverId, job.command, user.env);
      if (alive.current) setRunning((r) => (r && r.job === job ? { ...r, result } : r));
    } catch (e) {
      if (alive.current) setRunning((r) => (r && r.job === job ? { ...r, error: errorText(e) } : r));
    }
  };

  const loadTimers = async () => {
    setTimersBusy(true);
    setTimersErr("");
    try {
      const t = await cronApi.timers(serverId);
      if (alive.current) setTimers(t);
    } catch (e) {
      if (alive.current) setTimersErr(errorText(e));
    } finally {
      if (alive.current) setTimersBusy(false);
    }
  };
  const toggleTimers = () => {
    const open = !showTimers;
    setShowTimers(open);
    if (open && timers === null && !timersBusy) loadTimers();
  };

  const now = serverNow();
  const jobs = user?.jobs ?? [];
  const editable = jobs.filter((j) => !j.managed);
  const selJobs = editable.filter((j) => selected.has(j.line));
  const toggleSel = (line: number) => setSelected((s) => {
    const n = new Set(s);
    n.has(line) ? n.delete(line) : n.add(line);
    return n;
  });
  const active = jobs.filter((j) => !j.paused).length;
  const clock = user ? fmtServerTime(Math.floor(now), user.offset) : "";

  return (
    <div className="cr">
      <div className="cr-bar">
        <h2><I n="clock" /> Cron</h2>
        {user && (
          <div className="cr-meta">
            <span className="cr-chip"><I n="server" /> {user.user}</span>
            <span className="cr-chip" title="Server time zone: next runs are shown in server time">
              <I n="clock" /> {clock} <b>{user.tzOffset}</b>{user.tz && user.tz !== user.tzOffset ? ` ${user.tz}` : ""}
            </span>
            <span className="cr-chip"><span className="c-green">{active}</span>/{jobs.length} active</span>
          </div>
        )}
        <div className="grow" />
        {selJobs.length > 0 && (
          <>
            <span className="muted">{selJobs.length} selected</span>
            <button disabled={busy} onClick={() => act({ kind: "setPaused", lines: selJobs.map((j) => j.line), paused: true })}><I n="pause" /> Pause</button>
            <button disabled={busy} onClick={() => act({ kind: "setPaused", lines: selJobs.map((j) => j.line), paused: false })}>{GLYPH.play} Resume</button>
          </>
        )}
        <button className="primary" disabled={!user || busy} onClick={() => setEditing({ job: null })}><I n="plus" /> Add job</button>
        <button onClick={load} disabled={loading || busy} title="Reload from the server">
          {loading ? <span className="spinner" /> : <I n="refresh" />} Refresh
        </button>
      </div>

      {err && (
        <div className="banner error cr-err">
          {err}
          {err.includes(CHANGED_MSG) && <button className="link" onClick={load}> Reload now</button>}
        </div>
      )}

      {!user && loading && <div className="empty"><span className="spinner" /> Reading crontab…</div>}

      {user && (
        <section className="cr-card">
          <header>
            <h3>User crontab</h3>
            {user.env.length > 0 && (
              <div className="cr-env">
                {user.env.map((v, i) => <code key={i} title={`${v.name}=${v.value}`}><span className="c-purple">{v.name}</span>={v.value || "\"\""}</code>)}
              </div>
            )}
          </header>
          {!jobs.length ? (
            <p className="sub cr-pad">{user.hasCrontab ? "No jobs in this crontab." : `${user.user} has no crontab yet.`} Use <b>Add job</b> to create one.</p>
          ) : (
            <div className="cr-scroll">
              <table className="cr-table">
                <thead>
                  <tr>
                    <th className="cr-sel">
                      <input type="checkbox" aria-label="Select all" checked={editable.length > 0 && selJobs.length === editable.length}
                        onChange={(e) => setSelected(e.target.checked ? new Set(editable.map((j) => j.line)) : new Set())} />
                    </th>
                    <th>Job</th>
                    <th>Schedule</th>
                    <th>Next run</th>
                    <th>Status</th>
                    <th className="cr-act-h">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((j) => {
                    const next = j.nextRuns[0];
                    const status = j.managed ? "managed" : j.paused ? "paused" : "active";
                    return (
                      <tr key={j.line} className={`cr-${status} ${selected.has(j.line) ? "sel" : ""}`}>
                        <td className="cr-sel">
                          {!j.managed && <input type="checkbox" checked={selected.has(j.line)} onChange={() => toggleSel(j.line)} aria-label="Select job" />}
                        </td>
                        <td className="cr-job">
                          {j.name && <div className="cr-name">{j.name}</div>}
                          <code className="cr-command" title={j.command}>{j.command}</code>
                        </td>
                        <td className="cr-sched">
                          <code className="c-cyan">{j.schedule}</code>
                          <div className="cr-desc">{j.description}</div>
                        </td>
                        <td className="cr-nextcell">
                          {j.paused ? <span className="muted">—</span>
                            : j.schedule === "@reboot" ? <span className="muted">at boot</span>
                            : next ? (
                              <span title={j.nextRuns.map((t) => fmtServerTime(t, user.offset, true)).join("\n")}>
                                <b className="c-green">{fmtIn(next - now)}</b>
                                <div className="cr-desc">{fmtServerTime(next, user.offset)}</div>
                              </span>
                            ) : <span className="c-yellow">never</span>}
                        </td>
                        <td>
                          {j.managed ? <span className="cr-badge managed" title="Installed by nanoTunnel Alerts; change it in Alerts">{GLYPH.bell} nanoTunnel alert (managed)</span>
                            : j.paused ? <span className="cr-badge paused"><I n="pause" /> paused</span>
                            : <span className="cr-badge active"><span className="cr-led" /> active</span>}
                        </td>
                        <td className="cr-acts">
                          <button title="Run now" disabled={busy} onClick={() => runNow(j)}>{GLYPH.play}</button>
                          {!j.managed && (
                            <>
                              <button title="Edit" disabled={busy} onClick={() => setEditing({ job: j })}><I n="pencil" /></button>
                              <button title={j.paused ? "Resume" : "Pause"} disabled={busy}
                                onClick={() => act({ kind: "setPaused", lines: [j.line], paused: !j.paused })}>
                                {j.paused ? GLYPH.play : <I n="pause" />}
                              </button>
                              <button title="Duplicate" disabled={busy} onClick={() => act({ kind: "duplicate", line: j.line })}>{GLYPH.copy}</button>
                              <button title="Delete" className="danger" disabled={busy}
                                onClick={async () => (await ask(`Delete this cron job?\n\n${j.schedule} ${j.command}\n\nA backup of the crontab is kept in ~/.nanotunnel/cron-backups/.`, { ok: "Delete" })) && act({ kind: "delete", line: j.line })}>
                                <I n="trash" />
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {user.invalid.length > 0 && (
            <div className="cr-invalid">
              <span className="c-yellow">{user.invalid.length} line{user.invalid.length > 1 ? "s" : ""} not understood (kept unchanged):</span>
              {user.invalid.map((l) => <div key={l.line}><code>{l.line + 1}: {l.text}</code> <span className="muted">— {l.error}</span></div>)}
            </div>
          )}
        </section>
      )}

      {system && (
        <section className="cr-card">
          <header className="cr-toggle" onClick={() => setShowSystem((x) => !x)}>
            <h3>{showSystem ? GLYPH.caretDown : GLYPH.caret} System jobs <span className="muted">(read-only)</span></h3>
            <span className="muted">{system.jobs.length} jobs · {system.runParts.reduce((n, r) => n + r.scripts.length, 0)} scripts</span>
          </header>
          {showSystem && (
            <>
              {system.errors.map((e, i) => <div key={i} className="cr-pad c-yellow">{e}</div>)}
              {system.jobs.length > 0 && (
                <div className="cr-scroll">
                  <table className="cr-table">
                    <thead><tr><th>Source</th><th>User</th><th>Schedule</th><th>Command</th><th>Next run</th></tr></thead>
                    <tbody>
                      {system.jobs.map((j, i) => (
                        <tr key={i}>
                          <td className="muted">{j.source}</td>
                          <td className={j.user === "root" ? "c-red" : "c-purple"}>{j.user}</td>
                          <td className="cr-sched"><code className="c-cyan">{j.schedule}</code><div className="cr-desc">{j.description}</div></td>
                          <td className="cr-job"><code className="cr-command" title={j.command}>{j.command}</code></td>
                          <td className="cr-nextcell">
                            {j.nextRuns[0] && user ? <><b className="c-green">{fmtIn(j.nextRuns[0] - now)}</b><div className="cr-desc">{fmtServerTime(j.nextRuns[0], user.offset)}</div></> : <span className="muted">{j.schedule === "@reboot" ? "at boot" : "—"}</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="cr-parts">
                {system.runParts.map((r) => (
                  <div key={r.period} className="cr-part">
                    <div className="cr-part-h"><span className="c-cyan">{r.period}</span> <span className="muted">{r.dir}</span></div>
                    {r.scripts.length ? r.scripts.map((s) => <code key={s}>{s}</code>) : <span className="muted">empty</span>}
                  </div>
                ))}
              </div>
              {!system.jobs.length && !system.runParts.length && <p className="sub cr-pad">No system cron files found.</p>}
            </>
          )}
        </section>
      )}

      {user && (
        <section className="cr-card">
          <header className="cr-toggle" onClick={toggleTimers}>
            <h3>{showTimers ? GLYPH.caretDown : GLYPH.caret} systemd timers <span className="muted">(read-only)</span></h3>
            {showTimers && (
              <button onClick={(e) => (e.stopPropagation(), loadTimers())} disabled={timersBusy}>
                {timersBusy ? <span className="spinner" /> : <I n="refresh" />}
              </button>
            )}
          </header>
          {showTimers && (
            <>
              {timersErr && <div className="cr-pad c-yellow">{timersErr}</div>}
              {timers && !timers.length && <p className="sub cr-pad">No timers.</p>}
              {timers && timers.length > 0 && (
                <div className="cr-scroll">
                  <table className="cr-table">
                    <thead><tr><th>Unit</th><th>Activates</th><th>Next</th><th>Left</th><th>Last</th><th>Passed</th></tr></thead>
                    <tbody>
                      {timers.map((t) => (
                        <tr key={t.unit}>
                          <td className="c-cyan">{t.unit}</td>
                          <td>{t.activates}</td>
                          <td>{t.next || <span className="muted">—</span>}</td>
                          <td className="c-green">{t.left}</td>
                          <td className="muted">{t.last || "—"}</td>
                          <td className="muted">{t.passed}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {editing && user && (
        <JobForm job={editing.job} user={user.user} offset={user.offset} serverNow={serverNow} onSave={saveForm} onClose={() => setEditing(null)} />
      )}

      {running && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && (running.result || running.error) && setRunning(null)}>
          <div className="modal cr-modal cr-run">
            <h2>{GLYPH.play} Run now <span className="muted">· {user?.user}</span></h2>
            <code className="cr-command cr-runcmd">{running.job.command}</code>
            {!running.result && !running.error && <div className="empty"><span className="spinner" /> Running… (up to 300 s)</div>}
            {running.error && <div className="banner error">{running.error}</div>}
            {running.result && (
              <>
                <div className="cr-runmeta">
                  <span className={`cr-badge ${running.result.exitCode === 0 ? "active" : "bad"}`}>
                    {running.result.timedOut ? "timed out" : running.result.signal ? `signal ${running.result.signal}` : `exit ${running.result.exitCode ?? "?"}`}
                  </span>
                  <span className="muted">{(running.result.durationMs / 1000).toFixed(1)} s</span>
                  {running.result.truncated && <span className="c-yellow">output truncated at 1 MiB</span>}
                </div>
                <div className="cr-out-h">stdout</div>
                <pre className="cr-out">{running.result.stdout || <span className="muted">(empty)</span>}</pre>
                <div className="cr-out-h">stderr</div>
                <pre className="cr-out err">{running.result.stderr || <span className="muted">(empty)</span>}</pre>
              </>
            )}
            <div className="cr-actions">
              <button onClick={() => setRunning(null)}>{running.result || running.error ? "Close" : "Hide (keeps running on the server)"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
