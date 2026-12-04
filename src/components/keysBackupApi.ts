// Typed wrappers for the key manager (src-tauri/src/keys.rs, ssh-core authkeys.rs)
// and the encrypted server-list backup (src-tauri/src/backup.rs).
import { invoke } from "@tauri-apps/api/core";
import { ServerProfile } from "../api";

export interface LocalKey {
  name: string;
  privatePath: string | null;
  publicPath: string;
  keyType: string;
  comment: string;
  /** SHA256:… like `ssh-keygen -lf`. */
  fingerprint: string;
  /** One line: `type base64 comment`. */
  publicKey: string;
  /** "app": made by nanoTunnel (app data folder); "ssh": ~/.ssh or a path the user picked. */
  source: "app" | "ssh";
  /** Passphrase-protected; null if the private key format is unknown or missing. */
  encrypted: boolean | null;
}

export interface AuthorizedKey {
  line: number;
  raw: string;
  keyType: string | null;
  comment: string;
  fingerprint: string | null;
  options: string | null;
  /** This session logged in with this key. */
  current: boolean;
}

export interface ServerKeys {
  entries: AuthorizedKey[];
  missing: boolean;
  /** Fingerprint of the key this session used; null for a password login. */
  sessionKey: string | null;
}

export interface BackupPreview {
  created: number;
  total: number;
  new: number;
  existing: number;
  secrets: number;
  newNames: string[];
  ids: string[];
}

export type ImportMode = "skip" | "overwrite" | "replace";

export const keysApi = {
  list: () => invoke<LocalKey[]>("keys_list"),
  generate: (a: { name?: string; path?: string; comment: string; passphrase: string | null }) =>
    invoke<LocalKey>("keys_generate", { name: a.name ?? null, path: a.path ?? null, comment: a.comment, passphrase: a.passphrase }),
  serverList: (serverId: string) => invoke<ServerKeys>("keys_server_list", { serverId }),
  /** Resolves false if the key was already authorized. */
  serverInstall: (serverId: string, publicKey: string) => invoke<boolean>("keys_server_install", { serverId, publicKey }),
  serverRemove: (serverId: string, line: number, raw: string) => invoke<void>("keys_server_remove", { serverId, line, raw }),
};

export const backupApi = {
  exportTo: (path: string, passphrase: string, includeSecrets: boolean) =>
    invoke<{ servers: number; secrets: number }>("backup_export", { path, passphrase, includeSecrets }),
  preview: (path: string, passphrase: string) => invoke<BackupPreview>("backup_preview", { path, passphrase }),
  importFrom: (path: string, passphrase: string, mode: ImportMode, importSecrets: boolean) =>
    invoke<{ servers: ServerProfile[]; secretsSaved: number; secretsFailed: number }>("backup_import", {
      path, passphrase, mode, importSecrets,
    }),
};
