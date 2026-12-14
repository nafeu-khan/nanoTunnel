// ConnectionManager: one ssh2 Client per server, jump hosts via forwardOut + sock, host key
// pinning, vault/prompted auth, cached SFTP. No background work except SSH keepalive; reconnecting
// happens only when a feature calls connect() again.
import * as vscode from "vscode";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Duplex } from "node:stream";
import { Client, utils as sshUtils, type ClientChannel, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { Connection, ConnectionManager, ConnState, Logger, ServerProfile, Vault, VaultData } from "./types";
import { hostPortKey, verifyHostKey, HostKeyMismatchError, type HostKeyPrompt } from "./hostkeys";
import type { AuthPrompts, SecretAnswer } from "./prompts";

/** ssh2 defaults minus legacy algorithms (no ssh-dss / ssh-rsa SHA-1 signatures, no SHA-1 KEX/MAC, no CBC). */
export const ALGORITHMS = {
  kex: { remove: [/sha1$/, /group1-/] },
  serverHostKey: { remove: ["ssh-dss", "ssh-rsa"] },
  cipher: { remove: [/-cbc$/, /arcfour/, /^aes(128|256)-gcm$/] },
  hmac: { remove: [/sha1/, /md5/, /ripemd/, /-96$/] },
} as unknown as NonNullable<ConnectConfig["algorithms"]>;

const KEEPALIVE_MS = 30_000;
const KEEPALIVE_MAX = 3;
const READY_TIMEOUT_MS = 20_000;
const EXEC_MAX_BYTES = 8 * 1024 * 1024;

export interface ConnectionManagerDeps {
  vault: Vault;
  log: Logger;
  hostKeyPrompt: HostKeyPrompt;
  auth: AuthPrompts;
  /** Overrides for tests. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export class ConnectionError extends Error {
  constructor(msg: string, readonly authFailure = false) {
    super(msg);
    this.name = "ConnectionError";
  }
}

export function expandHome(p: string): string {
  return p === "~" ? os.homedir() : p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(2)) : p;
}

/** SSH agent socket/pipe: SSH_AUTH_SOCK, else on Windows the OpenSSH pipe or Pageant. */
export function agentPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (env.SSH_AUTH_SOCK) return env.SSH_AUTH_SOCK;
  if (platform === "win32") {
    const pipe = "\\\\.\\pipe\\openssh-ssh-agent";
    try {
      if (fs.existsSync(pipe)) return pipe;
    } catch {
      /* fall through */
    }
    return "pageant";
  }
  return undefined;
}

function friendly(err: unknown, s: ServerProfile): string {
  const e = err as NodeJS.ErrnoException & { level?: string };
  const msg = e?.message ?? String(err);
  const at = `${s.host}:${s.port}`;
  switch (e?.code) {
    case "ECONNREFUSED":
      return `Connection refused by ${at} (is SSH running on that port?)`;
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `Host not found: ${s.host}`;
    case "ETIMEDOUT":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return `Cannot reach ${at} (${e.code})`;
  }
  if (/All configured authentication methods failed/i.test(msg)) return `Authentication failed for ${s.user}@${s.host}`;
  if (/Timed out while waiting for handshake/i.test(msg)) return `Timed out connecting to ${at}`;
  if (/no matching|handshake failed/i.test(msg)) {
    return `Could not agree on secure algorithms with ${at} (legacy SHA-1/CBC/DSA algorithms are disabled): ${msg}`;
  }
  return msg;
}

class ConnImpl implements Connection {
  private sftpP: Promise<SFTPWrapper> | undefined;
  constructor(
    readonly server: ServerProfile,
    readonly client: Client,
  ) {}

  sftp(): Promise<SFTPWrapper> {
    this.sftpP ??= new Promise<SFTPWrapper>((resolve, reject) => {
      this.client.sftp((err, sftp) => {
        if (err) {
          this.sftpP = undefined;
          reject(
            new ConnectionError(
              `Server "${this.server.name}" has no SFTP: the SFTP subsystem could not be started (${err.message}). ` +
                "Enable \"Subsystem sftp\" in the server's sshd_config to browse files.",
            ),
          );
          return;
        }
        sftp.on("close", () => (this.sftpP = undefined));
        resolve(sftp);
      });
    });
    return this.sftpP;
  }

  exec(cmd: string, opts?: { timeoutMs?: number }): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      this.client.exec(cmd, (err, ch) => {
        if (err) return reject(err);
        const out: Buffer[] = [];
        const errb: Buffer[] = [];
        let size = 0;
        let code: number | null = null;
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            ch.signal("KILL");
          } catch {
            /* ignore */
          }
          ch.close();
          reject(new ConnectionError(`Command timed out after ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
        const add = (list: Buffer[], b: Buffer) => {
          size += b.length;
          if (size <= EXEC_MAX_BYTES) list.push(b);
        };
        ch.on("data", (b: Buffer) => add(out, b));
        ch.stderr.on("data", (b: Buffer) => add(errb, b));
        ch.on("exit", (c: number | null) => (code = c));
        ch.on("close", () => {
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(errb).toString("utf8") });
        });
      });
    });
  }

  shell(opts: { cols: number; rows: number; term?: string; command?: string }): Promise<ClientChannel> {
    const pty = { cols: Math.max(2, opts.cols), rows: Math.max(2, opts.rows), term: opts.term ?? "xterm-256color" };
    return new Promise((resolve, reject) => {
      const cb = (err: Error | undefined, ch: ClientChannel) => (err ? reject(err) : resolve(ch));
      if (opts.command) this.client.exec(opts.command, { pty }, cb);
      else this.client.shell(pty, cb);
    });
  }
}

interface Creds {
  config: Partial<ConnectConfig>;
  password?: string;
  /** Prompted secrets to store after a successful login. */
  remember?: { password?: string; passphrase?: string };
  /** Secret came from the vault: on auth failure we may ask again. */
  fromVault: boolean;
  promptable: boolean;
}

export class ConnectionManagerImpl implements ConnectionManager, vscode.Disposable {
  private readonly conns = new Map<string, ConnImpl>();
  private readonly pending = new Map<string, Promise<ConnImpl>>();
  private readonly states = new Map<string, ConnState>();
  private readonly userClosing = new Set<string>();
  private readonly emitter = new vscode.EventEmitter<{ serverId: string; state: ConnState; error?: string }>();
  readonly onDidChangeState = this.emitter.event;

  constructor(private readonly deps: ConnectionManagerDeps) {}

  state(serverId: string): ConnState {
    return this.states.get(serverId) ?? "disconnected";
  }

  get(serverId: string): Connection | undefined {
    return this.conns.get(serverId);
  }

  private setState(serverId: string, state: ConnState, error?: string): void {
    this.states.set(serverId, state);
    this.emitter.fire({ serverId, state, error });
  }

  connect(serverId: string): Promise<Connection> {
    return this.connectChain(serverId, []);
  }

  private connectChain(serverId: string, chain: string[]): Promise<ConnImpl> {
    const live = this.conns.get(serverId);
    if (live) return Promise.resolve(live);
    if (chain.includes(serverId)) return Promise.reject(new ConnectionError("Jump host loop: a server cannot (indirectly) jump through itself."));
    let p = this.pending.get(serverId);
    if (!p) {
      p = this.doConnect(serverId, [...chain, serverId]).finally(() => this.pending.delete(serverId));
      this.pending.set(serverId, p);
    }
    return p;
  }

  private async doConnect(serverId: string, chain: string[]): Promise<ConnImpl> {
    const data = await this.deps.vault.read();
    const server = data.servers.find((s) => s.id === serverId);
    if (!server) throw new ConnectionError(`Unknown server id ${serverId}`);
    this.setState(serverId, "connecting");
    try {
      let jump: ConnImpl | undefined;
      if (server.jumpVia) {
        if (!data.servers.some((s) => s.id === server.jumpVia)) throw new ConnectionError(`Jump host of "${server.name}" no longer exists.`);
        jump = await this.connectChain(server.jumpVia, chain);
      }
      let retry = false;
      for (let attempt = 0; ; attempt++) {
        const creds = await this.resolveCreds(server, data, retry);
        try {
          const sock = jump ? await this.forward(jump, server) : undefined;
          const client = await this.handshake(server, creds, sock, jump ? `via ${jump.server.name}` : undefined);
          if (creds.remember && (creds.remember.password || creds.remember.passphrase)) {
            const rem = creds.remember;
            await this.deps.vault.update((d) => {
              const sec = (d.secrets[serverId] ??= {});
              if (rem.password) sec.password = rem.password;
              if (rem.passphrase) sec.passphrase = rem.passphrase;
            });
          }
          const conn = new ConnImpl(server, client);
          this.conns.set(serverId, conn);
          this.watch(serverId, client);
          this.deps.log.info(`connected to ${server.name} (${server.user}@${hostPortKey(server.host, server.port)}${jump ? ` via ${jump.server.name}` : ""})`);
          this.setState(serverId, "connected");
          return conn;
        } catch (e) {
          if (e instanceof ConnectionError && e.authFailure && creds.promptable && attempt < 2) {
            retry = true;
            continue;
          }
          throw e;
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.deps.log.error(`connect ${server.name} failed`, msg);
      this.setState(serverId, "error", msg);
      throw e;
    }
  }

  private watch(serverId: string, client: Client): void {
    let lastErr: string | undefined;
    client.on("error", (e: Error) => (lastErr = e.message));
    client.on("close", () => {
      if (this.conns.get(serverId)?.client !== client) return;
      this.conns.delete(serverId);
      const byUser = this.userClosing.delete(serverId);
      if (byUser) {
        this.deps.log.info(`disconnected from ${serverId}`);
        this.setState(serverId, "disconnected");
      } else {
        const err = lastErr ? `Connection lost: ${lastErr}` : "Connection closed by the server";
        this.deps.log.warn(`${serverId}: ${err}`);
        this.setState(serverId, "error", err);
      }
    });
  }

  private forward(jump: ConnImpl, target: ServerProfile): Promise<Duplex> {
    return new Promise((resolve, reject) =>
      jump.client.forwardOut("127.0.0.1", 0, target.host, target.port, (err, ch) =>
        err
          ? reject(new ConnectionError(`Jump host "${jump.server.name}" could not open a channel to ${target.host}:${target.port}: ${err.message}`))
          : resolve(ch),
      ),
    );
  }

  private async resolveCreds(server: ServerProfile, data: VaultData, retry: boolean): Promise<Creds> {
    const secret = data.secrets[server.id] ?? {};
    const config: Partial<ConnectConfig> = {};
    const remember: Creds["remember"] = {};
    const take = (a: SecretAnswer | undefined, what: string): string => {
      if (!a) throw new ConnectionError(`Connection to "${server.name}" cancelled (no ${what} given).`);
      return a.secret;
    };
    if (server.auth === "password") {
      let password = retry ? undefined : secret.password;
      const fromVault = !!password;
      if (!password) {
        const a = await this.deps.auth.password(server, { retry });
        password = take(a, "password");
        if (a?.remember) remember.password = password;
      }
      config.password = password;
      return { config, password, remember, fromVault, promptable: true };
    }
    if (server.auth === "key") {
      const { key, label } = await this.loadKey(server, data);
      const probe = sshUtils.parseKey(key);
      let passphrase: string | undefined;
      let fromVault = false;
      if (probe instanceof Error) {
        if (!/passphrase|encrypted/i.test(probe.message)) throw new ConnectionError(`Cannot read private key ${label}: ${probe.message}`);
        passphrase = retry ? undefined : secret.passphrase;
        fromVault = !!passphrase;
        for (let i = 0; ; i++) {
          if (!passphrase) {
            const a = await this.deps.auth.passphrase(server, label, { retry: retry || i > 0 });
            passphrase = take(a, "key passphrase");
            if (a?.remember) remember.passphrase = passphrase;
            else delete remember.passphrase;
          }
          if (!(sshUtils.parseKey(key, passphrase) instanceof Error)) break;
          if (i >= 2) throw new ConnectionError(`Wrong passphrase for key ${label}.`);
          passphrase = undefined;
          fromVault = false;
        }
      }
      config.privateKey = key;
      if (passphrase) config.passphrase = passphrase;
      return { config, remember, fromVault, promptable: false };
    }
    const agent = agentPath(this.deps.env, this.deps.platform);
    if (!agent) throw new ConnectionError("No SSH agent found: SSH_AUTH_SOCK is not set. Start ssh-agent (and ssh-add your key) or pick another auth method.");
    config.agent = agent;
    return { config, remember, fromVault: false, promptable: false };
  }

  private async loadKey(server: ServerProfile, data: VaultData): Promise<{ key: Buffer; label: string }> {
    const ref = server.keyRef;
    if (ref?.vaultKeyId) {
      const k = data.keys.find((x) => x.id === ref.vaultKeyId);
      if (!k) throw new ConnectionError(`The vault key used by "${server.name}" was deleted. Edit the server and pick another key.`);
      return { key: Buffer.from(k.privateKey, "utf8"), label: `"${k.name}" (vault)` };
    }
    if (ref?.path) {
      const p = expandHome(ref.path);
      try {
        return { key: await fs.promises.readFile(p), label: ref.path };
      } catch (e) {
        throw new ConnectionError(`Cannot read key file ${ref.path}: ${(e as Error).message}`);
      }
    }
    throw new ConnectionError(`Server "${server.name}" uses key auth but no key is selected.`);
  }

  private handshake(server: ServerProfile, creds: Creds, sock: Duplex | undefined, role?: string): Promise<Client> {
    const client = new Client();
    const hp = hostPortKey(server.host, server.port);
    let hostKeyError: Error | undefined;
    let kbdUsedPassword = false;
    return new Promise<Client>((resolve, reject) => {
      let done = false;
      const fail = (e: Error) => {
        if (done) return;
        done = true;
        client.end();
        reject(e);
      };
      client.on("keyboard-interactive", (name, instructions, _lang, prompts, finish) => {
        if (creds.password && !kbdUsedPassword && prompts.length === 1 && !prompts[0].echo && /password/i.test(prompts[0].prompt)) {
          kbdUsedPassword = true;
          finish([creds.password]);
          return;
        }
        if (prompts.length === 0) {
          finish([]);
          return;
        }
        this.deps.auth.keyboardInteractive(server, name, instructions, prompts.map((p) => ({ prompt: p.prompt, echo: !!p.echo }))).then(
          (a) => finish(a ?? []),
          () => finish([]),
        );
      });
      client.once("ready", () => {
        if (done) return;
        done = true;
        resolve(client);
      });
      client.on("error", (e: Error & { level?: string }) => {
        if (hostKeyError) return fail(hostKeyError);
        const authFailure = e.level === "client-authentication";
        fail(new ConnectionError(friendly(e, server), authFailure));
      });
      client.once("close", () => fail(hostKeyError ?? new ConnectionError(`Connection to ${hp} closed during login`)));
      const config: ConnectConfig = {
        host: server.host,
        port: server.port,
        username: server.user,
        sock: sock as ConnectConfig["sock"],
        readyTimeout: READY_TIMEOUT_MS,
        keepaliveInterval: KEEPALIVE_MS,
        keepaliveCountMax: KEEPALIVE_MAX,
        tryKeyboard: true,
        algorithms: ALGORITHMS,
        hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
          verifyHostKey(this.deps.vault, hp, key, this.deps.hostKeyPrompt, role).then(
            (ok) => {
              if (!ok) hostKeyError = new ConnectionError(`Host key for ${hp} was not trusted; connection cancelled.`);
              verify(ok);
            },
            (e: unknown) => {
              hostKeyError = e instanceof HostKeyMismatchError ? e : new ConnectionError(`Host key check failed: ${String(e)}`);
              verify(false);
            },
          );
        },
        ...creds.config,
      };
      try {
        client.connect(config);
      } catch (e) {
        fail(new ConnectionError(friendly(e, server)));
      }
    });
  }

  /**
   * Logs in once with `override` applied to the saved profile, then closes. Checks a login method
   * (e.g. a newly authorized key) without touching the live connection or the saved profile.
   */
  async probe(serverId: string, override: Partial<ServerProfile>): Promise<void> {
    const data = await this.deps.vault.read();
    const saved = data.servers.find((s) => s.id === serverId);
    if (!saved) throw new ConnectionError(`Unknown server id ${serverId}`);
    const server: ServerProfile = { ...saved, ...override, id: saved.id };
    const jump = server.jumpVia ? await this.connectChain(server.jumpVia, [serverId]) : undefined;
    const creds = await this.resolveCreds(server, data, false);
    const sock = jump ? await this.forward(jump, server) : undefined;
    const client = await this.handshake(server, creds, sock, jump ? `via ${jump.server.name}` : undefined);
    client.end();
  }

  async disconnect(serverId: string): Promise<void> {
    const c = this.conns.get(serverId);
    if (!c) {
      if (this.state(serverId) !== "disconnected") this.setState(serverId, "disconnected");
      return;
    }
    // Servers that jump through this one lose their transport too.
    for (const [id, other] of this.conns) if (other.server.jumpVia === serverId) await this.disconnect(id);
    this.userClosing.add(serverId);
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 3000);
      c.client.once("close", () => {
        clearTimeout(t);
        resolve();
      });
      c.client.end();
    });
    if (this.conns.get(serverId) === c) {
      this.conns.delete(serverId);
      this.userClosing.delete(serverId);
      this.setState(serverId, "disconnected");
    }
  }

  dispose(): void {
    for (const c of this.conns.values()) c.client.end();
    this.conns.clear();
    this.emitter.dispose();
  }
}
