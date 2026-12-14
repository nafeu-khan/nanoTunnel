// FTP / FTPS commands (src-tauri/src/ftp.rs) and the connect flow with the certificate
// prompt. Kept apart from api.ts so the store can use it without importing the Files view.
import { Channel, invoke } from "@tauri-apps/api/core";
import { BulkReport, ChmodScope, Listing, Progress, protocolOf, ServerProfile } from "./api";
import { askCertTrust } from "./ftpTrust";

/** FTP and FTPS profiles: only the Files view, no SSH, terminal or monitoring. */
export const isFtp = (s: { protocol?: ServerProfile["protocol"] } | null | undefined) => {
  const p = protocolOf(s);
  return p === "ftp" || p === "ftps";
};

type Security = "plain" | "explicit" | "implicit";
const securityOf = (s: ServerProfile): Security =>
  protocolOf(s) === "ftp" ? "plain" : s.ftp?.implicitTls ? "implicit" : "explicit";

type ConnectResult =
  | { kind: "connected"; label: string }
  | { kind: "untrusted"; host: string; port: number; fingerprint: string; reason: string; changed: boolean };

/** Logs in. A certificate that fails validation is shown with its SHA-256 fingerprint and
 *  only used if the user trusts it (once or permanently); cancelling rejects. */
export async function ftpConnect(s: ServerProfile, password: string): Promise<string> {
  const opts = { host: s.host, port: s.port, user: s.user, password, security: securityOf(s), passive: s.ftp?.passive ?? true };
  for (let tries = 0; tries < 3; tries++) {
    const r = await invoke<ConnectResult>("ftp_connect", { serverId: s.id, opts });
    if (r.kind === "connected") return r.label;
    const choice = await askCertTrust(r);
    if (!choice) throw `The FTPS certificate of ${r.host}:${r.port} was not trusted.`;
    await invoke<void>("ftp_trust_cert", { host: r.host, port: r.port, fingerprint: r.fingerprint, permanent: choice === "always" });
  }
  throw "The FTPS certificate could not be verified.";
}

export const ftpApi = {
  disconnect: (serverId: string) => invoke<void>("ftp_disconnect", { serverId }),
  listDir: (serverId: string, path: string) => invoke<Listing>("ftp_list", { serverId, path }),
  dirCheck: (serverId: string, path: string) => invoke<boolean>("ftp_is_dir", { serverId, path }),
  mkdir: (serverId: string, dir: string, name: string) => invoke<string>("ftp_mkdir", { serverId, dir, name }),
  rename: (serverId: string, path: string, newName: string) => invoke<string>("ftp_rename", { serverId, path, newName }),
  remove: (serverId: string, path: string) => invoke<void>("ftp_remove", { serverId, path }),
  /** SITE CHMOD; `mode` is octal like "644". Not every server has it (clear error then). */
  chmod: (serverId: string, path: string, mode: string, scope: ChmodScope, onProgress: Channel<Progress>) =>
    invoke<BulkReport>("ftp_chmod", { serverId, path, mode, scope, onProgress }),
  readText: (serverId: string, path: string) => invoke<{ content: string; realPath: string }>("ftp_read_text", { serverId, path }),
  writeText: (serverId: string, path: string, content: string) => invoke<void>("ftp_write_text", { serverId, path, content }),
  download: (serverId: string, remote: string, local: string, onProgress: Channel<Progress>, transferId?: number) =>
    invoke<number>("ftp_download", { serverId, remote, local, onProgress, transferId: transferId ?? null }),
  upload: (serverId: string, local: string, remoteDir: string, onProgress: Channel<Progress>, transferId?: number) =>
    invoke<string>("ftp_upload", { serverId, local, remoteDir, onProgress, transferId: transferId ?? null }),
  removeMany: (serverId: string, paths: string[], onProgress: Channel<Progress>) =>
    invoke<BulkReport>("ftp_remove_many", { serverId, paths, onProgress }),
  moveMany: (serverId: string, paths: string[], destDir: string) => invoke<BulkReport>("ftp_move_many", { serverId, paths, destDir }),
  downloadMany: (serverId: string, paths: string[], localDir: string, onProgress: Channel<Progress>, transferId?: number) =>
    invoke<BulkReport>("ftp_download_many", { serverId, paths, localDir, onProgress, transferId: transferId ?? null }),
  uploadMany: (serverId: string, locals: string[], remoteDir: string, onProgress: Channel<Progress>, transferId?: number) =>
    invoke<BulkReport>("ftp_upload_many", { serverId, locals, remoteDir, onProgress, transferId: transferId ?? null }),
};
