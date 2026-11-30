import type { CSSProperties } from "react";
import type { Live } from "../../store";
import { AlertMode, fmtVal, HistoryEvent, Rule, RULE_KEYS, RULE_META, RuleKey, Rules } from "./api";
import type { RuleRuntime } from "./alertsStore";

const g = (cp: number) => String.fromCodePoint(cp);
export const G = {
  bell: g(0xf0f3),
  bellOff: g(0xf1f6),
  cloud: g(0xf0c2),
  app: g(0xf108),
  history: g(0xf1da),
  cog: g(0xf013),
  send: g(0xf1d8),
  slack: g(0xf198),
  telegram: g(0xf2c6),
  hook: g(0xf0c1),
  warn: g(0xf071),
  ok: g(0xf00c),
  shield: g(0xf132),
};

export const MODE_LABEL: Record<AlertMode, string> = { off: "Off", app: "In app", server: "On server", both: "Both" };
const MODE_ICON: Record<AlertMode, string> = { off: G.bellOff, app: G.app, server: G.cloud, both: G.bell };

/** Segmented control for the alert mode. `inherit` adds a "Default (x)" choice. */
export function ModeSwitch({
  value,
  onChange,
  inherit,
}: {
  value: AlertMode | null;
  onChange: (m: AlertMode | null) => void;
  inherit?: AlertMode;
}) {
  const opts: (AlertMode | null)[] = inherit ? [null, "off", "app", "server", "both"] : ["off", "app", "server", "both"];
  return (
    <div className="al-seg" role="radiogroup">
      {opts.map((m) => (
        <button
          key={m ?? "default"}
          role="radio"
          aria-checked={value === m}
          className={`${value === m ? "on" : ""} m-${m ?? "default"}`}
          onClick={() => onChange(m)}
        >
          {m == null ? (
            <>
              Default <span className="al-dim">({MODE_LABEL[inherit!]})</span>
            </>
          ) : (
            <>
              <span className="nf">{MODE_ICON[m]}</span> {MODE_LABEL[m]}
            </>
          )}
        </button>
      ))}
    </div>
  );
}

export function Led({ kind, title }: { kind: "ok" | "warn" | "crit" | "off" | "info"; title?: string }) {
  return <i className={`al-led ${kind}`} title={title} />;
}

/** LED segment meter with a threshold tick. */
export function ThresholdMeter({ value, threshold, max, segs = 20 }: { value: number | null; threshold: number; max: number; segs?: number }) {
  const v = value ?? 0;
  const lit = value == null ? 0 : Math.round((Math.max(0, Math.min(max, v)) / max) * segs);
  const thrPos = Math.max(0, Math.min(100, (threshold / max) * 100));
  return (
    <div className="al-meter" style={{ "--thr": `${thrPos}%` } as CSSProperties}>
      <div className="al-meter-segs" style={{ gridTemplateColumns: `repeat(${segs}, 1fr)` }}>
        {Array.from({ length: segs }, (_, i) => {
          const at = ((i + 1) / segs) * max;
          const cls = at > threshold ? "crit" : at > threshold * 0.8 ? "warn" : "ok";
          return <i key={i} className={i < lit ? `on ${cls}` : ""} />;
        })}
      </div>
      <span className="al-thr" />
    </div>
  );
}

export interface LiveValue {
  value: number | null;
  detail?: string;
}

/** Current value of each rule from the store's live data. */
export function liveValues(live: Live | undefined): Record<RuleKey, LiveValue> {
  const m = live?.metrics;
  const swapTotal = m?.mem.swap_total_kb ?? 0;
  let disk: LiveValue = { value: null };
  for (const d of live?.disks ?? []) {
    const size = d.used_bytes + d.avail_bytes;
    if (size <= 0) continue;
    const pct = (d.used_bytes / size) * 100;
    if (disk.value == null || pct > disk.value) disk = { value: pct, detail: d.mount };
  }
  return {
    cpu: { value: m?.cpu_percent ?? null },
    mem: { value: m ? m.mem_used_percent : null },
    swap: { value: m && swapTotal > 0 ? ((swapTotal - m.mem.swap_free_kb) / swapTotal) * 100 : null, detail: m && swapTotal === 0 ? "no swap" : undefined },
    load: { value: m && m.per_core_percent.length ? m.load.one / m.per_core_percent.length : null },
    disk,
    down: { value: null, detail: live?.state },
  };
}

function NumInput({ value, onChange, step, min, max, disabled, label }: { value: number; onChange: (v: number) => void; step: number; min: number; max: number; disabled?: boolean; label: string }) {
  return (
    <input
      className="al-num"
      type="number"
      aria-label={label}
      value={Number.isFinite(value) ? value : ""}
      step={step}
      min={min}
      max={max}
      disabled={disabled}
      onChange={(e) => {
        const v = parseFloat(e.target.value);
        if (Number.isFinite(v)) onChange(Math.max(min, Math.min(max, v)));
      }}
    />
  );
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button className={`al-toggle ${on ? "on" : ""}`} role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}>
      <i />
    </button>
  );
}

function stateCell(key: RuleKey, rule: Rule, rt: RuleRuntime | undefined, lv: LiveValue, appOn: boolean, connected: boolean) {
  if (!rule.enabled) return <span className="al-state off">off</span>;
  if (!appOn) return <span className="al-state off" title="In-app evaluation is off for this server">—</span>;
  if (key === "down") {
    if (rt?.firing) return <span className="al-state crit">DOWN</span>;
    return connected ? <span className="al-state ok">up</span> : <span className="al-state off">offline</span>;
  }
  if (rt?.firing) return <span className="al-state crit">FIRING</span>;
  if (rt && rt.count > 0) return <span className="al-state warn">{Math.min(rt.count, rule.count)}/{rule.count}</span>;
  if (lv.value == null) return <span className="al-state off">no data</span>;
  return <span className="al-state ok">ok</span>;
}

/** Editable rules table; with `live`, also shows current values and engine state. */
export function RulesTable({
  rules,
  onChange,
  live,
  runtime,
  appOn = false,
  overridden,
  onReset,
}: {
  rules: Rules;
  onChange: (k: RuleKey, r: Rule) => void;
  live?: Live;
  runtime?: Record<string, RuleRuntime>;
  appOn?: boolean;
  overridden?: Partial<Record<RuleKey, unknown>>;
  onReset?: (k: RuleKey) => void;
}) {
  const lv = liveValues(live);
  const connected = live?.state === "connected";
  return (
    <div className="al-table-wrap">
      <table className="stat-table al-rules">
        <thead>
          <tr>
            <th />
            <th>RULE</th>
            {live && <th className="al-now">NOW</th>}
            <th>FIRE ABOVE</th>
            <th title="Consecutive samples (in app) or cron checks (on server) over the threshold">× IN A ROW</th>
            <th>ON</th>
            {live && <th>STATE</th>}
          </tr>
        </thead>
        <tbody>
          {RULE_KEYS.map((k) => {
            const meta = RULE_META[k];
            const r = rules[k];
            const rt = runtime?.[k];
            const v = lv[k];
            const led: "ok" | "warn" | "crit" | "off" = !r.enabled || !appOn
              ? "off"
              : rt?.firing
                ? "crit"
                : rt && rt.count > 0
                  ? "warn"
                  : k === "down"
                    ? connected ? "ok" : "off"
                    : v.value == null ? "off" : "ok";
            const max = k === "load" ? Math.max(r.threshold * 1.6, v.value ?? 0, 1) : 100;
            return (
              <tr key={k} className={`${r.enabled ? "" : "al-dis"} ${rt?.firing && appOn ? "al-firing" : ""}`}>
                <td className="al-ledcell"><Led kind={led} /></td>
                <td title={meta.hint}>
                  <div className="al-rname">
                    {meta.label}
                    {overridden?.[k] != null && onReset && (
                      <button className="link al-reset" title="Use the global default for this rule" onClick={() => onReset(k)}>
                        custom ×
                      </button>
                    )}
                  </div>
                  <div className="al-hint">{meta.hint}{!meta.server && " · app only"}</div>
                </td>
                {live && (
                  <td className="al-now">
                    {k === "down" ? (
                      <span className={connected ? "c-green" : "c-muted"}>{live.state}</span>
                    ) : (
                      <div className="al-nowcell">
                        <b className={v.value != null && v.value > r.threshold ? "c-red" : ""}>{fmtVal(k, v.value)}</b>
                        <ThresholdMeter value={v.value} threshold={r.threshold} max={max} />
                        {v.detail && <span className="al-mount" title={v.detail}>{v.detail}</span>}
                      </div>
                    )}
                  </td>
                )}
                <td>
                  {k === "down" ? (
                    <span className="muted">lost</span>
                  ) : (
                    <span className="al-thrin">
                      <NumInput label={`${meta.label} threshold`} value={r.threshold} step={meta.step} min={k === "load" ? 0.1 : 1} max={meta.max} onChange={(t) => onChange(k, { ...r, threshold: t })} />
                      <span className="muted">{meta.unit}</span>
                    </span>
                  )}
                </td>
                <td>
                  {k === "down" ? (
                    <span className="muted">1</span>
                  ) : (
                    <NumInput label={`${meta.label} consecutive count`} value={r.count} step={1} min={1} max={100} onChange={(c) => onChange(k, { ...r, count: Math.round(c) })} />
                  )}
                </td>
                <td>
                  <Toggle on={r.enabled} label={`${meta.label} enabled`} onChange={(en) => onChange(k, { ...r, enabled: en })} />
                </td>
                {live && <td>{stateCell(k, r, rt, v, appOn, connected)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const fmtTime = (ms: number) => {
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString() : d.toLocaleString();
};

export function HistoryList({ events, showServer, limit = 300 }: { events: HistoryEvent[]; showServer?: boolean; limit?: number }) {
  if (!events.length) return <div className="al-empty"><span className="nf">{G.history}</span> No alerts yet. Quiet is good.</div>;
  const list = [...events].sort((a, b) => b.time - a.time).slice(0, limit);
  return (
    <div className="al-table-wrap al-hist-wrap">
      <table className="stat-table al-hist">
        <thead>
          <tr>
            <th>TIME</th>
            {showServer && <th>SERVER</th>}
            <th>RULE</th>
            <th className="num">VALUE</th>
            <th className="num">LIMIT</th>
            <th>EVENT</th>
            <th>SOURCE</th>
          </tr>
        </thead>
        <tbody>
          {list.map((e) => {
            const key = e.rule.startsWith("disk:") ? "disk" : e.rule;
            return (
              <tr key={e.id} title={e.detail ?? undefined}>
                <td className="muted">{fmtTime(e.time)}</td>
                {showServer && <td className="c-cyan">{e.serverName}</td>}
                <td>{e.label}</td>
                <td className="num">{fmtVal(key, e.value)}</td>
                <td className="num muted">{e.threshold == null ? "" : fmtVal(key, e.threshold)}</td>
                <td>
                  <span className={`al-ev ${e.status}`}>{e.status === "fired" ? "▲ fired" : "▼ recovered"}</span>
                </td>
                <td>
                  <span className={`al-src ${e.source}`}>
                    <span className="nf">{e.source === "app" ? G.app : G.cloud}</span> {e.source}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
