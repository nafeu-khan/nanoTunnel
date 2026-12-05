import { FormEvent, useEffect, useMemo, useState } from "react";
import { I } from "../../icons";
import { InfoTip } from "../../components/InfoTip";
import { errorText } from "../../api";
import { CronJob, JobSpec, Preview, cronApi, fmtIn, fmtServerTime } from "./api";

type Mode = "minutes" | "hourly" | "hours" | "daily" | "weekly" | "monthly" | "custom";
interface Builder { mode: Mode; n: string; nh: string; time: string; minute: string; days: number[]; dom: string; custom: string }

const MODES: [Mode, string][] = [
  ["minutes", "Every N minutes"],
  ["hourly", "Hourly at :MM"],
  ["hours", "Every N hours"],
  ["daily", "Daily"],
  ["weekly", "Weekly"],
  ["monthly", "Monthly"],
  ["custom", "Custom"],
];
const DAYS: [number, string][] = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]];
const p2 = (n: number | string) => String(n).padStart(2, "0");
const int = (s: string) => (/^\d+$/.test(s.trim()) ? String(Number(s)) : s.trim() || "?");

function fromExpr(expr: string): Builder {
  const b: Builder = { mode: "custom", n: "5", nh: "2", time: "03:00", minute: "0", days: [1], dom: "1", custom: expr };
  const e = expr.trim().split(/\s+/).join(" ");
  let m: RegExpMatchArray | null;
  if ((m = e.match(/^\*\/(\d+) \* \* \* \*$/))) return { ...b, mode: "minutes", n: m[1] };
  if ((m = e.match(/^(\d+) \* \* \* \*$/))) return { ...b, mode: "hourly", minute: m[1] };
  if ((m = e.match(/^(\d+) \*\/(\d+) \* \* \*$/))) return { ...b, mode: "hours", minute: m[1], nh: m[2] };
  if ((m = e.match(/^(\d+) (\d+) \* \* \*$/))) return { ...b, mode: "daily", time: `${p2(m[2])}:${p2(m[1])}` };
  if ((m = e.match(/^(\d+) (\d+) \* \* ([0-7](?:,[0-7])*)$/)))
    return { ...b, mode: "weekly", time: `${p2(m[2])}:${p2(m[1])}`, days: [...new Set(m[3].split(",").map((d) => Number(d) % 7))] };
  if ((m = e.match(/^(\d+) (\d+) (\d+) \* \*$/))) return { ...b, mode: "monthly", time: `${p2(m[2])}:${p2(m[1])}`, dom: m[3] };
  return b;
}

function toExpr(b: Builder): string {
  const [hh, mm] = (b.time || "00:00").split(":").map((x) => String(Number(x)));
  switch (b.mode) {
    case "minutes": return `*/${int(b.n)} * * * *`;
    case "hourly": return `${int(b.minute)} * * * *`;
    case "hours": return `${int(b.minute)} */${int(b.nh)} * * *`;
    case "daily": return `${mm} ${hh} * * *`;
    case "weekly": return `${mm} ${hh} * * ${b.days.length ? [...b.days].sort().join(",") : "?"}`;
    case "monthly": return `${mm} ${hh} ${int(b.dom)} * *`;
    default: return b.custom.trim();
  }
}

export function JobForm({
  job, user, offset, serverNow, onSave, onClose,
}: {
  job: CronJob | null;
  user: string;
  offset: number;
  serverNow: () => number;
  onSave: (spec: JobSpec) => Promise<void>;
  onClose: () => void;
}) {
  const [b, setB] = useState<Builder>(() => fromExpr(job?.schedule ?? "*/5 * * * *"));
  const [name, setName] = useState(job?.name ?? "");
  const [command, setCommand] = useState(job?.command ?? "");
  const [paused, setPaused] = useState(job?.paused ?? false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const expr = useMemo(() => toExpr(b), [b]);
  const set = (patch: Partial<Builder>) => setB((x) => ({ ...x, ...patch }));

  // Validation runs in Rust (pure, no server traffic), debounced.
  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      cronApi.preview(expr, serverNow(), offset).then((p) => alive && setPreview(p), (e) => alive && setPreview({ ok: false, error: errorText(e), description: "", nextRuns: [] }));
    }, 150);
    return () => ((alive = false), clearTimeout(t));
  }, [expr, offset]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!preview?.ok || !command.trim()) return;
    setBusy(true);
    setErr("");
    try {
      await onSave({ name: name.trim() || null, schedule: expr, command: command.trim(), paused });
    } catch (x) {
      setErr(errorText(x));
      setBusy(false);
    }
  };

  const switchMode = (mode: Mode) => set(mode === "custom" ? { mode, custom: expr.includes("?") ? b.custom : expr } : { mode });
  const now = serverNow();

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <form className="modal form cr-modal" onSubmit={submit}>
        <h2><I n="clock" /> {job ? "Edit cron job" : "New cron job"} <span className="muted">· runs as {user}</span></h2>

        <label>Name <span className="muted">(optional, stored as a “# nanotunnel-name:” comment)</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nightly backup" maxLength={120} />
        </label>

        <div className="cr-modes" role="tablist">
          {MODES.map(([m, label]) => (
            <button type="button" key={m} className={b.mode === m ? "on" : ""} onClick={() => switchMode(m)}>{label}</button>
          ))}
        </div>

        <div className="cr-builder">
          {b.mode === "minutes" && (
            <label>Every <input className="cr-num" inputMode="numeric" value={b.n} onChange={(e) => set({ n: e.target.value })} /> minutes</label>
          )}
          {b.mode === "hourly" && (
            <label>Every hour at minute <input className="cr-num" inputMode="numeric" value={b.minute} onChange={(e) => set({ minute: e.target.value })} /></label>
          )}
          {b.mode === "hours" && (
            <label>Every <input className="cr-num" inputMode="numeric" value={b.nh} onChange={(e) => set({ nh: e.target.value })} /> hours at minute
              <input className="cr-num" inputMode="numeric" value={b.minute} onChange={(e) => set({ minute: e.target.value })} /></label>
          )}
          {(b.mode === "daily" || b.mode === "weekly" || b.mode === "monthly") && (
            <div className="cr-inline">
              {b.mode === "weekly" && (
                <div className="cr-days">
                  {DAYS.map(([d, l]) => (
                    <button type="button" key={d} className={b.days.includes(d) ? "on" : ""}
                      onClick={() => set({ days: b.days.includes(d) ? b.days.filter((x) => x !== d) : [...b.days, d] })}>{l}</button>
                  ))}
                </div>
              )}
              {b.mode === "monthly" && (
                <label>On day <input className="cr-num" inputMode="numeric" value={b.dom} onChange={(e) => set({ dom: e.target.value })} /></label>
              )}
              <label>at <input type="time" value={b.time} onChange={(e) => set({ time: e.target.value })} required /></label>
            </div>
          )}
          {b.mode === "custom" && (
            <label>Expression <span className="muted">(min hour day-of-month month day-of-week, or @daily, @reboot…)</span>
              <input className="cr-expr" value={b.custom} onChange={(e) => set({ custom: e.target.value })} placeholder="*/15 9-17 * * mon-fri" autoFocus spellCheck={false} />
            </label>
          )}
        </div>

        <div className={`cr-preview ${preview && !preview.ok ? "bad" : ""}`}>
          <code className="cr-expr-out">{expr || "—"}</code>
          {preview?.ok ? (
            <>
              <div className="cr-desc">{preview.description}</div>
              {preview.nextRuns.length > 0 && (
                <ol className="cr-next">
                  {preview.nextRuns.map((t) => (
                    <li key={t}>{fmtServerTime(t, offset, true)} <span className="muted">{fmtIn(t - now)}</span></li>
                  ))}
                </ol>
              )}
            </>
          ) : (
            <div className="c-red">{preview?.error ?? "…"}</div>
          )}
        </div>

        <label>Command
          <textarea className="cr-cmd" rows={3} value={command} onChange={(e) => setCommand(e.target.value.replace(/[\r\n]+/g, " "))}
            placeholder="/usr/local/bin/backup.sh >> ~/backup.log 2>&1" spellCheck={false} required />
        </label>
        <p className="hint">
          Write <code>\%</code> for a literal percent.
          <InfoTip label="How cron runs the command">
            Runs with <code>sh</code> in your home directory with cron's minimal PATH. In cron, an unescaped <code>%</code> starts stdin.
          </InfoTip>
        </p>
        {!job && (
          <label className="check"><input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} /> Add paused</label>
        )}

        {err && <div className="banner error">{err}</div>}
        <div className="cr-actions">
          <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy || !preview?.ok || !command.trim()}>
            {busy ? <span className="spinner" /> : <I n="save" />} Save to crontab
          </button>
        </div>
      </form>
    </div>
  );
}
