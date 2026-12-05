// Tunnels: -L / -R / -D (SOCKS5) per server, saved in ServerProfile.tunnels (inside the vault),
// started on demand or automatically when the server connects, stopped on disconnect.
// UI: the "Tunnels" view (nanotunnel.tunnels) + commands; the core tree calls
// `nanotunnel.tunnels.show` with a serverId.
import * as vscode from "vscode";
import * as crypto from "node:crypto";
import type { ConnState, Core, ServerProfile, TunnelSpec } from "../core/types";
import { formatHostPort, isLoopbackHost, RunningTunnel, startTunnel, validateSpec } from "./tunnelEngine";

type Status =
  | { kind: "stopped" }
  | { kind: "starting" }
  | { kind: "running"; tunnel: RunningTunnel }
  | { kind: "error"; message: string };

type Node =
  | { type: "server"; serverId: string; name: string }
  | { type: "tunnel"; serverId: string; tunnelId: string };

/** Ports that usually speak HTTP(S): "Open in Browser" is offered for these. */
const HTTP_PORTS = new Set([80, 443, 3000, 3001, 4000, 4200, 5000, 5173, 5601, 8000, 8008, 8080, 8081, 8088, 8443, 8888, 9000, 9090, 9443]);
const HTTPS_PORTS = new Set([443, 8443, 9443]);

const key = (serverId: string, tunnelId: string): string => `${serverId}\u0000${tunnelId}`;

export function describeSpec(t: TunnelSpec): string {
  const bind = formatHostPort(t.bindHost, t.bindPort);
  const target = formatHostPort(t.targetHost ?? "?", t.targetPort ?? 0);
  switch (t.kind) {
    case "local":
      return `L ${bind} → ${target}`;
    case "remote":
      return `R server ${bind} → ${target}`;
    case "dynamic":
      return `D SOCKS5 ${bind}`;
  }
}

function fmtBytes(n: number): string {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${u[i]}`;
}

/** Extracts a serverId from a command argument: a string, or a tree node from any view. */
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

function tunnelNodeOf(arg: unknown): { serverId: string; tunnelId: string } | undefined {
  if (arg && typeof arg === "object") {
    const o = arg as Record<string, unknown>;
    if (o.type === "tunnel" && typeof o.serverId === "string" && typeof o.tunnelId === "string") {
      return { serverId: o.serverId, tunnelId: o.tunnelId };
    }
  }
  return undefined;
}

class TunnelManager implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly status = new Map<string, Status>();
  private readonly changed = new vscode.EventEmitter<Node | undefined | void>();
  readonly onDidChangeTreeData = this.changed.event;
  private servers: ServerProfile[] = [];
  private view: vscode.TreeView<Node> | undefined;
  private ticker: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly core: Core) {
    this.disposables.push(
      this.changed,
      core.vault.onDidChange(() => void this.reload()),
      core.connections.onDidChangeState((e) => void this.onState(e.serverId, e.state)),
    );
  }

  attachView(view: vscode.TreeView<Node>): void {
    this.view = view;
    this.disposables.push(view.onDidChangeVisibility(() => this.updateTicker()));
  }

  dispose(): void {
    if (this.ticker) clearInterval(this.ticker);
    for (const s of this.status.values()) if (s.kind === "running") void s.tunnel.stop();
    this.status.clear();
    for (const d of this.disposables) d.dispose();
  }

  // ---------------------------------------------------------------- data

  async reload(): Promise<void> {
    if (!this.core.vault.unlocked) {
      this.servers = [];
    } else {
      try {
        this.servers = (await this.core.vault.read()).servers;
      } catch (e) {
        this.core.log.warn(`tunnels: cannot read the vault: ${(e as Error).message}`);
        this.servers = [];
      }
    }
    // Forget status of tunnels that were deleted elsewhere (stop them first).
    for (const [k, s] of [...this.status]) {
      const [sid, tid] = k.split("\u0000");
      if (!this.spec(sid, tid)) {
        if (s.kind === "running") void s.tunnel.stop();
        this.status.delete(k);
      }
    }
    this.changed.fire();
  }

  server(serverId: string): ServerProfile | undefined {
    return this.servers.find((s) => s.id === serverId);
  }
  spec(serverId: string, tunnelId: string): TunnelSpec | undefined {
    return this.server(serverId)?.tunnels?.find((t) => t.id === tunnelId);
  }
  statusOf(serverId: string, tunnelId: string): Status {
    return this.status.get(key(serverId, tunnelId)) ?? { kind: "stopped" };
  }

  // ---------------------------------------------------------------- lifecycle

  private async onState(serverId: string, state: ConnState): Promise<void> {
    if (state === "connected") {
      await this.reload();
      for (const t of this.server(serverId)?.tunnels ?? []) {
        if (t.autoStart && this.statusOf(serverId, t.id).kind !== "running") {
          void this.start(serverId, t.id, { quiet: true });
        }
      }
    } else if (state === "disconnected" || state === "error") {
      await this.stopAll(serverId);
    }
  }

  async start(serverId: string, tunnelId: string, opts: { quiet?: boolean } = {}): Promise<void> {
    const spec = this.spec(serverId, tunnelId);
    const k = key(serverId, tunnelId);
    const cur = this.statusOf(serverId, tunnelId);
    if (!spec || cur.kind === "running" || cur.kind === "starting") return;
    this.status.set(k, { kind: "starting" });
    this.changed.fire();
    try {
      const conn = this.core.connections.get(serverId) ?? (await this.core.connections.connect(serverId));
      const log = {
        info: (m: string) => this.core.log.info(`[${conn.server.name}] ${m}`),
        warn: (m: string) => this.core.log.warn(`[${conn.server.name}] ${m}`),
      };
      const tunnel = await startTunnel(conn.client, spec, log, () => {
        const s = this.status.get(k);
        if (s?.kind === "running" && s.tunnel === tunnel) {
          this.status.set(k, { kind: "stopped" });
          this.changed.fire();
          this.updateTicker();
        }
      });
      // Stopped meanwhile (disconnect / delete)?
      if (this.status.get(k)?.kind !== "starting") {
        await tunnel.stop();
        return;
      }
      this.status.set(k, { kind: "running", tunnel });
      this.core.log.info(`[${conn.server.name}] tunnel started: ${describeSpec({ ...spec, bindPort: tunnel.listenPort })}`);
    } catch (e) {
      const message = (e as Error).message;
      this.status.set(k, { kind: "error", message });
      this.core.log.warn(`tunnel ${describeSpec(spec)} failed: ${message}`);
      if (!opts.quiet) void vscode.window.showErrorMessage(`nanoTunnel: cannot start tunnel ${describeSpec(spec)}: ${message}`);
    } finally {
      this.changed.fire();
      this.updateTicker();
    }
  }

  async stop(serverId: string, tunnelId: string): Promise<void> {
    const k = key(serverId, tunnelId);
    const s = this.status.get(k);
    this.status.set(k, { kind: "stopped" });
    if (s?.kind === "running") await s.tunnel.stop();
    this.changed.fire();
    this.updateTicker();
  }

  async stopAll(serverId: string): Promise<void> {
    const prefix = `${serverId}\u0000`;
    const running: Promise<void>[] = [];
    for (const [k, s] of [...this.status]) {
      if (!k.startsWith(prefix)) continue;
      if (s.kind === "running") running.push(s.tunnel.stop());
      if (s.kind !== "error") this.status.set(k, { kind: "stopped" });
    }
    await Promise.allSettled(running);
    this.changed.fire();
    this.updateTicker();
  }

  /** Byte counters refresh once a second, only while the view is visible and something runs. */
  private updateTicker(): void {
    const anyRunning = [...this.status.values()].some((s) => s.kind === "running");
    const want = anyRunning && (this.view?.visible ?? false);
    if (want && !this.ticker) this.ticker = setInterval(() => this.changed.fire(), 1000);
    else if (!want && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
  }

  // ---------------------------------------------------------------- tree

  getChildren(node?: Node): Node[] {
    if (!node) {
      return this.servers
        .filter((s) => (s.tunnels?.length ?? 0) > 0)
        .map((s) => ({ type: "server" as const, serverId: s.id, name: s.name }));
    }
    if (node.type === "server") {
      return (this.server(node.serverId)?.tunnels ?? []).map((t) => ({ type: "tunnel" as const, serverId: node.serverId, tunnelId: t.id }));
    }
    return [];
  }

  getParent(node: Node): Node | undefined {
    if (node.type === "tunnel") {
      const s = this.server(node.serverId);
      return s ? { type: "server", serverId: s.id, name: s.name } : undefined;
    }
    return undefined;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.type === "server") {
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `srv:${node.serverId}`;
      item.contextValue = "nanotunnel.tunnelServer";
      const st = this.core.connections.state(node.serverId);
      item.description = st === "connected" ? "connected" : st;
      item.iconPath = new vscode.ThemeIcon("server");
      return item;
    }
    const spec = this.spec(node.serverId, node.tunnelId);
    const item = new vscode.TreeItem(spec ? describeSpec(spec) : "(deleted)", vscode.TreeItemCollapsibleState.None);
    item.id = `tun:${node.serverId}:${node.tunnelId}`;
    if (!spec) return item;
    const s = this.statusOf(node.serverId, node.tunnelId);
    const http = spec.kind !== "dynamic" && HTTP_PORTS.has(spec.targetPort ?? 0) ? ".http" : "";
    const auto = spec.autoStart ? " · auto" : "";
    const tip = new vscode.MarkdownString(undefined, true);
    tip.appendText(describeSpec(spec));
    switch (s.kind) {
      case "running": {
        const st = s.tunnel.stats;
        item.iconPath = new vscode.ThemeIcon("pass-filled", new vscode.ThemeColor("testing.iconPassed"));
        item.label = describeSpec({ ...spec, bindPort: s.tunnel.listenPort });
        item.description = `${st.active} open · ↑${fmtBytes(st.bytesOut)} ↓${fmtBytes(st.bytesIn)}${st.failed ? ` · ${st.failed} failed` : ""}${auto}`;
        item.contextValue = `nanotunnel.tunnel.running.${spec.kind}${http}`;
        tip.appendText(`\nRunning: ${st.total} connections, ${st.failed} failed`);
        break;
      }
      case "starting":
        item.iconPath = new vscode.ThemeIcon("loading~spin");
        item.description = `starting…${auto}`;
        item.contextValue = `nanotunnel.tunnel.starting.${spec.kind}`;
        break;
      case "error":
        item.iconPath = new vscode.ThemeIcon("error", new vscode.ThemeColor("errorForeground"));
        item.description = `${s.message}${auto}`;
        item.contextValue = `nanotunnel.tunnel.stopped.${spec.kind}${http}`;
        tip.appendText(`\nError: ${s.message}`);
        break;
      default:
        item.iconPath = new vscode.ThemeIcon("circle-large-outline");
        item.description = `stopped${auto}`;
        item.contextValue = `nanotunnel.tunnel.stopped.${spec.kind}${http}`;
    }
    if (!isLoopbackHost(spec.bindHost)) tip.appendText(`\nListening on ${spec.bindHost}: reachable from the network.`);
    item.tooltip = tip;
    return item;
  }

  async reveal(serverId: string): Promise<void> {
    await vscode.commands.executeCommand("nanotunnel.tunnels.focus");
    const s = this.server(serverId);
    if (s && this.view && (s.tunnels?.length ?? 0) > 0) {
      await this.view.reveal({ type: "server", serverId, name: s.name }, { select: true, focus: true, expand: true });
    }
  }
}

// ------------------------------------------------------------------ commands

async function pickServer(core: Core, mgr: TunnelManager): Promise<string | undefined> {
  await mgr.reload();
  const servers = core.vault.unlocked ? (await core.vault.read()).servers : [];
  if (servers.length === 0) {
    void vscode.window.showInformationMessage("nanoTunnel: add a server first.");
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(
    servers.map((s) => ({ label: s.name, description: `${s.user}@${s.host}:${s.port}`, id: s.id })),
    { title: "Tunnels: choose a server", ignoreFocusOut: true },
  );
  return pick?.id;
}

async function pickTunnel(core: Core, mgr: TunnelManager, arg: unknown, pred: (sid: string, t: TunnelSpec) => boolean): Promise<{ serverId: string; tunnelId: string } | undefined> {
  const direct = tunnelNodeOf(arg);
  if (direct) return direct;
  await mgr.reload();
  const sid = serverIdOf(arg);
  const servers = core.vault.unlocked ? (await core.vault.read()).servers : [];
  const items = servers
    .filter((s) => !sid || s.id === sid)
    .flatMap((s) => (s.tunnels ?? []).filter((t) => pred(s.id, t)).map((t) => ({ label: describeSpec(t), description: s.name, serverId: s.id, tunnelId: t.id })));
  if (items.length === 0) {
    void vscode.window.showInformationMessage("nanoTunnel: no matching tunnel.");
    return undefined;
  }
  const pick = items.length === 1 ? items[0] : await vscode.window.showQuickPick(items, { title: "Choose a tunnel" });
  return pick ? { serverId: pick.serverId, tunnelId: pick.tunnelId } : undefined;
}

function parsePort(v: string, allowZero: boolean): number | undefined {
  if (!/^\d{1,5}$/.test(v.trim())) return undefined;
  const n = Number(v.trim());
  return n >= (allowZero ? 0 : 1) && n <= 65535 ? n : undefined;
}

/** Multi-step input: kind → listen address → listen port → target → auto-start. */
async function promptTunnel(server: ServerProfile): Promise<TunnelSpec | undefined> {
  const title = `New tunnel on ${server.name}`;
  const kind = await vscode.window.showQuickPick(
    [
      { label: "Local (-L)", description: "a port here → a host:port reachable from the server", tk: "local" as const },
      { label: "Remote (-R)", description: "a port on the server → a host:port reachable from here", tk: "remote" as const },
      { label: "Dynamic (-D)", description: "SOCKS5 proxy here; connections leave from the server", tk: "dynamic" as const },
    ],
    { title: `${title} (1/4): kind`, ignoreFocusOut: true },
  );
  if (!kind) return undefined;
  const where = kind.tk === "remote" ? "on the server" : "on this computer";
  const bindHost = await vscode.window.showInputBox({
    title: `${title} (2/4): listen address ${where}`,
    value: "127.0.0.1",
    prompt: "127.0.0.1 keeps it private. 0.0.0.0 or a LAN address makes it reachable from the network.",
    ignoreFocusOut: true,
    validateInput: (v) => (/^[\w.:\-[\]]+$/.test(v.trim()) ? undefined : "Enter a host name or IP address"),
  });
  if (bindHost === undefined) return undefined;
  const defPort = kind.tk === "dynamic" ? "1080" : "";
  const bindPortStr = await vscode.window.showInputBox({
    title: `${title} (3/4): listen port ${where}`,
    value: defPort,
    prompt: "1-65535, or 0 to pick a free port",
    ignoreFocusOut: true,
    validateInput: (v) => (parsePort(v, true) === undefined ? "Enter a port between 0 and 65535" : undefined),
  });
  if (bindPortStr === undefined) return undefined;
  const spec: TunnelSpec = {
    id: crypto.randomUUID(),
    kind: kind.tk,
    bindHost: bindHost.trim(),
    bindPort: parsePort(bindPortStr, true)!,
  };
  if (kind.tk !== "dynamic") {
    const from = kind.tk === "local" ? "as seen from the server" : "as seen from this computer";
    const target = await vscode.window.showInputBox({
      title: `${title} (4/4): target host:port ${from}`,
      value: "127.0.0.1:",
      valueSelection: [10, 10],
      prompt: "e.g. 127.0.0.1:5432 or db.internal:3306 or [::1]:8080",
      ignoreFocusOut: true,
      validateInput: (v) => (splitHostPort(v) ? undefined : "Enter host:port"),
    });
    if (target === undefined) return undefined;
    const hp = splitHostPort(target)!;
    spec.targetHost = hp.host;
    spec.targetPort = hp.port;
  }
  const auto = await vscode.window.showQuickPick(
    [
      { label: "Start now", auto: false },
      { label: "Start now, and every time this server connects", auto: true },
    ],
    { title: `${title}: start`, ignoreFocusOut: true },
  );
  if (!auto) return undefined;
  spec.autoStart = auto.auto || undefined;
  return spec;
}

export function splitHostPort(v: string): { host: string; port: number } | undefined {
  const s = v.trim();
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(s) ?? /^([^:\s]+):(\d+)$/.exec(s);
  if (!m) return undefined;
  const port = parsePort(m[2], false);
  return port === undefined ? undefined : { host: m[1], port };
}

/** Binding beyond localhost needs an explicit modal confirmation. */
async function confirmExposure(spec: TunnelSpec): Promise<boolean> {
  if (isLoopbackHost(spec.bindHost)) return true;
  const where = spec.kind === "remote" ? "the server's network" : "your network";
  const ok = await vscode.window.showWarningMessage(
    `Listen on ${formatHostPort(spec.bindHost, spec.bindPort)}?`,
    {
      modal: true,
      detail:
        `This tunnel will be reachable from ${where}, not only from ${spec.kind === "remote" ? "the server" : "this computer"}. ` +
        (spec.kind === "dynamic" ? "Anyone who can reach it can use your server as a proxy. " : "Anyone who can reach it gets through to the target. ") +
        "There is no authentication on forwarded ports.",
    },
    "Listen on the network",
  );
  return ok === "Listen on the network";
}

export function register(core: Core): void {
  const mgr = new TunnelManager(core);
  const view = vscode.window.createTreeView("nanotunnel.tunnels", { treeDataProvider: mgr, showCollapseAll: true });
  mgr.attachView(view);
  void mgr.reload();
  const cmd = (id: string, fn: (...args: unknown[]) => unknown): vscode.Disposable =>
    vscode.commands.registerCommand(id, async (...args: unknown[]) => {
      try {
        await fn(...args);
      } catch (e) {
        core.log.error(`${id} failed`, e);
        void vscode.window.showErrorMessage(`nanoTunnel: ${(e as Error).message}`);
      }
    });

  const addTunnel = async (arg?: unknown): Promise<void> => {
    const serverId = serverIdOf(arg) ?? (await pickServer(core, mgr));
    if (!serverId) return;
    if (!core.vault.unlocked && !(await core.vault.unlock())) return;
    const server = (await core.vault.read()).servers.find((s) => s.id === serverId);
    if (!server) throw new Error("server not found");
    const spec = await promptTunnel(server);
    if (!spec) return;
    const bad = validateSpec(spec);
    if (bad) throw new Error(bad);
    if (!(await confirmExposure(spec))) return;
    await core.vault.update((d) => {
      const s = d.servers.find((x) => x.id === serverId);
      if (!s) throw new Error("server was deleted");
      (s.tunnels ??= []).push(spec);
    });
    await mgr.reload();
    await mgr.reveal(serverId);
    await mgr.start(serverId, spec.id);
  };

  context(core).push(
    mgr,
    view,
    cmd("nanotunnel.tunnels.add", addTunnel),
    cmd("nanotunnel.tunnels.show", async (arg?: unknown) => {
      const serverId = serverIdOf(arg);
      await mgr.reload();
      if (serverId && !(mgr.server(serverId)?.tunnels?.length)) {
        const choice = await vscode.window.showInformationMessage(
          `No tunnels on ${mgr.server(serverId)?.name ?? "this server"} yet.`,
          "Add Tunnel",
        );
        if (choice) await addTunnel(serverId);
        return;
      }
      if (serverId) await mgr.reveal(serverId);
      else await vscode.commands.executeCommand("nanotunnel.tunnels.focus");
    }),
    cmd("nanotunnel.tunnels.start", async (arg?: unknown) => {
      const t = await pickTunnel(core, mgr, arg, (sid, x) => mgr.statusOf(sid, x.id).kind !== "running");
      if (!t) return;
      const spec = mgr.spec(t.serverId, t.tunnelId);
      if (spec && !(await confirmExposure(spec))) return;
      await mgr.start(t.serverId, t.tunnelId);
    }),
    cmd("nanotunnel.tunnels.stop", async (arg?: unknown) => {
      const t = await pickTunnel(core, mgr, arg, (sid, x) => mgr.statusOf(sid, x.id).kind === "running");
      if (t) await mgr.stop(t.serverId, t.tunnelId);
    }),
    cmd("nanotunnel.tunnels.toggleAutoStart", async (arg?: unknown) => {
      const t = await pickTunnel(core, mgr, arg, () => true);
      if (!t) return;
      await core.vault.update((d) => {
        const spec = d.servers.find((s) => s.id === t.serverId)?.tunnels?.find((x) => x.id === t.tunnelId);
        if (spec) spec.autoStart = !spec.autoStart || undefined;
      });
    }),
    cmd("nanotunnel.tunnels.delete", async (arg?: unknown) => {
      const t = await pickTunnel(core, mgr, arg, () => true);
      if (!t) return;
      const spec = mgr.spec(t.serverId, t.tunnelId);
      if (!spec) return;
      const ok = await vscode.window.showWarningMessage(
        `Delete tunnel ${describeSpec(spec)}?`,
        { modal: true, detail: "It is stopped if running, and removed from this server's saved tunnels." },
        "Delete",
      );
      if (ok !== "Delete") return;
      await mgr.stop(t.serverId, t.tunnelId);
      await core.vault.update((d) => {
        const s = d.servers.find((x) => x.id === t.serverId);
        if (s?.tunnels) s.tunnels = s.tunnels.filter((x) => x.id !== t.tunnelId);
      });
      await mgr.reload();
    }),
    cmd("nanotunnel.tunnels.copyAddress", async (arg?: unknown) => {
      const t = await pickTunnel(core, mgr, arg, () => true);
      if (!t) return;
      const spec = mgr.spec(t.serverId, t.tunnelId);
      if (!spec) return;
      const s = mgr.statusOf(t.serverId, t.tunnelId);
      const port = s.kind === "running" ? s.tunnel.listenPort : spec.bindPort;
      const host = ["0.0.0.0", "::"].includes(spec.bindHost) ? "127.0.0.1" : spec.bindHost;
      const addr = spec.kind === "dynamic" ? `socks5://${formatHostPort(host, port)}` : formatHostPort(host, port);
      await vscode.env.clipboard.writeText(addr);
      void vscode.window.setStatusBarMessage(`Copied ${addr}`, 3000);
    }),
    cmd("nanotunnel.tunnels.openInBrowser", async (arg?: unknown) => {
      const t = await pickTunnel(core, mgr, arg, (sid, x) => x.kind === "local" && mgr.statusOf(sid, x.id).kind === "running");
      if (!t) return;
      const spec = mgr.spec(t.serverId, t.tunnelId);
      const s = mgr.statusOf(t.serverId, t.tunnelId);
      if (!spec || spec.kind !== "local" || s.kind !== "running") {
        throw new Error("only a running local (-L) tunnel can be opened in the browser");
      }
      const host = isLoopbackHost(spec.bindHost) || ["0.0.0.0", "::"].includes(spec.bindHost) ? "localhost" : spec.bindHost;
      const scheme = HTTPS_PORTS.has(spec.targetPort ?? 0) ? "https" : "http";
      await vscode.env.openExternal(vscode.Uri.parse(`${scheme}://${formatHostPort(host, s.tunnel.listenPort)}/`));
    }),
    cmd("nanotunnel.tunnels.refresh", () => mgr.reload()),
  );
}

function context(core: Core): vscode.Disposable[] {
  return core.context.subscriptions;
}
