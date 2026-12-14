// Shared contract between core/ and features/. Change only additively: several modules
// are written against it in parallel. See ../../DESIGN.md for the security rules.
import type * as vscode from "vscode";
import type { Client, ClientChannel, SFTPWrapper } from "ssh2";

export type AuthMethod = "password" | "key" | "agent";

export interface TunnelSpec {
  id: string;
  kind: "local" | "remote" | "dynamic";
  bindHost: string; // "127.0.0.1" by default
  bindPort: number;
  /** local/remote: target; dynamic: unused */
  targetHost?: string;
  targetPort?: number;
  autoStart?: boolean;
}

/** One saved server. Non-secret fields; secrets live in VaultData.secrets. */
export interface ServerProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  group?: string;
  auth: AuthMethod;
  /** auth "key": id of a key in VaultData.keys, or a path on disk (~/.ssh/id_ed25519). */
  keyRef?: { vaultKeyId?: string; path?: string };
  /** Jump host: id of another ServerProfile. */
  jumpVia?: string;
  /** Default folder for "Open folder" (files + Remote-SSH). */
  defaultPath?: string;
  tunnels?: TunnelSpec[];
  /** Persistent terminals (nt-keeper → tmux → screen on the server, never installed by us). */
  persistTerminals?: boolean;
}

export interface VaultKey {
  id: string;
  name: string;
  /** OpenSSH private key PEM (encrypted inside the vault). */
  privateKey: string;
  publicKey: string; // "ssh-ed25519 AAAA... comment"
}

export interface VaultData {
  version: 1;
  servers: ServerProfile[];
  /** serverId -> password / key passphrase. */
  secrets: Record<string, { password?: string; passphrase?: string }>;
  keys: VaultKey[];
  /** "host:port" -> list of pinned "type SHA256:base64" fingerprints + raw key (base64). */
  hostKeys: Record<string, { type: string; fingerprint: string; key: string }[]>;
}

export interface Vault {
  /** True once the data key is available (keychain, or passphrase entered). */
  readonly unlocked: boolean;
  unlock(): Promise<boolean>;
  lock(): void;
  /** Read a snapshot (throws if locked). Never cache secrets outside the call. */
  read(): Promise<VaultData>;
  /** Atomic read-modify-write; fires onDidChange. */
  update(fn: (d: VaultData) => void | Promise<void>): Promise<void>;
  readonly onDidChange: vscode.Event<void>;
  /** "keychain" | "passphrase" */
  readonly mode: "keychain" | "passphrase";
  /** Optional: fires when the vault locks (manual or idle auto-lock). The ssh-agent stops on it. */
  readonly onDidLock?: vscode.Event<void>;
}

export type ConnState = "disconnected" | "connecting" | "connected" | "error";

export interface Connection {
  readonly server: ServerProfile;
  readonly client: Client;
  /** Cached SFTP session (rejects with a clear error on servers without SFTP). */
  sftp(): Promise<SFTPWrapper>;
  /** exec and collect output (for one-shot commands; never call from a timer). */
  exec(cmd: string, opts?: { timeoutMs?: number }): Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** Interactive shell or command with a PTY. */
  shell(opts: { cols: number; rows: number; term?: string; command?: string }): Promise<ClientChannel>;
}

export interface ConnectionManager {
  state(serverId: string): ConnState;
  /** Connects (jump hosts first), verifying host keys and prompting for missing secrets. */
  connect(serverId: string): Promise<Connection>;
  /** Existing live connection or undefined. */
  get(serverId: string): Connection | undefined;
  disconnect(serverId: string): Promise<void>;
  /** Optional: one throwaway login with `override` applied to the profile (live connection untouched). */
  probe?(serverId: string, override: Partial<ServerProfile>): Promise<void>;
  readonly onDidChangeState: vscode.Event<{ serverId: string; state: ConnState; error?: string }>;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

/** Passed to every feature's register(core). */
export interface Core {
  context: vscode.ExtensionContext;
  vault: Vault;
  connections: ConnectionManager;
  log: Logger;
}

/** Each src/features/*.ts exports `register(core: Core): void` and is listed in extension.ts. */
export type FeatureRegister = (core: Core) => void;
