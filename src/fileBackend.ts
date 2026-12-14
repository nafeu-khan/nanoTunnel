// What the Files view (components/FileManager.tsx) needs from a server, so the same UI
// works over SFTP (SSH profiles) and FTP/FTPS (ftp/ftps profiles).
import { Channel } from "@tauri-apps/api/core";
import { api, BulkReport, ChmodScope, Listing, Progress } from "./api";
import { downloadAndroid } from "./androidFiles";
import { ftpApi, isFtp } from "./ftpApi";
import { useStore } from "./store";

export interface FileBackend {
  /** "sftp" or "ftp" (FTP and FTPS). */
  kind: "sftp" | "ftp";
  listDir: (path: string) => Promise<Listing>;
  /** Follows links: does `path` lead to a folder? */
  dirCheck: (path: string) => Promise<boolean>;
  mkdir: (dir: string, name: string) => Promise<string>;
  rename: (path: string, newName: string) => Promise<string>;
  readText: (path: string) => Promise<{ content: string; realPath: string }>;
  writeText: (path: string, content: string, realPath?: string) => Promise<void>;
  /** `transferId` (optional on all transfers): `cancel(transferId)` stops it, partial file removed. */
  download: (remote: string, local: string, onProgress: Channel<Progress>, transferId?: number) => Promise<number>;
  /** Android: into a content:// URI from the save picker, or Downloads (null). */
  downloadAndroid: (remote: string, target: string | null, onProgress: Channel<Progress>) => Promise<string>;
  upload: (local: string, remoteDir: string, onProgress: Channel<Progress>, transferId?: number) => Promise<string>;
  removeMany: (paths: string[], onProgress: Channel<Progress>) => Promise<BulkReport>;
  moveMany: (paths: string[], destDir: string) => Promise<BulkReport>;
  downloadMany: (paths: string[], localDir: string, onProgress: Channel<Progress>, transferId?: number) => Promise<BulkReport>;
  /** Files and folders (recursively) into `remoteDir`. Progress in bytes, total 0 while scanning. */
  uploadMany: (locals: string[], remoteDir: string, onProgress: Channel<Progress>, transferId?: number) => Promise<BulkReport>;
  /** Stops the transfer with that id (both backends share one registry). */
  cancel: (transferId: number) => Promise<void>;
  /** Octal mode like "644". SFTP: setstat; FTP: SITE CHMOD (servers without it give a clear error). */
  chmod: (path: string, mode: string, scope: ChmodScope, onProgress: Channel<Progress>) => Promise<BulkReport>;
}

const sftp = (id: string): FileBackend => ({
  kind: "sftp",
  listDir: (p) => api.listDir(id, p),
  dirCheck: (p) => api.dirCheck(id, p),
  mkdir: (d, n) => api.mkdir(id, d, n),
  rename: (p, n) => api.rename(id, p, n),
  readText: (p) => api.readText(id, p),
  writeText: (p, c, real) => api.writeText(id, p, c, real),
  download: (r, l, ch, t) => api.download(id, r, l, ch, t),
  downloadAndroid: (r, t, ch) => downloadAndroid(id, r, t, ch),
  upload: (l, d, ch, t) => api.upload(id, l, d, ch, t),
  removeMany: (ps, ch) => api.removeMany(id, ps, ch),
  moveMany: (ps, d) => api.moveMany(id, ps, d),
  downloadMany: (ps, l, ch, t) => api.downloadMany(id, ps, l, ch, t),
  uploadMany: (ls, d, ch, t) => api.uploadMany(id, ls, d, ch, t),
  cancel: (t) => api.cancelTransfer(t),
  chmod: (p, m, sc, ch) => api.chmod(id, p, m, sc, ch),
});

const ftp = (id: string): FileBackend => ({
  kind: "ftp",
  listDir: (p) => ftpApi.listDir(id, p),
  dirCheck: (p) => ftpApi.dirCheck(id, p),
  mkdir: (d, n) => ftpApi.mkdir(id, d, n),
  rename: (p, n) => ftpApi.rename(id, p, n),
  readText: (p) => ftpApi.readText(id, p),
  writeText: (p, c) => ftpApi.writeText(id, p, c),
  download: (r, l, ch, t) => ftpApi.download(id, r, l, ch, t),
  downloadAndroid: () => Promise.reject("FTP downloads are not available on Android yet."),
  upload: (l, d, ch, t) => ftpApi.upload(id, l, d, ch, t),
  removeMany: (ps, ch) => ftpApi.removeMany(id, ps, ch),
  moveMany: (ps, d) => ftpApi.moveMany(id, ps, d),
  downloadMany: (ps, l, ch, t) => ftpApi.downloadMany(id, ps, l, ch, t),
  uploadMany: (ls, d, ch, t) => ftpApi.uploadMany(id, ls, d, ch, t),
  cancel: (t) => api.cancelTransfer(t),
  chmod: (p, m, sc, ch) => ftpApi.chmod(id, p, m, sc, ch),
});

/** The file backend for a server profile (by its protocol). */
export function fileBackend(serverId: string): FileBackend {
  const s = useStore.getState().servers.find((x) => x.id === serverId);
  return isFtp(s) ? ftp(serverId) : sftp(serverId);
}
