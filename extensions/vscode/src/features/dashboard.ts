// Live server dashboard (webview, one panel per server). CPU / memory / load / network come from
// /proc (see metricsSource.ts: zero processes per sample over SFTP, one idle bash otherwise),
// polled every 2 s ONLY while the panel is visible. Disks and OS info are read on open and on a
// manual refresh, never on a timer. Strict CSP (nonce), theme colours, no external resources.
import * as vscode from "vscode";
import * as crypto from "node:crypto";
import type { Core } from "../core/types";
import { DiskUsage, Metrics, Sampler } from "./procParse";
import { MetricsSource, openMetricsSource, readDisksAndInfo, sampleWithTimeout, SystemInfo, Tier } from "./metricsSource";

const POLL_MS = 2000;
const HISTORY = 60;

interface History {
  cpu: number[];
  mem: number[];
  rx: number[];
  tx: number[];
}

interface ViewState {
  type: "state";
  serverName: string;
  status: "connecting" | "live" | "paused" | "disconnected" | "error";
  message?: string;
  tier?: Tier;
  metrics?: Metrics;
  history: History;
  disks: DiskUsage[];
  diskError?: string;
  info: SystemInfo;
}

class DashboardPanel implements vscode.Disposable {
  private source: MetricsSource | undefined;
  private opening: Promise<MetricsSource> | undefined;
  private readonly sampler = new Sampler();
  private timer: NodeJS.Timeout | undefined;
  private polling = false;
  private disposed = false;
  private readonly history: History = { cpu: [], mem: [], rx: [], tx: [] };
  private state: ViewState;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly core: Core,
    readonly serverId: string,
    serverName: string,
    readonly panel: vscode.WebviewPanel,
    private readonly onDispose: () => void,
  ) {
    this.state = { type: "state", serverName, status: "connecting", history: this.history, disks: [], info: {} };
    panel.webview.html = renderHtml(panel.webview, serverName);
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.onDidChangeViewState(() => this.syncPolling()),
      panel.webview.onDidReceiveMessage((m: unknown) => this.onMessage(m)),
      core.connections.onDidChangeState((e) => {
        if (e.serverId !== this.serverId) return;
        if (e.state === "connected") {
          this.update({ status: "connecting", message: undefined });
          void this.refreshStatic();
          this.syncPolling();
        } else if (e.state === "disconnected" || e.state === "error") {
          this.stopPolling(true);
          this.update({ status: "disconnected", message: e.error ?? "Disconnected" });
        }
      }),
    );
  }

  /** Connects if needed (may prompt), then reads disks/info and starts polling. */
  async open(): Promise<void> {
    try {
      this.update({ status: "connecting", message: undefined });
      await this.core.connections.connect(this.serverId);
      if (this.disposed) return;
      void this.refreshStatic();
      this.syncPolling();
    } catch (e) {
      this.update({ status: "error", message: (e as Error).message });
    }
  }

  private onMessage(m: unknown): void {
    const type = (m as { type?: unknown } | undefined)?.type;
    if (type === "ready") this.post();
    else if (type === "refresh") void this.refreshStatic();
    else if (type === "reconnect") void this.open();
  }

  private update(p: Partial<ViewState>): void {
    this.state = { ...this.state, ...p };
    this.post();
  }

  private post(): void {
    if (!this.disposed) void this.panel.webview.postMessage(this.state);
  }

  private async refreshStatic(): Promise<void> {
    const conn = this.core.connections.get(this.serverId);
    if (!conn) return;
    try {
      const src = await this.ensureSource();
      const r = await readDisksAndInfo(conn, src.tier);
      this.update({ disks: r.disks, info: r.info, diskError: r.diskError });
    } catch (e) {
      this.update({ diskError: (e as Error).message });
    }
  }

  private ensureSource(): Promise<MetricsSource> {
    if (this.source) return Promise.resolve(this.source);
    if (!this.opening) {
      const conn = this.core.connections.get(this.serverId);
      if (!conn) return Promise.reject(new Error("not connected"));
      this.opening = openMetricsSource(conn)
        .then((s) => {
          if (this.disposed) {
            s.close();
            throw new Error("dashboard closed");
          }
          this.source = s;
          this.sampler.reset();
          return s;
        })
        .finally(() => (this.opening = undefined));
    }
    return this.opening;
  }

  /** Polls only while the panel is visible and the server is connected. */
  private syncPolling(): void {
    const want = !this.disposed && this.panel.visible && this.core.connections.state(this.serverId) === "connected";
    if (want && !this.polling) {
      this.polling = true;
      this.sampler.reset(); // rates must not average over the hidden period
      void this.tick();
    } else if (!want && this.polling) {
      this.stopPolling(false);
      if (!this.disposed && this.state.status === "live") this.update({ status: "paused" });
    }
  }

  private stopPolling(dropSource: boolean): void {
    this.polling = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // The exec fallback keeps a bash on the server: kill it as soon as we are hidden.
    if (this.source && (dropSource || this.source.tier === "exec")) {
      this.source.close();
      this.source = undefined;
    }
  }

  private async tick(): Promise<void> {
    if (!this.polling) return;
    const started = Date.now();
    try {
      const src = await this.ensureSource();
      const snap = await sampleWithTimeout(src);
      if (!this.polling) return;
      const m = this.sampler.push(snap);
      if (m.cpuPercent !== null) {
        push(this.history.cpu, m.cpuPercent);
        push(this.history.rx, m.net.reduce((a, n) => a + n.rxBytesPerSec, 0));
        push(this.history.tx, m.net.reduce((a, n) => a + n.txBytesPerSec, 0));
      }
      push(this.history.mem, m.memUsedPercent);
      this.update({ status: "live", message: undefined, tier: src.tier, metrics: m });
    } catch (e) {
      if (!this.polling) return;
      this.source?.close();
      this.source = undefined;
      this.update({ status: "error", message: (e as Error).message });
    }
    if (this.polling) this.timer = setTimeout(() => void this.tick(), Math.max(250, POLL_MS - (Date.now() - started)));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPolling(true);
    for (const d of this.disposables) d.dispose();
    this.panel.dispose();
    this.onDispose();
  }
}

function push(a: number[], v: number): void {
  a.push(v);
  if (a.length > HISTORY) a.splice(0, a.length - HISTORY);
}

function serverIdOf(arg: unknown): string | undefined {
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object") {
    const o = arg as Record<string, unknown>;
    if (typeof o.serverId === "string") return o.serverId;
    const s = o.server as Record<string, unknown> | undefined;
    if (s && typeof s.id === "string") return s.id;
    if (typeof o.id === "string" && typeof o.host === "string") return o.id;
  }
  return undefined;
}

export function register(core: Core): void {
  const panels = new Map<string, DashboardPanel>();
  core.context.subscriptions.push(
    vscode.commands.registerCommand("nanotunnel.dashboard.open", async (arg?: unknown) => {
      try {
        let serverId = serverIdOf(arg);
        if (!core.vault.unlocked && !(await core.vault.unlock())) return;
        const servers = (await core.vault.read()).servers;
        if (!serverId) {
          const pick = await vscode.window.showQuickPick(
            servers.map((s) => ({ label: s.name, description: `${s.user}@${s.host}:${s.port}`, id: s.id })),
            { title: "Dashboard: choose a server" },
          );
          serverId = pick?.id;
        }
        if (!serverId) return;
        const existing = panels.get(serverId);
        if (existing) {
          existing.panel.reveal();
          return;
        }
        const server = servers.find((s) => s.id === serverId);
        if (!server) throw new Error("server not found");
        const panel = vscode.window.createWebviewPanel(
          "nanotunnel.dashboard",
          `Dashboard: ${server.name}`,
          vscode.ViewColumn.Active,
          {
            enableScripts: true,
            retainContextWhenHidden: false,
            localResourceRoots: [vscode.Uri.joinPath(core.context.extensionUri, "media")],
          },
        );
        const id = serverId;
        const dp = new DashboardPanel(core, id, server.name, panel, () => panels.delete(id));
        panels.set(id, dp);
        await dp.open();
      } catch (e) {
        core.log.error("dashboard failed", e);
        void vscode.window.showErrorMessage(`nanoTunnel dashboard: ${(e as Error).message}`);
      }
    }),
    { dispose: () => [...panels.values()].forEach((p) => p.dispose()) },
  );
}

// ---------------------------------------------------------------------------------- webview

function renderHtml(webview: vscode.Webview, title: string): string {
  const nonce = crypto.randomBytes(16).toString("base64");
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
  ].join("; ");
  const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)}</title>
<style nonce="${nonce}">
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 12px 16px; }
  header { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
  h1 { font-size: 1.3em; margin: 0; font-weight: 600; }
  .muted { color: var(--vscode-descriptionForeground); }
  .badge { padding: 1px 6px; border-radius: 8px; font-size: 0.85em; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
  .badge.error, .badge.disconnected { background: var(--vscode-inputValidation-errorBackground); color: var(--vscode-errorForeground); }
  .msg { color: var(--vscode-errorForeground); margin: 6px 0; white-space: pre-wrap; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
  .card { border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); border-radius: 4px; padding: 10px 12px; background: var(--vscode-sideBar-background, transparent); }
  .card h2 { font-size: 0.85em; text-transform: uppercase; letter-spacing: .04em; margin: 0 0 6px; color: var(--vscode-descriptionForeground); font-weight: 600; }
  .big { font-size: 1.8em; font-variant-numeric: tabular-nums; }
  .row { display: flex; justify-content: space-between; gap: 8px; font-variant-numeric: tabular-nums; }
  svg.spark { width: 100%; height: 36px; display: block; margin-top: 6px; }
  svg.spark path { fill: none; stroke-width: 1.5; vector-effect: non-scaling-stroke; }
  .s-cpu { stroke: var(--vscode-charts-blue); }
  .s-mem { stroke: var(--vscode-charts-purple); }
  .s-rx { stroke: var(--vscode-charts-green); }
  .s-tx { stroke: var(--vscode-charts-orange); }
  .grow { flex: 1; }
  .bar { height: 6px; border-radius: 3px; background: var(--vscode-input-background); border: 1px solid var(--vscode-widget-border, transparent); position: relative; margin: 3px 0 8px; overflow: hidden; }
  .bar > div { position: absolute; left: 0; top: 0; bottom: 0; background: var(--vscode-progressBar-background); }
  .bar.warn > div { background: var(--vscode-charts-yellow); }
  .bar.crit > div { background: var(--vscode-charts-red); }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  td, th { text-align: left; padding: 2px 4px; }
  th { color: var(--vscode-descriptionForeground); font-weight: normal; }
  td.n, th.n { text-align: right; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 3px 10px; border-radius: 2px; cursor: pointer; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .legend-rx { color: var(--vscode-charts-green); } .legend-tx { color: var(--vscode-charts-orange); }
</style>
</head><body>
<header>
  <h1 id="title">${esc(title)}</h1>
  <span id="status" class="badge">connecting</span>
  <span id="sys" class="muted"></span>
  <span class="grow"></span>
  <button id="refresh" title="Re-read disks and system info">Refresh disks</button>
  <button id="reconnect" hidden>Reconnect</button>
</header>
<div id="msg" class="msg" hidden></div>
<div class="grid">
  <div class="card"><h2>CPU</h2><div class="big" id="cpu">–</div><div class="muted" id="cores"></div><svg class="spark" viewBox="0 0 100 100" preserveAspectRatio="none"><path class="s-cpu" id="sp-cpu"/></svg></div>
  <div class="card"><h2>Memory</h2><div class="big" id="mem">–</div><div class="muted" id="memd"></div><div class="muted" id="swap"></div><svg class="spark" viewBox="0 0 100 100" preserveAspectRatio="none"><path class="s-mem" id="sp-mem"/></svg></div>
  <div class="card"><h2>Load</h2><div class="big" id="load">–</div><div class="muted" id="tasks"></div><div class="muted" id="uptime"></div></div>
  <div class="card"><h2>Network</h2><div class="row"><span class="legend-rx">↓ <span id="rx">–</span></span><span class="legend-tx">↑ <span id="tx">–</span></span></div>
    <svg class="spark" viewBox="0 0 100 100" preserveAspectRatio="none"><path class="s-rx" id="sp-rx"/><path class="s-tx" id="sp-tx"/></svg>
    <table id="ifaces"></table></div>
  <div class="card"><h2>Disks</h2><div id="disks" class="muted">–</div></div>
</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const fmtB = (n) => { const u = ["B","KB","MB","GB","TB","PB"]; let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return (i ? n.toFixed(1) : String(Math.round(n))) + " " + u[i]; };
  const fmtKb = (kb) => fmtB(kb * 1024);
  const fmtRate = (n) => fmtB(n) + "/s";
  const fmtUp = (s) => { s = Math.floor(s); const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return (d ? d + "d " : "") + h + "h " + m + "m"; };
  const setText = (id, t) => { $(id).textContent = t; };
  function spark(id, data, max) {
    const el = $(id);
    if (!data.length) { el.setAttribute("d", ""); return; }
    const top = Math.max(max || 0, ...data, 1e-9);
    const n = data.length, step = n > 1 ? 100 / (n - 1) : 0;
    let d = "";
    data.forEach((v, i) => { d += (i ? "L" : "M") + (i * step).toFixed(2) + " " + (100 - Math.min(100, (v / top) * 96)).toFixed(2); });
    el.setAttribute("d", d);
  }
  function bar(pct) {
    const b = document.createElement("div"); b.className = "bar" + (pct >= 90 ? " crit" : pct >= 75 ? " warn" : "");
    const f = document.createElement("div"); f.style.width = Math.max(0, Math.min(100, pct)).toFixed(1) + "%"; b.appendChild(f); return b;
  }
  function cell(tr, text, cls) { const td = document.createElement("td"); td.textContent = text; if (cls) td.className = cls; tr.appendChild(td); }
  function render(s) {
    const st = $("status"); st.textContent = s.status === "live" ? (s.tier === "exec" ? "live (exec)" : "live") : s.status; st.className = "badge " + s.status;
    const msg = $("msg"); msg.hidden = !s.message; msg.textContent = s.message || "";
    $("reconnect").hidden = !(s.status === "disconnected" || s.status === "error");
    const sys = [s.info.hostname, s.info.os, s.info.kernel ? "Linux " + s.info.kernel : ""].filter(Boolean).join(" · ");
    setText("sys", sys);
    const m = s.metrics;
    if (m) {
      setText("cpu", m.cpuPercent === null ? "…" : m.cpuPercent.toFixed(1) + " %");
      setText("cores", m.perCorePercent.length ? m.perCorePercent.length + " cores" + (m.procsBlocked ? " · " + m.procsBlocked + " blocked" : "") : "");
      setText("mem", m.memUsedPercent.toFixed(1) + " %");
      setText("memd", fmtKb(m.mem.totalKb - m.mem.availableKb) + " used of " + fmtKb(m.mem.totalKb));
      setText("swap", m.mem.swapTotalKb ? "Swap " + fmtKb(m.mem.swapTotalKb - m.mem.swapFreeKb) + " of " + fmtKb(m.mem.swapTotalKb) : "No swap");
      setText("load", m.load.one.toFixed(2) + "  " + m.load.five.toFixed(2) + "  " + m.load.fifteen.toFixed(2));
      setText("tasks", m.load.running + " running / " + m.load.totalTasks + " tasks");
      setText("uptime", "Up " + fmtUp(m.uptimeSecs));
      const rx = m.net.reduce((a, n) => a + n.rxBytesPerSec, 0), tx = m.net.reduce((a, n) => a + n.txBytesPerSec, 0);
      setText("rx", m.cpuPercent === null ? "…" : fmtRate(rx)); setText("tx", m.cpuPercent === null ? "…" : fmtRate(tx));
      const t = $("ifaces"); t.replaceChildren();
      m.net.forEach((n) => { const tr = document.createElement("tr"); cell(tr, n.iface); cell(tr, "↓ " + fmtRate(n.rxBytesPerSec), "n"); cell(tr, "↑ " + fmtRate(n.txBytesPerSec), "n"); t.appendChild(tr); });
    }
    spark("sp-cpu", s.history.cpu, 100);
    spark("sp-mem", s.history.mem, 100);
    const nmax = Math.max(0, ...s.history.rx, ...s.history.tx);
    spark("sp-rx", s.history.rx, nmax); spark("sp-tx", s.history.tx, nmax);
    const dk = $("disks"); dk.replaceChildren();
    if (s.diskError && !s.disks.length) { dk.textContent = s.diskError; }
    else if (!s.disks.length) { dk.textContent = "–"; }
    s.disks.forEach((d) => {
      const pct = d.totalBytes ? (d.usedBytes / d.totalBytes) * 100 : 0;
      const row = document.createElement("div"); row.className = "row";
      const a = document.createElement("span"); a.textContent = d.mount;
      const b = document.createElement("span"); b.textContent = fmtB(d.usedBytes) + " / " + fmtB(d.totalBytes) + " (" + pct.toFixed(0) + "%)";
      row.append(a, b); dk.append(row, bar(pct));
    });
  }
  window.addEventListener("message", (e) => { if (e.data && e.data.type === "state") render(e.data); });
  $("refresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
  $("reconnect").addEventListener("click", () => vscode.postMessage({ type: "reconnect" }));
  vscode.postMessage({ type: "ready" });
})();
</script>
</body></html>`;
}
