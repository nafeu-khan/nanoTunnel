// "Servers" TreeView in the nanoTunnel activity-bar container: groups -> servers -> (when connected)
// Terminals / Files / Tunnels / Dashboard. Commands owned by other features are called by id.
import * as vscode from "vscode";
import * as crypto from "node:crypto";
import type { ConnState, Core, ServerProfile } from "../core/types";
import { VaultImpl } from "../core/vault";
import { HostKeyMismatchError } from "../core/hostkeys";
import { describeServer, errMsg, resolveServer, serverIdOf } from "../core/args";
import { terminalRegistry } from "./terminal";
import { e2eApi } from "../core/e2e";

export type TreeNode =
  | { kind: "locked" }
  | { kind: "group"; name: string }
  | { kind: "server"; serverId: string; server: ServerProfile }
  | { kind: "terminals"; serverId: string }
  | { kind: "terminal"; serverId: string; termId: number }
  | { kind: "files"; serverId: string }
  | { kind: "tunnels"; serverId: string }
  | { kind: "dashboard"; serverId: string };

const STATE_ICON: Record<ConnState, vscode.ThemeIcon> = {
  connected: new vscode.ThemeIcon("vm-running", new vscode.ThemeColor("testing.iconPassed")),
  connecting: new vscode.ThemeIcon("loading~spin"),
  error: new vscode.ThemeIcon("vm-outline", new vscode.ThemeColor("testing.iconFailed")),
  disconnected: new vscode.ThemeIcon("vm-outline"),
};

class ServersProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private servers: ServerProfile[] = [];
  private readonly errors = new Map<string, string>();
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly core: Core) {
    this.subs.push(
      core.vault.onDidChange(() => this.refresh()),
      core.connections.onDidChangeState((e) => {
        if (e.error) this.errors.set(e.serverId, e.error);
        else this.errors.delete(e.serverId);
        this.refresh();
      }),
      terminalRegistry.onDidChange(() => this.refresh()),
    );
  }

  refresh(): void {
    this.emitter.fire();
  }

  private async loadServers(): Promise<ServerProfile[] | "locked"> {
    const v = this.core.vault;
    if (!v.unlocked) {
      // Never prompt from a tree render: first run shows the welcome view, passphrase mode a "locked" row.
      if (v instanceof VaultImpl && !v.initialized) return [];
      if (v.mode === "passphrase") return "locked";
    }
    try {
      return (await v.read()).servers;
    } catch (e) {
      this.core.log.error("tree: cannot read vault", e);
      return "locked";
    }
  }

  async getChildren(node?: TreeNode): Promise<TreeNode[]> {
    if (!node) {
      const list = await this.loadServers();
      void vscode.commands.executeCommand("setContext", "nanotunnel.vaultUnlocked", this.core.vault.unlocked);
      if (list === "locked") return [{ kind: "locked" }];
      this.servers = list;
      const groups = [...new Set(list.map((s) => s.group?.trim()).filter((g): g is string => !!g))].sort((a, b) => a.localeCompare(b));
      const ungrouped = list.filter((s) => !s.group?.trim()).sort(byName);
      return [...groups.map((name) => ({ kind: "group" as const, name })), ...ungrouped.map(serverNode)];
    }
    switch (node.kind) {
      case "group":
        return this.servers.filter((s) => s.group?.trim() === node.name).sort(byName).map(serverNode);
      case "server":
        if (this.core.connections.state(node.serverId) !== "connected") return [];
        return [
          { kind: "terminals", serverId: node.serverId },
          { kind: "files", serverId: node.serverId },
          { kind: "tunnels", serverId: node.serverId },
          { kind: "dashboard", serverId: node.serverId },
        ];
      case "terminals":
        return terminalRegistry.list(node.serverId).map((t) => ({ kind: "terminal" as const, serverId: node.serverId, termId: t.id }));
      default:
        return [];
    }
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    const C = vscode.TreeItemCollapsibleState;
    switch (node.kind) {
      case "locked": {
        const it = new vscode.TreeItem("Vault locked — click to unlock", C.None);
        it.iconPath = new vscode.ThemeIcon("lock");
        it.command = { command: "nanotunnel.vault.unlock", title: "Unlock" };
        it.contextValue = "locked";
        return it;
      }
      case "group": {
        const it = new vscode.TreeItem(node.name, C.Expanded);
        it.id = `group:${node.name}`;
        it.iconPath = new vscode.ThemeIcon("folder");
        it.contextValue = "group";
        return it;
      }
      case "server": {
        const s = node.server;
        const state = this.core.connections.state(s.id);
        const it = new vscode.TreeItem(s.name, state === "connected" ? C.Expanded : C.None);
        it.id = `server:${s.id}:${state === "connected" ? "c" : "d"}`;
        it.description = describeServer(s);
        it.iconPath = STATE_ICON[state];
        it.contextValue = `server.${state}`;
        const md = new vscode.MarkdownString(undefined, true);
        md.appendMarkdown(`**${escapeMd(s.name)}** — ${state}\n\n`);
        md.appendText(`${describeServer(s)}\nauth: ${s.auth}`);
        if (s.jumpVia) md.appendText(`\njump via: ${this.servers.find((x) => x.id === s.jumpVia)?.name ?? "?"}`);
        if (s.persistTerminals) md.appendText("\npersistent terminals");
        const err = this.errors.get(s.id);
        if (err && state === "error") md.appendText(`\n\n${err}`);
        it.tooltip = md;
        return it;
      }
      case "terminals": {
        const n = terminalRegistry.list(node.serverId).length;
        const it = new vscode.TreeItem("Terminals", n ? C.Expanded : C.None);
        it.id = `terminals:${node.serverId}`;
        it.description = n ? String(n) : "";
        it.iconPath = new vscode.ThemeIcon("terminal");
        it.contextValue = "terminals";
        it.tooltip = "Click for a new terminal";
        it.command = { command: "nanotunnel.terminal.new", title: "New terminal", arguments: [node.serverId] };
        return it;
      }
      case "terminal": {
        const t = terminalRegistry.get(node.termId);
        const it = new vscode.TreeItem(t?.name ?? "terminal", C.None);
        it.iconPath = new vscode.ThemeIcon(t?.session ? "debug-disconnect" : "terminal-bash");
        it.description = t?.session ? "persistent" : "";
        it.command = { command: "nanotunnel.terminal.focus", title: "Show", arguments: [node.termId] };
        it.contextValue = "terminal";
        return it;
      }
      case "files":
        return leaf("Files", "files", "nanotunnel.files.openFolder", node.serverId, "Open a remote folder (SFTP)");
      case "tunnels":
        return leaf("Tunnels", "plug", "nanotunnel.tunnels.show", node.serverId, "Port forwards for this server");
      case "dashboard":
        return leaf("Dashboard", "pulse", "nanotunnel.dashboard.open", node.serverId, "CPU, memory, disk and network");
    }
  }

  dispose(): void {
    this.subs.forEach((s) => s.dispose());
    this.emitter.dispose();
  }
}

function leaf(label: string, icon: string, command: string, serverId: string, tooltip: string): vscode.TreeItem {
  const it = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  it.id = `${label.toLowerCase()}:${serverId}`;
  it.iconPath = new vscode.ThemeIcon(icon);
  it.tooltip = tooltip;
  it.contextValue = label.toLowerCase();
  it.command = { command, title: label, arguments: [serverId] };
  return it;
}

const serverNode = (s: ServerProfile): TreeNode => ({ kind: "server", serverId: s.id, server: s });
const byName = (a: ServerProfile, b: ServerProfile) => a.name.localeCompare(b.name);
const escapeMd = (s: string) => s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, "\\$&");

/** Connect with progress; shows errors (host-key mismatches as a modal with no way to continue). */
export async function connectWithUi(core: Core, server: ServerProfile): Promise<boolean> {
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `nanoTunnel: connecting to ${server.name}…` },
      () => core.connections.connect(server.id),
    );
    return true;
  } catch (e) {
    if (e instanceof HostKeyMismatchError) {
      await vscode.window.showErrorMessage(`Host key changed for ${e.hostPort}`, { modal: true, detail: e.message });
    } else {
      void vscode.window.showErrorMessage(`nanoTunnel: ${errMsg(e)}`);
    }
    return false;
  }
}

export function register(core: Core): void {
  const provider = new ServersProvider(core);
  if (e2eApi) e2eApi.hooks.serversTree = provider as vscode.TreeDataProvider<unknown>; // TEST-ONLY (NANOTUNNEL_E2E=1)
  const view = vscode.window.createTreeView("nanotunnel.servers", { treeDataProvider: provider, showCollapseAll: true });
  core.context.subscriptions.push(provider, view);

  const cmd = (id: string, fn: (arg: unknown) => Promise<unknown> | unknown) =>
    core.context.subscriptions.push(
      vscode.commands.registerCommand(id, async (arg: unknown) => {
        try {
          await fn(arg);
        } catch (e) {
          core.log.error(`${id} failed`, e);
          void vscode.window.showErrorMessage(`nanoTunnel: ${errMsg(e)}`);
        }
      }),
    );

  cmd("nanotunnel.refresh", () => provider.refresh());
  cmd("nanotunnel.server.connect", async (arg) => {
    const s = await resolveServer(core, arg, "Connect to…");
    if (s) await connectWithUi(core, s);
  });
  cmd("nanotunnel.server.disconnect", async (arg) => {
    const id = serverIdOf(arg) ?? (await resolveServer(core, undefined, "Disconnect…"))?.id;
    if (id) await core.connections.disconnect(id);
  });
  cmd("nanotunnel.server.copyHost", async (arg) => {
    const s = await resolveServer(core, arg);
    if (!s) return;
    await vscode.env.clipboard.writeText(s.host);
    void vscode.window.setStatusBarMessage(`Copied ${s.host}`, 2500);
  });
  cmd("nanotunnel.server.duplicate", async (arg) => {
    const s = await resolveServer(core, arg, "Duplicate…");
    if (!s) return;
    const id = crypto.randomUUID();
    await core.vault.update((d) => {
      const names = new Set(d.servers.map((x) => x.name));
      let name = `${s.name} (copy)`;
      for (let i = 2; names.has(name); i++) name = `${s.name} (copy ${i})`;
      const copy: ServerProfile = structuredClone(s);
      copy.id = id;
      copy.name = name;
      copy.tunnels = copy.tunnels?.map((t) => ({ ...t, id: crypto.randomUUID(), autoStart: false }));
      d.servers.push(copy);
      if (d.secrets[s.id]) d.secrets[id] = { ...d.secrets[s.id] };
    });
    await vscode.commands.executeCommand("nanotunnel.server.edit", id);
  });
  cmd("nanotunnel.server.delete", async (arg) => {
    const s = await resolveServer(core, arg, "Delete…");
    if (!s) return;
    const d = await core.vault.read();
    const dependents = d.servers.filter((x) => x.jumpVia === s.id);
    const detail =
      "Its saved password/passphrase and tunnels are removed from the vault. Pinned host keys and vault keys are kept." +
      (dependents.length ? `\n\n${dependents.map((x) => x.name).join(", ")} use it as a jump host and will connect directly afterwards.` : "");
    const ok = await vscode.window.showWarningMessage(`Delete server "${s.name}"?`, { modal: true, detail }, "Delete");
    if (ok !== "Delete") return;
    await core.connections.disconnect(s.id).catch(() => undefined);
    await core.vault.update((v) => {
      v.servers = v.servers.filter((x) => x.id !== s.id);
      for (const x of v.servers) if (x.jumpVia === s.id) delete x.jumpVia;
      delete v.secrets[s.id];
    });
    core.log.info(`deleted server ${s.name}`);
  });
}
