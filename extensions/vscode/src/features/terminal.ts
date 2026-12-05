// SSH terminals: a Pseudoterminal over conn.shell (xterm-256color, resize), optional persistent
// sessions (nt-keeper -> tmux -> screen, see core/persist.ts), reconnect on key press after a drop,
// and the "nanoTunnel SSH" terminal profile.
import * as vscode from "vscode";
import { StringDecoder } from "node:string_decoder";
import type { ClientChannel } from "ssh2";
import type { Connection, Core, ServerProfile } from "../core/types";
import { attachCommand, LIST_COMMAND, nextSessionName, NO_TOOL_MSG, parseList, validName, type PersistInfo } from "../core/persist";
import { errMsg, resolveServer } from "../core/args";

export interface TermInfo {
  id: number;
  serverId: string;
  name: string;
  session?: string;
  terminal?: vscode.Terminal;
}

class Registry {
  private readonly items = new Map<number, TermInfo>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private seq = 0;
  add(info: Omit<TermInfo, "id">): TermInfo {
    const t = { ...info, id: ++this.seq };
    this.items.set(t.id, t);
    this.emitter.fire();
    return t;
  }
  update(): void {
    this.emitter.fire();
  }
  remove(id: number): void {
    if (this.items.delete(id)) this.emitter.fire();
  }
  get(id: number): TermInfo | undefined {
    return this.items.get(id);
  }
  byTerminal(t: vscode.Terminal): TermInfo | undefined {
    return [...this.items.values()].find((i) => i.terminal === t);
  }
  list(serverId: string): TermInfo[] {
    return [...this.items.values()].filter((t) => t.serverId === serverId);
  }
}

/** Open nanoTunnel terminals (the tree lists them under each server). */
export const terminalRegistry = new Registry();

const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";
const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");

type PtyState = "connecting" | "open" | "lost" | "ended" | "closed";

export interface SshPtyOptions {
  persistent: boolean;
  /** Persistent session to attach; chosen automatically (nt-N) when omitted. */
  session?: string;
}

export class SshPty implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  private readonly nameEmitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;
  readonly onDidChangeName = this.nameEmitter.event;
  private state: PtyState = "connecting";
  private channel: ClientChannel | undefined;
  private conn: Connection | undefined;
  private dims = { columns: 80, rows: 24 };
  readonly info: TermInfo;

  constructor(
    private readonly core: Core,
    private readonly server: ServerProfile,
    private readonly opts: SshPtyOptions,
  ) {
    this.info = terminalRegistry.add({ serverId: server.id, name: this.title(), session: opts.session });
  }

  private title(): string {
    return this.opts.persistent && this.opts.session ? `${this.server.name} [${this.opts.session}]` : this.server.name;
  }

  open(initial: vscode.TerminalDimensions | undefined): void {
    if (initial) this.dims = initial;
    void this.start();
  }

  /** state may change to "closed" while awaiting (close() is called by VS Code). */
  private isClosed(): boolean {
    return (this.state as PtyState) === "closed";
  }

  private out(s: string): void {
    this.writeEmitter.fire(s);
  }

  private async start(): Promise<void> {
    this.state = "connecting";
    this.out(`${DIM}Connecting to ${this.server.name} (${this.server.user}@${this.server.host})…${RESET}\r\n`);
    try {
      const conn = this.core.connections.get(this.server.id) ?? (await this.core.connections.connect(this.server.id));
      if (this.isClosed()) return;
      let command: string | undefined;
      if (this.opts.persistent) {
        if (!this.opts.session) {
          const info = await listSessions(conn);
          if (!info.tool) throw new Error(NO_TOOL_MSG);
          this.opts.session = nextSessionName(info.sessions.map((s) => s.name));
          this.info.session = this.opts.session;
          this.info.name = this.title();
          this.nameEmitter.fire(this.info.name);
          terminalRegistry.update();
        }
        command = attachCommand(this.opts.session, this.dims.columns, this.dims.rows);
      }
      const ch = await conn.shell({ cols: this.dims.columns, rows: this.dims.rows, term: "xterm-256color", command });
      if (this.isClosed()) {
        ch.close();
        return;
      }
      this.conn = conn;
      this.channel = ch;
      this.state = "open";
      const dec = new StringDecoder("utf8");
      const errDec = new StringDecoder("utf8");
      let exitCode: number | undefined;
      ch.on("data", (b: Buffer) => this.out(dec.write(b)));
      ch.stderr.on("data", (b: Buffer) => this.out(crlf(errDec.write(b))));
      ch.on("exit", (code: number | null) => (exitCode = code ?? undefined));
      ch.on("close", () => this.onChannelClosed(ch, conn, exitCode));
    } catch (e) {
      if (this.isClosed()) return;
      this.state = "lost";
      this.out(`\r\n${RED}${crlf(errMsg(e))}${RESET}\r\n${YELLOW}Press any key to retry, or close this terminal.${RESET}\r\n`);
    }
  }

  private onChannelClosed(ch: ClientChannel, conn: Connection, code: number | undefined): void {
    if (this.channel !== ch || this.state === "closed") return;
    this.channel = undefined;
    const alive = this.core.connections.get(this.server.id) === conn;
    if (!alive) {
      this.state = "lost";
      const how = this.opts.persistent ? "reattach the session" : "reconnect";
      this.out(`\r\n${YELLOW}[nanoTunnel] Connection to ${this.server.name} lost. Press any key to ${how}.${RESET}\r\n`);
      return;
    }
    if (this.opts.persistent && code === 127) {
      this.state = "ended";
      this.out(`\r\n${YELLOW}Press any key to close.${RESET}\r\n`);
      return;
    }
    this.state = "closed";
    this.closeEmitter.fire(code ?? 0);
  }

  handleInput(data: string): void {
    switch (this.state) {
      case "open":
        this.channel?.write(data);
        break;
      case "lost":
        void this.start();
        break;
      case "ended":
        this.state = "closed";
        this.closeEmitter.fire(0);
        break;
      default:
        break;
    }
  }

  setDimensions(d: vscode.TerminalDimensions): void {
    this.dims = d;
    try {
      this.channel?.setWindow(d.rows, d.columns, 0, 0);
    } catch {
      /* channel closing */
    }
  }

  close(): void {
    this.state = "closed";
    const ch = this.channel;
    this.channel = undefined;
    try {
      ch?.close();
    } catch {
      /* already closed */
    }
    terminalRegistry.remove(this.info.id);
    this.writeEmitter.dispose();
    this.nameEmitter.dispose();
  }
}

export async function listSessions(conn: Connection): Promise<PersistInfo> {
  const r = await conn.exec(LIST_COMMAND, { timeoutMs: 15_000 });
  return parseList(r.stdout);
}

function createTerminal(core: Core, server: ServerProfile, opts: SshPtyOptions): vscode.Terminal {
  const pty = new SshPty(core, server, opts);
  const term = vscode.window.createTerminal({ name: pty.info.name, pty, iconPath: new vscode.ThemeIcon("remote") });
  pty.info.terminal = term;
  term.show();
  return term;
}

function ago(unix?: number): string {
  if (!unix) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - unix));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

async function attachPersistent(core: Core, arg: unknown): Promise<void> {
  const server = await resolveServer(core, arg, "Attach a persistent session on…");
  if (!server) return;
  const conn = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `nanoTunnel: connecting to ${server.name}…` },
    async () => core.connections.get(server.id) ?? (await core.connections.connect(server.id)),
  );
  const info = await listSessions(conn);
  if (!info.tool) {
    void vscode.window.showErrorMessage(NO_TOOL_MSG);
    return;
  }
  const toolName = info.tool === "nanotunnel" ? "nt-keeper" : info.tool;
  type Item = vscode.QuickPickItem & { session?: string; create?: boolean };
  const items: Item[] = info.sessions.map((s) => ({
    label: `$(terminal) ${s.name}`,
    description: [
      s.attached ? `${s.attached} attached` : "detached",
      s.windows !== undefined ? `${s.windows} window${s.windows === 1 ? "" : "s"}` : "",
      s.activity ? `active ${ago(s.activity)}` : "",
    ]
      .filter(Boolean)
      .join(" · "),
    session: s.name,
  }));
  items.push({ label: "$(add) New persistent session…", create: true });
  const pick = await vscode.window.showQuickPick(items, {
    title: `Persistent sessions on ${server.name} (${toolName})`,
    placeHolder: info.sessions.length ? "Pick a session to attach" : "No sessions yet",
  });
  if (!pick) return;
  let session = pick.session;
  if (pick.create) {
    const suggested = nextSessionName(info.sessions.map((s) => s.name));
    session = await vscode.window.showInputBox({
      title: "New persistent session",
      value: suggested,
      prompt: "Letters, digits, _ . - (max 48, not starting with - or .)",
      validateInput: (v) =>
        !validName(v) ? "Invalid name." : info.sessions.some((s) => s.name === v) ? "A session with that name exists (pick it from the list to attach)." : undefined,
    });
    if (!session) return;
  }
  if (!session || !validName(session)) {
    void vscode.window.showErrorMessage(`nanoTunnel: session "${session}" has a name nanoTunnel cannot attach safely.`);
    return;
  }
  createTerminal(core, server, { persistent: true, session });
}

export function register(core: Core): void {
  const run = (fn: (arg: unknown) => Promise<unknown>) => async (arg: unknown) => {
    try {
      await fn(arg);
    } catch (e) {
      core.log.error("terminal command failed", e);
      void vscode.window.showErrorMessage(`nanoTunnel: ${errMsg(e)}`);
    }
  };
  core.context.subscriptions.push(
    vscode.commands.registerCommand(
      "nanotunnel.terminal.new",
      run(async (arg) => {
        const server = await resolveServer(core, arg, "Open a terminal on…");
        if (server) createTerminal(core, server, { persistent: !!server.persistTerminals });
      }),
    ),
    vscode.commands.registerCommand(
      "nanotunnel.terminal.newPlain",
      run(async (arg) => {
        const server = await resolveServer(core, arg, "Open a terminal on…");
        if (server) createTerminal(core, server, { persistent: false });
      }),
    ),
    vscode.commands.registerCommand("nanotunnel.terminal.attachPersistent", run((arg) => attachPersistent(core, arg))),
    vscode.commands.registerCommand("nanotunnel.terminal.focus", (arg: unknown) => {
      const id = arg && typeof arg === "object" ? (arg as { termId?: unknown }).termId : arg;
      if (typeof id === "number") terminalRegistry.get(id)?.terminal?.show();
    }),
    vscode.window.registerTerminalProfileProvider("nanotunnel.ssh", {
      provideTerminalProfile: async () => {
        try {
          const server = await resolveServer(core, undefined, "nanoTunnel SSH: pick a server");
          if (!server) return undefined;
          const pty = new SshPty(core, server, { persistent: !!server.persistTerminals });
          return new vscode.TerminalProfile({ name: pty.info.name, pty, iconPath: new vscode.ThemeIcon("remote") });
        } catch (e) {
          void vscode.window.showErrorMessage(`nanoTunnel: ${errMsg(e)}`);
          return undefined;
        }
      },
    }),
    // Terminals created by the profile provider: learn their vscode.Terminal for "focus".
    vscode.window.onDidOpenTerminal((t) => {
      const pty = (t.creationOptions as vscode.ExtensionTerminalOptions).pty;
      if (pty instanceof SshPty && !pty.info.terminal) {
        pty.info.terminal = t;
        terminalRegistry.update();
      }
    }),
    // The pty's close() removes its entry; this also covers terminals closed before open().
    vscode.window.onDidCloseTerminal((t) => {
      const info = terminalRegistry.byTerminal(t);
      if (info) terminalRegistry.remove(info.id);
    }),
  );
}
