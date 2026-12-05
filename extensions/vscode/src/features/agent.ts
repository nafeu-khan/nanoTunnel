// In-process ssh-agent serving private keys from the vault (DESIGN.md rule 3: keys handed to
// Remote-SSH are never written to disk). It runs in the window that started the hand-off and
// lives as long as that window: VS Code runs this "ui" extension separately in every window,
// so the Remote-SSH window's ssh talks to the agent of the window that opened it.
//
// Runs only while a Remote-SSH hand-off is active, or when `nanotunnel.agent.keepRunning` is
// on. Stops when the vault locks, on `nanoTunnel: Stop SSH agent`, and on deactivate.
// Every signature is logged (key name, server, user); `nanotunnel.agent.confirmEachUse`
// asks before each one.
import * as vscode from "vscode";
import type { Core, VaultData, VaultKey } from "../core/types";
import { hostPortKey } from "../core/hostkeys";
import { agentSign, blobFromPublicLine, type Identity } from "./agentProtocol";
import { AgentServer, type SignContext } from "./agentServer";

export interface HandoffServer {
  id: string;
  name: string;
  alias: string;
}

export class NtAgent implements vscode.Disposable {
  private server: AgentServer | undefined;
  private starting: Promise<string> | undefined;
  /** Vault key ids the hand-offs of this window need. */
  private readonly keyIds = new Set<string>();
  private readonly handoffs = new Map<string, HandoffServer>();
  private readonly status: vscode.StatusBarItem;

  constructor(private readonly core: Core) {
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
    this.status.command = "nanotunnel.agent.status";
    this.status.text = "$(key) nanoTunnel agent";
  }

  get socketPath(): string | undefined {
    return this.server?.listening ? this.server.path : undefined;
  }

  get running(): boolean {
    return !!this.server?.listening;
  }

  get handoffCount(): number {
    return this.handoffs.size;
  }

  private keepRunning(): boolean {
    return vscode.workspace.getConfiguration("nanotunnel.agent").get<boolean>("keepRunning", false);
  }

  /** Starts serving `keyIds` for the hand-off of `servers`; returns the socket/pipe path. */
  async handoff(servers: HandoffServer[], keyIds: string[]): Promise<string> {
    for (const s of servers) this.handoffs.set(s.id, s);
    for (const k of keyIds) this.keyIds.add(k);
    return this.start();
  }

  async start(): Promise<string> {
    if (this.server?.listening) return this.server.path;
    if (this.starting) return this.starting;
    const srv = new AgentServer({
      identities: () => this.identities(),
      sign: (req) => this.sign(req),
      onError: (e) => this.core.log.warn(`agent: ${e instanceof Error ? e.message : String(e)}`),
    });
    this.starting = srv
      .listen()
      .then((p) => {
        this.server = srv;
        this.status.tooltip = `nanoTunnel ssh-agent is serving vault keys (${this.keepRunning() ? "all keys" : `${this.keyIds.size} key(s) for Remote-SSH`}). Click for details.`;
        this.status.show();
        this.core.log.info(`agent: listening (${process.platform === "win32" ? "named pipe" : "unix socket"} ${p})`);
        return p;
      })
      .finally(() => {
        this.starting = undefined;
      });
    return this.starting;
  }

  async stop(reason: string): Promise<void> {
    const srv = this.server;
    this.server = undefined;
    this.keyIds.clear();
    this.handoffs.clear();
    this.status.hide();
    if (srv) {
      await srv.close();
      this.core.log.info(`agent: stopped (${reason})`);
    }
  }

  dispose(): void {
    void this.stop("window closing");
    this.status.dispose();
  }

  /** Keys currently served: all vault keys with keepRunning, else the hand-off keys. */
  private served(d: VaultData): VaultKey[] {
    const all = this.keepRunning();
    return d.keys.filter((k) => all || this.keyIds.has(k.id));
  }

  private async readVault(): Promise<VaultData | undefined> {
    if (!this.core.vault.unlocked) {
      void this.stop("vault locked");
      return undefined;
    }
    return this.core.vault.read();
  }

  private async identities(): Promise<Identity[]> {
    const d = await this.readVault();
    if (!d) return [];
    const out: Identity[] = [];
    for (const k of this.served(d)) {
      const blob = blobFromPublicLine(k.publicKey);
      if (blob) out.push({ blob, comment: k.name });
      else this.core.log.warn(`agent: vault key "${k.name}" has no usable public key`);
    }
    return out;
  }

  /** "web (nanotunnel-1a2b3c4d)" from the host key the client bound, or the hand-off list. */
  private serverLabel(d: VaultData, key: VaultKey, hostKey?: Buffer): string {
    const describe = (ids: string[]) =>
      ids
        .map((id) => {
          const s = d.servers.find((x) => x.id === id);
          const alias = this.handoffs.get(id)?.alias;
          return s ? (alias ? `${s.name} (${alias})` : s.name) : undefined;
        })
        .filter((x): x is string => !!x);
    if (hostKey) {
      const b64 = hostKey.toString("base64");
      const endpoints = Object.entries(d.hostKeys)
        .filter(([, pins]) => pins.some((p) => p.key === b64))
        .map(([hp]) => hp.toLowerCase());
      const ids = d.servers.filter((s) => endpoints.includes(hostPortKey(s.host, s.port).toLowerCase())).map((s) => s.id);
      const names = describe(ids);
      if (names.length) return names.join(", ");
    }
    const users = d.servers.filter((s) => s.keyRef?.vaultKeyId === key.id && (this.keepRunning() || this.handoffs.has(s.id))).map((s) => s.id);
    const names = describe(users);
    return names.length ? `${names.join(" or ")} (server not confirmed by the client)` : "unknown server";
  }

  private async sign(req: SignContext): Promise<Buffer | undefined> {
    const d = await this.readVault();
    if (!d) return undefined;
    const key = this.served(d).find((k) => blobFromPublicLine(k.publicKey)?.equals(req.blob));
    if (!key) {
      this.core.log.warn("agent: sign request for a key this agent does not serve; refused");
      return undefined;
    }
    const where = this.serverLabel(d, key, req.hostKey);
    const who = req.user ? ` as "${req.user}"` : "";
    if (vscode.workspace.getConfiguration("nanotunnel.agent").get<boolean>("confirmEachUse", false)) {
      const ok = await vscode.window.showWarningMessage(
        `Allow the nanoTunnel agent to sign in with key "${key.name}"${who} to ${where}?`,
        { modal: true, detail: "An SSH client (for example Remote-SSH) asked the nanoTunnel agent to use this key. Refuse if you did not just connect somewhere." },
        "Allow",
      );
      if (ok !== "Allow") {
        this.core.log.info(`agent: refused signing with key "${key.name}"${who} for ${where} (not confirmed)`);
        return undefined;
      }
    }
    // Passphrase of an encrypted key: saved under one of the servers that use it.
    const candidates: (string | undefined)[] = [undefined];
    for (const s of d.servers) {
      const p = s.keyRef?.vaultKeyId === key.id ? d.secrets[s.id]?.passphrase : undefined;
      if (p && !candidates.includes(p)) candidates.push(p);
    }
    let lastErr: unknown;
    for (const pass of candidates) {
      try {
        const sig = agentSign(key.privateKey, pass, req.data, req.flags, req.blob);
        this.core.log.info(`agent: signed with key "${key.name}"${who} for ${where}`);
        return sig;
      } catch (e) {
        lastErr = e;
      }
    }
    this.core.log.warn(`agent: could not sign with key "${key.name}" for ${where}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
    return undefined;
  }

  async showStatus(): Promise<void> {
    if (!this.running) {
      void vscode.window.showInformationMessage("The nanoTunnel SSH agent is not running. It starts for a Remote-SSH hand-off, or always when 'nanotunnel.agent.keepRunning' is on.");
      return;
    }
    const servers = [...this.handoffs.values()].map((s) => s.alias).join(", ") || "none";
    const pick = await vscode.window.showInformationMessage(
      `nanoTunnel SSH agent is running in this window (${this.keepRunning() ? "serving all vault keys" : `hand-off for: ${servers}`}). It stops when this window closes or the vault locks.`,
      "Copy socket path",
      "Stop agent",
    );
    if (pick === "Copy socket path" && this.socketPath) await vscode.env.clipboard.writeText(this.socketPath);
    if (pick === "Stop agent") await this.confirmStop();
  }

  async confirmStop(): Promise<void> {
    if (!this.running) return;
    const ok = await vscode.window.showWarningMessage(
      "Stop the nanoTunnel SSH agent?",
      { modal: true, detail: "Remote-SSH windows opened from this window will not be able to reconnect with vault keys until you open them again from nanoTunnel." },
      "Stop",
    );
    if (ok === "Stop") await this.stop("stopped by the user");
  }
}

let instance: NtAgent | undefined;

/** The agent of this window (undefined before register()). */
export function getAgent(): NtAgent | undefined {
  return instance;
}

export function register(core: Core): void {
  const agent = new NtAgent(core);
  instance = agent;
  const ctx = core.context;
  ctx.subscriptions.push(
    agent,
    { dispose: () => (instance = undefined) },
    vscode.commands.registerCommand("nanotunnel.agent.status", () => agent.showStatus()),
    vscode.commands.registerCommand("nanotunnel.agent.stop", () => agent.confirmStop()),
  );
  if (core.vault.onDidLock) ctx.subscriptions.push(core.vault.onDidLock(() => void agent.stop("vault locked")));
  const syncKeepRunning = () => {
    if (!core.vault.unlocked) {
      if (agent.running) void agent.stop("vault locked");
      return;
    }
    const keep = vscode.workspace.getConfiguration("nanotunnel.agent").get<boolean>("keepRunning", false);
    if (keep && !agent.running) agent.start().catch((e) => core.log.error("agent: could not start", e));
    else if (!keep && agent.running && agent.handoffCount === 0) void agent.stop("keepRunning turned off");
  };
  ctx.subscriptions.push(
    core.vault.onDidChange(syncKeepRunning),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("nanotunnel.agent.keepRunning")) syncKeepRunning();
    }),
  );
  syncKeepRunning();
}
