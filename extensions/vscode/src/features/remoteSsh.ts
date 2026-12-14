// "Open folder in Remote-SSH": hands a vault server over to Microsoft's Remote-SSH extension.
//
// - Writes, under globalStorage/remote-ssh (dir 0700, files 0600), an ssh config with only the
//   servers being opened (plus their jump hosts), as `nanotunnel-<id8>`, pinned to a known_hosts
//   generated from the vault's host keys (StrictHostKeyChecking yes). No secrets: vault keys are
//   served by the in-process agent (agent.ts), key files on disk are referenced by path, and
//   password logins are left to Remote-SSH's own prompt.
// - Each window writes its own hosts/w-<pid>.conf (+ .known_hosts); the main ssh_config Includes
//   hosts/*.conf. The agent lives in the window that opened the host: VS Code runs this "ui"
//   extension once per window, and the Remote-SSH window's ssh connects to our socket.
// - Remote-SSH is pointed at the main file through `remote.SSH.configFile` (default, the main
//   file then Includes the user's previous config) or one `Include` line at the top of
//   ~/.ssh/config, each only after a modal agreement. "Restore Remote-SSH config" (and the
//   vscode:uninstall hook, scripts/uninstall.js) undoes it.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { describeServer, errMsg, resolveServer } from "../core/args";
import { hostPortKey } from "../core/hostkeys";
import type { Core, ServerProfile, VaultData } from "../core/types";
import { getAgent, type HandoffServer } from "./agent";
import { setupKeyLogin } from "./keySetup";
import { blobFromPublicLine } from "./agentProtocol";
import { handoffAlias, handoffBlock, knownHostsLines, mainConfig, type HandoffHost } from "./sshConfig";

export const REMOTE_SSH_ID = "ms-vscode-remote.remote-ssh";
const INSTALL = "Install Remote-SSH";
const FALLBACK = "Open with nanoTunnel files";

interface Previous {
  mode: "configFile" | "include";
  /** remote.SSH.configFile (global) before we changed it; null = unset. */
  configFile: string | null;
}

export class Handoff {
  readonly dir: string;
  readonly mainFile: string;
  readonly hostsDir: string;
  readonly keysDir: string;
  readonly prevFile: string;
  readonly windowConf: string;
  readonly windowKnownHosts: string;
  /** Servers opened from this window (the window file is rewritten with all of them). */
  private readonly opened = new Set<string>();

  constructor(private readonly core: Core) {
    this.dir = path.join(core.context.globalStorageUri.fsPath, "remote-ssh");
    this.mainFile = path.join(this.dir, "ssh_config");
    this.hostsDir = path.join(this.dir, "hosts");
    this.keysDir = path.join(this.dir, "keys");
    this.prevFile = path.join(this.dir, "previous.json");
    this.windowConf = path.join(this.hostsDir, `w-${process.pid}.conf`);
    this.windowKnownHosts = path.join(this.hostsDir, `w-${process.pid}.known_hosts`);
  }

  // ---------------------------------------------------------------- files

  private mkdirPrivate(d: string): void {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") fs.chmodSync(d, 0o700);
  }

  /** Atomic write, owner-only. */
  private writePrivate(file: string, text: string): void {
    // The first write on a fresh install happens before anything else created the folder.
    this.mkdirPrivate(path.dirname(file));
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  readPrevious(): Previous | undefined {
    try {
      const v = JSON.parse(fs.readFileSync(this.prevFile, "utf8")) as Previous;
      return v.mode === "configFile" || v.mode === "include" ? v : undefined;
    } catch {
      return undefined;
    }
  }

  private userSshConfig(): string {
    return path.join(os.homedir(), ".ssh", "config");
  }

  /** Window files of windows that are gone (crash, kill) are removed. */
  private cleanStale(): void {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.hostsDir);
    } catch {
      return;
    }
    for (const n of names) {
      const m = /^w-(\d+)\./.exec(n);
      if (!m || Number(m[1]) === process.pid) continue;
      let alive = true;
      try {
        process.kill(Number(m[1]), 0);
      } catch (e) {
        alive = (e as NodeJS.ErrnoException).code === "EPERM";
      }
      if (!alive) fs.rmSync(path.join(this.hostsDir, n), { force: true });
    }
  }

  removeWindowFiles(): void {
    for (const f of [this.windowConf, this.windowKnownHosts]) fs.rmSync(f, { force: true });
  }

  // ---------------------------------------------------------------- Remote-SSH wiring

  private includeLine(): string {
    return `Include "${this.mainFile.replace(/\\/g, "/")}"`;
  }

  private hasIncludeLine(): boolean {
    try {
      return fs.readFileSync(this.userSshConfig(), "utf8").split(/\r?\n/).some((l) => l.trim() === this.includeLine());
    } catch {
      return false;
    }
  }

  /** Makes Remote-SSH read our main file, asking first. False if the user declined. */
  async ensureWired(): Promise<boolean> {
    const prev = this.readPrevious();
    const cfg = vscode.workspace.getConfiguration("remote.SSH");
    const info = cfg.inspect<string>("configFile");
    if (prev?.mode === "configFile" && info?.globalValue === this.mainFile) {
      this.writeMain(prev);
      return this.checkWorkspaceOverride(info);
    }
    if (prev?.mode === "include" && this.hasIncludeLine()) {
      this.writeMain(prev);
      return true;
    }
    const useFile = "Use nanoTunnel config file";
    const useInclude = "Add one Include line to ~/.ssh/config";
    const pick = await vscode.window.showWarningMessage(
      "nanoTunnel will point Remote-SSH at its own config file",
      {
        modal: true,
        detail:
          `nanoTunnel sets "remote.SSH.configFile" to ${this.mainFile}. That file holds only the hosts you open from nanoTunnel ` +
          `(no passwords or keys) and Includes your current ssh config, so your own hosts keep working. ` +
          `Your previous value is restored when you choose "nanoTunnel: Restore Remote-SSH config" or uninstall the extension.\n\n` +
          `Alternative: leave the setting alone and add one line, ${this.includeLine()}, at the top of ~/.ssh/config.`,
      },
      useFile,
      useInclude,
    );
    if (pick === useFile) {
      const p: Previous = { mode: "configFile", configFile: prev?.mode === "configFile" ? prev.configFile : (info?.globalValue ?? null) };
      if (p.configFile === this.mainFile) p.configFile = null;
      this.writePrivate(this.prevFile, JSON.stringify(p));
      this.writeMain(p);
      await cfg.update("configFile", this.mainFile, vscode.ConfigurationTarget.Global);
      this.core.log.info(`remote-ssh: remote.SSH.configFile set to the nanoTunnel config (previous value saved)`);
      return this.checkWorkspaceOverride(info);
    }
    if (pick === useInclude) {
      const p: Previous = { mode: "include", configFile: null };
      this.writePrivate(this.prevFile, JSON.stringify(p));
      this.writeMain(p);
      this.addIncludeLine();
      this.core.log.info("remote-ssh: added an Include line to ~/.ssh/config");
      return true;
    }
    return false;
  }

  private checkWorkspaceOverride(info: { workspaceValue?: string; workspaceFolderValue?: string } | undefined): boolean {
    if (info?.workspaceValue || info?.workspaceFolderValue) {
      void vscode.window.showWarningMessage(
        `nanoTunnel: this workspace sets its own "remote.SSH.configFile", which overrides the nanoTunnel config. Open the folder from a window without that workspace setting.`,
      );
      return false;
    }
    return true;
  }

  /** The main file. In configFile mode it ends by Including the user's previous config. */
  private writeMain(p: Previous): void {
    this.mkdirPrivate(this.dir);
    this.mkdirPrivate(this.hostsDir);
    const glob = path.join(this.hostsDir, "*.conf");
    const user = p.mode === "configFile" ? (p.configFile ?? this.userSshConfig()) : undefined;
    this.writePrivate(this.mainFile, mainConfig(glob, user && path.resolve(user.replace(/^~(?=$|[\\/])/, os.homedir())) !== this.mainFile ? user : undefined));
  }

  private addIncludeLine(): void {
    const file = this.userSshConfig();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    let text = "";
    let mode = 0o600;
    try {
      text = fs.readFileSync(file, "utf8");
      mode = fs.statSync(file).mode & 0o777;
    } catch {
      /* new file */
    }
    // At the top: an Include after a Host line would only apply inside that Host block.
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    this.writeKeepingMode(file, `${this.includeLine()}${eol}${text}`, mode);
  }

  private writeKeepingMode(file: string, text: string, mode: number): void {
    const tmp = `${file}.nanotunnel.tmp`;
    fs.writeFileSync(tmp, text, { mode });
    fs.renameSync(tmp, file);
  }

  /** Undo: restore remote.SSH.configFile / remove the Include line. */
  async restore(): Promise<void> {
    const prev = this.readPrevious();
    const cfg = vscode.workspace.getConfiguration("remote.SSH");
    let changed = false;
    if (cfg.inspect<string>("configFile")?.globalValue === this.mainFile) {
      await cfg.update("configFile", prev?.mode === "configFile" && prev.configFile ? prev.configFile : undefined, vscode.ConfigurationTarget.Global);
      changed = true;
    }
    if (this.hasIncludeLine()) {
      const file = this.userSshConfig();
      const text = fs.readFileSync(file, "utf8");
      const mode = fs.statSync(file).mode & 0o777;
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      this.writeKeepingMode(file, text.split(/\r?\n/).filter((l) => l.trim() !== this.includeLine()).join(eol), mode);
      changed = true;
    }
    fs.rmSync(this.prevFile, { force: true });
    void vscode.window.showInformationMessage(
      changed ? "nanoTunnel: Remote-SSH uses your own ssh config again." : "nanoTunnel: Remote-SSH was not using the nanoTunnel config; nothing to restore.",
    );
    this.core.log.info(`remote-ssh: restore (${changed ? "restored" : "nothing to do"})`);
  }

  // ---------------------------------------------------------------- hand-off

  /** Target + jump chain (target first). Throws on a loop or a missing jump host. */
  chain(d: VaultData, target: ServerProfile): ServerProfile[] {
    const out: ServerProfile[] = [];
    let cur: ServerProfile | undefined = target;
    while (cur) {
      if (out.some((s) => s.id === cur!.id)) throw new Error(`jump host loop at "${cur.name}"`);
      out.push(cur);
      if (!cur.jumpVia) break;
      const next: ServerProfile | undefined = d.servers.find((s) => s.id === cur!.jumpVia);
      if (!next) throw new Error(`the jump host of "${cur.name}" no longer exists`);
      cur = next;
    }
    return out;
  }

  private pins(d: VaultData, s: ServerProfile) {
    return d.hostKeys[hostPortKey(s.host, s.port)] ?? [];
  }

  /** Rewrites this window's host file + known_hosts for every server opened from it. */
  async writeWindowFiles(d: VaultData, agentPath: string | undefined): Promise<void> {
    this.mkdirPrivate(this.hostsDir);
    this.cleanStale();
    const blocks: string[] = [];
    const known: { host: string; port: number; type: string; key: string }[] = [];
    const done = new Set<string>();
    for (const id of this.opened) {
      const target = d.servers.find((s) => s.id === id);
      if (!target) continue;
      for (const s of this.chain(d, target)) {
        if (done.has(s.id)) continue;
        done.add(s.id);
        for (const p of this.pins(d, s)) known.push({ host: s.host, port: s.port, type: p.type, key: p.key });
        const h: HandoffHost = {
          alias: handoffAlias(s.id),
          host: s.host,
          port: s.port,
          user: s.user,
          jumpAlias: s.jumpVia ? handoffAlias(s.jumpVia) : undefined,
          identitiesOnly: false,
          knownHostsFile: this.windowKnownHosts,
          comment: `${s.name} (${describeServer(s)})`,
        };
        if (s.auth === "key" && s.keyRef?.vaultKeyId) {
          const key = d.keys.find((k) => k.id === s.keyRef!.vaultKeyId);
          if (!key || !blobFromPublicLine(key.publicKey)) throw new Error(`the vault key of "${s.name}" is missing`);
          if (!agentPath) throw new Error("the nanoTunnel agent is not running");
          this.mkdirPrivate(this.keysDir);
          const pub = path.join(this.keysDir, `${key.id.replace(/[^A-Za-z0-9_-]/g, "_")}.pub`);
          this.writePrivate(pub, key.publicKey.trim() + "\n"); // public half only: selects the agent key
          h.identityAgent = process.platform === "win32" ? agentPath.replace(/\\/g, "/") : agentPath;
          h.identityFile = pub;
          h.identitiesOnly = true;
        } else if (s.auth === "key" && s.keyRef?.path) {
          h.identityFile = s.keyRef.path.replace(/^~(?=$|[\\/])/, os.homedir());
          h.identitiesOnly = true;
        }
        blocks.push(handoffBlock(h));
      }
    }
    this.writePrivate(this.windowKnownHosts, knownHostsLines(known));
    this.writePrivate(this.windowConf, `# nanoTunnel window ${process.pid}\n\n${blocks.join("\n")}`);
  }

  async open(arg?: unknown, pathArg?: unknown): Promise<void> {
    const server = await resolveServer(this.core, arg, "Open which server in Remote-SSH?");
    if (!server) return;
    if (!vscode.extensions.getExtension(REMOTE_SSH_ID)) {
      const pick = await vscode.window.showInformationMessage(
        `Opening "${server.name}" in Remote-SSH needs Microsoft's Remote-SSH extension (${REMOTE_SSH_ID}). Install it, or browse the server's files with nanoTunnel instead (works everywhere, including VSCodium and Cursor).`,
        INSTALL,
        FALLBACK,
      );
      if (pick === FALLBACK) {
        await vscode.commands.executeCommand("nanotunnel.files.openFolder", server.id, typeof pathArg === "string" ? pathArg : undefined);
        return;
      }
      if (pick !== INSTALL) return;
      try {
        await vscode.commands.executeCommand("workbench.extensions.installExtension", REMOTE_SSH_ID);
      } catch (e) {
        void vscode.window.showErrorMessage(`nanoTunnel: could not install Remote-SSH (${errMsg(e)}). On VSCodium/Cursor use "${FALLBACK}".`);
        return;
      }
      if (!vscode.extensions.getExtension(REMOTE_SSH_ID)) {
        void vscode.window.showInformationMessage("Remote-SSH is installed. Run \"Open folder in Remote-SSH\" again (a window reload may be needed).");
        return;
      }
    }

    let d = await this.core.vault.read();
    let chain = this.chain(d, server);

    const pw = chain.filter((s) => s.auth === "password");
    if (pw.length) {
      const setUp = "Set up key login (recommended)";
      const ok = await vscode.window.showWarningMessage(
        `Remote-SSH would ask for the password of ${pw.map((s) => `"${s.name}"`).join(", ")} on every connect`,
        {
          modal: true,
          detail:
            "nanoTunnel never hands passwords to other programs (they would have to be written to disk or passed on). " +
            "Instead it can set up key login once: it creates a key in your vault and adds its public half to ~/.ssh/authorized_keys on the server, using the password one last time. " +
            "Then Remote-SSH logs in through the nanoTunnel agent and never asks.",
        },
        setUp,
        "Continue with password",
      );
      if (ok === setUp) {
        for (const s of pw) if (!(await setupKeyLogin(this.core, s, false))) return;
        d = await this.core.vault.read();
        chain = this.chain(d, server);
      } else if (ok !== "Continue with password") return;
    }

    const unpinned = chain.filter((s) => this.pins(d, s).length === 0);
    if (unpinned.length) {
      const ok = await vscode.window.showWarningMessage(
        `Verify the host key of ${unpinned.map((s) => `"${s.name}"`).join(", ")} first`,
        { modal: true, detail: "Remote-SSH is started with StrictHostKeyChecking=yes and only the host keys pinned in your vault. nanoTunnel will connect once now so you can check and pin the key." },
        "Connect and verify",
      );
      if (ok !== "Connect and verify") return;
      await this.core.connections.connect(server.id);
      d = await this.core.vault.read();
      chain = this.chain(d, server);
      const still = chain.filter((s) => this.pins(d, s).length === 0);
      if (still.length) throw new Error(`no pinned host key for ${still.map((s) => s.name).join(", ")}`);
    }

    let folder = typeof pathArg === "string" && pathArg ? pathArg : server.defaultPath;
    const home = server.user === "root" ? "/root" : `/home/${server.user}`;
    if (!folder) {
      folder = await vscode.window.showInputBox({
        title: `Folder on ${server.name} to open in Remote-SSH`,
        value: home,
        validateInput: (v) => (v.startsWith("/") || v.startsWith("~") ? undefined : "An absolute path, like /home/me/project"),
      });
      if (!folder) return;
    }
    folder = folder.replace(/^~(?=$|\/)/, home);
    if (!folder.startsWith("/")) folder = `/${folder}`;

    if (!(await this.ensureWired())) return;

    const vaultKeyIds = chain.filter((s) => s.auth === "key" && s.keyRef?.vaultKeyId).map((s) => s.keyRef!.vaultKeyId!);
    let agentPath: string | undefined;
    if (vaultKeyIds.length) {
      const agent = getAgent();
      if (!agent) throw new Error("the nanoTunnel agent is not available");
      const hs: HandoffServer[] = chain.map((s) => ({ id: s.id, name: s.name, alias: handoffAlias(s.id) }));
      agentPath = await agent.handoff(hs, vaultKeyIds);
    }
    this.opened.add(server.id);
    await this.writeWindowFiles(d, agentPath);

    const alias = handoffAlias(server.id);
    this.core.log.info(`remote-ssh: opening ${alias} (${server.name}) at ${folder}${agentPath ? " with the nanoTunnel agent" : ""}`);
    const uri = vscode.Uri.from({ scheme: "vscode-remote", authority: `ssh-remote+${alias}`, path: folder });
    await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: true });
    if (agentPath) {
      void vscode.window
        .showInformationMessage(
          `"${server.name}" opened in a new Remote-SSH window. Its vault key is served by the nanoTunnel agent in THIS window: keep this window open (and the vault unlocked) while you work there, or Remote-SSH cannot reconnect.`,
          "Agent status",
        )
        .then((p) => p && vscode.commands.executeCommand("nanotunnel.agent.status"));
    }
  }
}

/** In a window opened by a hand-off: explain where its keys come from. */
function noticeInHandoffWindow(): void {
  const ours = (vscode.workspace.workspaceFolders ?? []).find((f) => f.uri.scheme === "vscode-remote" && f.uri.authority.startsWith("ssh-remote+nanotunnel-"));
  if (!ours) return;
  void vscode.window.showInformationMessage(
    "This Remote-SSH window was opened by nanoTunnel. Vault keys are served by the nanoTunnel agent of the window you opened it from: keep that window open and its vault unlocked, or reconnects will fail. Passwords are asked by Remote-SSH; nanoTunnel never hands them over.",
  );
}

export function register(core: Core): void {
  const h = new Handoff(core);
  const run = (fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (e) {
      core.log.error("remote-ssh", e);
      void vscode.window.showErrorMessage(`nanoTunnel: ${errMsg(e)}`);
    }
  };
  core.context.subscriptions.push(
    vscode.commands.registerCommand("nanotunnel.remoteSsh.openFolder", (a?: unknown, p?: unknown) => run(() => h.open(a, p))()),
    vscode.commands.registerCommand("nanotunnel.remoteSsh.restoreConfig", run(() => h.restore())),
    { dispose: () => h.removeWindowFiles() },
  );
  noticeInHandoffWindow();
}
