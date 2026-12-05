// Command-argument helpers shared by features. Tree context menus pass the tree element, which
// carries `serverId`; programmatic callers pass a plain server id string.
import * as vscode from "vscode";
import type { Core, ServerProfile } from "./types";

export function serverIdOf(arg: unknown): string | undefined {
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object") {
    const o = arg as Record<string, unknown>;
    if (typeof o.serverId === "string") return o.serverId;
    const s = o.server as Record<string, unknown> | undefined;
    if (s && typeof s.id === "string") return s.id;
  }
  return undefined;
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function describeServer(s: ServerProfile): string {
  return `${s.user}@${s.host}${s.port !== 22 ? `:${s.port}` : ""}`;
}

/** Server from the argument, else a QuickPick. */
export async function resolveServer(core: Core, arg: unknown, placeHolder = "Pick a server"): Promise<ServerProfile | undefined> {
  const data = await core.vault.read();
  const id = serverIdOf(arg);
  if (id) {
    const s = data.servers.find((x) => x.id === id);
    if (!s) void vscode.window.showErrorMessage("nanoTunnel: that server no longer exists.");
    return s;
  }
  if (!data.servers.length) {
    const pick = await vscode.window.showInformationMessage("nanoTunnel: no servers saved yet.", "Add server");
    if (pick) await vscode.commands.executeCommand("nanotunnel.server.add");
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(
    data.servers.map((s) => ({
      label: s.name,
      description: describeServer(s),
      detail: s.group,
      server: s,
    })),
    { placeHolder, matchOnDescription: true },
  );
  return pick?.server;
}
