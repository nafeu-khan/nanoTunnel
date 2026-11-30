// In-app alert engine: evaluates rules on the metrics the app already receives,
// so it adds zero load on the server. Runs while the app runs.
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { useStore, type Live } from "../../store";
import { effectiveMode, effectiveRules, fmtVal, HistoryEvent, modeHasApp, Rule, RULE_META, ruleLabel, RuleKey } from "./api";
import { Severity, useAlerts } from "./alertsStore";

interface Track {
  count: number;
  firing: boolean;
  /** Time (ms) of the last "fired" notification, for the cooldown. */
  last: number;
}

interface Seen {
  metrics?: Live["metrics"];
  disks?: Live["disks"];
  state?: Live["state"];
  error?: string;
  /** Was healthy (connected, sampling, no error) since the last "unreachable". */
  healthy: boolean;
}

const tracks = new Map<string, Track>(); // `${serverId}|${rule}`
const seen = new Map<string, Seen>();
const cores = new Map<string, number>();

let permission: boolean | null = null;
async function notifyOs(title: string, body: string) {
  try {
    if (permission === null) {
      permission = await isPermissionGranted();
      if (!permission) permission = (await requestPermission()) === "granted";
    }
    if (permission) sendNotification({ title, body });
  } catch (e) {
    permission = false; // e.g. plugin unavailable; the in-app toast still shows
    console.warn("notification", e);
  }
}

/** True if in-app alerts are enabled for that server: keep sampling it in the
 *  background (15 s) even while the window is minimized. */
export function alertsKeepAwake(serverId: string): boolean {
  const a = useAlerts.getState();
  // Only servers the user explicitly set to "app"/"both" keep polling while minimized;
  // the global default never overrides the zero-traffic-when-minimized rule.
  const explicit = a.settings.perServer[serverId]?.mode;
  return a.loaded && explicit != null && modeHasApp(explicit);
}

function severity(rule: string, value: number | null, threshold: number, status: "fired" | "recovered"): Severity {
  if (status === "recovered") return "ok";
  if (rule === "down") return "crit";
  if (value == null) return "warn";
  const margin = rule === "load" ? threshold * 0.5 : 7;
  return value >= threshold + margin ? "crit" : "warn";
}

function emit(serverId: string, rule: string, status: "fired" | "recovered", value: number | null, threshold: number, count: number) {
  const server = useStore.getState().servers.find((s) => s.id === serverId);
  const name = server?.name || server?.host || serverId;
  const label = ruleLabel(rule);
  const now = Date.now();
  const key = rule.startsWith("disk:") ? "disk" : rule;
  let body: string;
  if (rule === "down") {
    body = status === "fired" ? `Connection lost: ${useStore.getState().live[serverId]?.error ?? "unreachable"}` : "Back online";
  } else {
    const unit = RULE_META[key as RuleKey]?.unit ?? "";
    body =
      status === "fired"
        ? `${label} ${fmtVal(key, value)} > ${threshold}${unit}${count > 1 ? ` (${count} samples in a row)` : ""}`
        : `${label} back to ${fmtVal(key, value)} (threshold ${threshold}${unit})`;
  }
  const title = status === "fired" ? `⚠ ${name}: ${label}` : `✓ ${name}: ${label} recovered`;
  const ev: HistoryEvent = {
    id: `app-${serverId}-${rule}-${status}-${now}`,
    time: now,
    serverId,
    serverName: name,
    rule,
    label,
    value,
    threshold: rule === "down" ? null : threshold,
    status,
    source: "app",
    detail: body,
  };
  const a = useAlerts.getState();
  a.addHistory([ev]);
  a.pushToast({ severity: severity(key, value, threshold, status), title, body });
  void notifyOs(title, body);
}

/** One sample for one rule. `over` null = no data this time (keep state). */
function step(serverId: string, rule: string, cfg: Rule, value: number | null, over: boolean | null, uiKey: string, detail?: string) {
  const id = `${serverId}|${rule}`;
  const t = tracks.get(id) ?? { count: 0, firing: false, last: 0 };
  const cooldownMs = useAlerts.getState().settings.global.cooldownMin * 60_000;
  if (over === true) {
    t.count++;
    if (!t.firing && t.count >= Math.max(1, cfg.count) && Date.now() - t.last >= cooldownMs) {
      t.firing = true;
      t.last = Date.now();
      emit(serverId, rule, "fired", value, cfg.threshold, t.count);
    }
  } else if (over === false) {
    if (t.firing) emit(serverId, rule, "recovered", value, cfg.threshold, 0);
    t.count = 0;
    t.firing = false;
  }
  tracks.set(id, t);
  if (uiKey) useAlerts.getState().setRuntime(serverId, uiKey, { count: t.count, firing: t.firing, value, detail });
}

function resetServer(serverId: string) {
  for (const k of [...tracks.keys()]) if (k.startsWith(`${serverId}|`)) tracks.delete(k);
  useAlerts.getState().clearRuntime(serverId);
}

function evaluate(serverId: string, live: Live, prev: Seen) {
  const settings = useAlerts.getState().settings;
  if (!modeHasApp(effectiveMode(settings, serverId))) {
    resetServer(serverId);
    return;
  }
  const rules = effectiveRules(settings, serverId);
  const m = live.metrics;

  // Unreachable: connection went to error (or the monitor gave up) while it was up.
  const bad = live.state === "error" || (live.state === "connected" && !!live.error);
  const ok = live.state === "connected" && !live.error;
  if (live.state === "disconnected") {
    // The user disconnected: forget everything silently.
    resetServer(serverId);
    prev.healthy = false;
    return;
  }
  if (rules.down.enabled) {
    if (bad && prev.healthy) {
      step(serverId, "down", { ...rules.down, count: 1 }, null, true, "down");
      prev.healthy = false;
    } else if (ok && m && m !== prev.metrics) {
      step(serverId, "down", rules.down, null, false, "down");
    }
  }
  if (ok && m) prev.healthy = true;
  if (!ok) return;

  if (m && m !== prev.metrics) {
    const c = rules.cpu;
    if (c.enabled && m.cpu_percent != null) step(serverId, "cpu", c, m.cpu_percent, m.cpu_percent > c.threshold, "cpu");
    else if (!c.enabled) step(serverId, "cpu", c, m.cpu_percent, false, "");

    const mem = rules.mem;
    step(serverId, "mem", mem, m.mem_used_percent, mem.enabled ? m.mem_used_percent > mem.threshold : false, mem.enabled ? "mem" : "");

    const sw = rules.swap;
    const swTotal = m.mem.swap_total_kb;
    const swPct = swTotal > 0 ? ((swTotal - m.mem.swap_free_kb) / swTotal) * 100 : null;
    step(serverId, "swap", sw, swPct, sw.enabled && swPct != null ? swPct > sw.threshold : false, sw.enabled ? "swap" : "");

    if (m.per_core_percent.length) cores.set(serverId, m.per_core_percent.length);
    const n = cores.get(serverId);
    const ld = rules.load;
    const perCore = n ? m.load.one / n : null;
    step(serverId, "load", ld, perCore, !ld.enabled ? false : perCore == null ? null : perCore > ld.threshold, ld.enabled ? "load" : "");
  }

  if (live.disks && live.disks !== prev.disks) {
    const d = rules.disk;
    let worst: { pct: number; mount: string } | null = null;
    for (const disk of live.disks) {
      const size = disk.used_bytes + disk.avail_bytes;
      if (size <= 0) continue;
      const pct = (disk.used_bytes / size) * 100;
      if (!worst || pct > worst.pct) worst = { pct, mount: disk.mount };
      step(serverId, `disk:${disk.mount}`, d, pct, d.enabled ? pct > d.threshold : false, "");
    }
    if (d.enabled && worst) {
      const firing = [...tracks.entries()].some(([k, t]) => k.startsWith(`${serverId}|disk:`) && t.firing);
      const t = tracks.get(`${serverId}|disk:${worst.mount}`);
      useAlerts.getState().setRuntime(serverId, "disk", { count: t?.count ?? 0, firing, value: worst.pct, detail: worst.mount });
    } else if (!d.enabled) useAlerts.getState().setRuntime(serverId, "disk", null);
  }
}

function scan() {
  const live = useStore.getState().live;
  for (const [id, l] of Object.entries(live)) {
    const p = seen.get(id) ?? { healthy: false };
    if (l.metrics === p.metrics && l.disks === p.disks && l.state === p.state && l.error === p.error) continue;
    evaluate(id, l, p);
    seen.set(id, { ...p, metrics: l.metrics, disks: l.disks, state: l.state, error: l.error });
  }
}

let running = false;

/** Subscribes to the app store and evaluates rules whenever a server's
 *  metrics / disks / connection state change. Returns the unsubscribe fn. */
export function startAlertEngine(): () => void {
  if (running) return () => {};
  running = true;
  void useAlerts.getState().load();
  const unsubApp = useStore.subscribe(scan);
  // Mode changes: a server switched away from in-app alerts forgets its state.
  // (New thresholds apply from the next sample; re-evaluating now would count
  // the same sample twice.)
  const unsubAlerts = useAlerts.subscribe((s, p) => {
    if (s.settings.global === p.settings.global && s.settings.perServer === p.settings.perServer) return;
    for (const id of Object.keys(useStore.getState().live))
      if (!modeHasApp(effectiveMode(s.settings, id))) resetServer(id);
  });
  scan();
  return () => {
    running = false;
    unsubApp();
    unsubAlerts();
  };
}

/** Fires a sample toast + OS notification (Settings → "Test notification"). */
export function testLocalNotification() {
  const title = "✓ nanoTunnel alerts";
  const body = "In-app notifications work.";
  useAlerts.getState().pushToast({ severity: "info", title, body });
  void notifyOs(title, body);
}
