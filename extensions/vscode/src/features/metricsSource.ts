// Low-overhead sampling of /proc for the dashboard, like crates/ssh-core/src/monitor.rs.
//
// Tier "sftp": the five tick files stay open in the (long-lived) sftp-server; a sample is a
//   read from offset 0 until EOF per file, so the server starts ZERO processes per sample.
//   Disks use the statvfs@openssh.com extension on the mounts from /proc/mounts.
// Tier "exec": servers without SFTP. One long-lived `bash` that blocks on stdin and dumps the
//   same files with builtins only each time we send a newline. Still zero processes per sample.
//   The channel is closed (stdin EOF, bash exits) as soon as the dashboard is hidden.
// The client decides when to sample (pull-based): the server is idle between ticks.
// No vscode import: testable against dev/sshd.
import type { ClientChannel, SFTPWrapper } from "ssh2";
import type { Connection } from "../core/types";
import {
  DiskUsage,
  EXEC_LOOP_COMMAND,
  parseDfK,
  parseMounts,
  parseOsRelease,
  parseSnapshot,
  parseUptime,
  Snapshot,
  splitExecSample,
  TICK_FILES,
} from "./procParse";

export type Tier = "sftp" | "exec";

/** A hostile server could serve an endless "/proc" file: stop well before that hurts. */
const MAX_PROC_BYTES = 4 * 1024 * 1024;
const SAMPLE_TIMEOUT_MS = 10_000;

export interface SystemInfo {
  hostname?: string;
  os?: string;
  kernel?: string;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

const sftpOpen = (s: SFTPWrapper, path: string): Promise<Buffer> =>
  new Promise((res, rej) => s.open(path, "r", (e, h) => (e ? rej(e) : res(h))));
const sftpClose = (s: SFTPWrapper, h: Buffer): Promise<void> =>
  new Promise((res) => {
    try {
      s.close(h, () => res());
    } catch {
      res();
    }
  });
const sftpRead = (s: SFTPWrapper, h: Buffer, buf: Buffer, pos: number): Promise<number> =>
  new Promise((res, rej) => s.read(h, buf, 0, buf.length, pos, (e, n) => (e ? rej(e) : res(n))));

/** Reads an open handle from offset 0 to EOF (/proc files report size 0 so stat is useless). */
async function readFromStart(s: SFTPWrapper, h: Buffer, chunk: Buffer): Promise<string> {
  const parts: Buffer[] = [];
  let pos = 0;
  for (;;) {
    const n = await sftpRead(s, h, chunk, pos);
    if (n === 0) break;
    parts.push(Buffer.from(chunk.subarray(0, n)));
    pos += n;
    if (pos > MAX_PROC_BYTES) throw new Error("/proc file too large");
  }
  return Buffer.concat(parts).toString("utf8");
}

export async function sftpReadFile(s: SFTPWrapper, path: string): Promise<string> {
  const h = await sftpOpen(s, path);
  try {
    return await readFromStart(s, h, Buffer.allocUnsafe(64 * 1024));
  } finally {
    await sftpClose(s, h);
  }
}

const statvfs = (s: SFTPWrapper, path: string): Promise<DiskUsage> =>
  new Promise((res, rej) => {
    try {
      s.ext_openssh_statvfs(path, (e, st: { f_frsize: number; f_bsize: number; f_blocks: number; f_bfree: number; f_bavail: number } | undefined) => {
        if (e || !st) return rej(e ?? new Error("statvfs failed"));
        const fr = st.f_frsize || st.f_bsize;
        const total = st.f_blocks * fr;
        res({ mount: path, totalBytes: total, usedBytes: Math.max(0, total - st.f_bfree * fr), availBytes: st.f_bavail * fr });
      });
    } catch (e) {
      // ssh2 throws synchronously when the server lacks the extension.
      rej(e instanceof Error ? e : new Error(String(e)));
    }
  });

export interface MetricsSource {
  readonly tier: Tier;
  sample(): Promise<Snapshot>;
  close(): void;
}

class SftpSource implements MetricsSource {
  readonly tier = "sftp" as const;
  private handles: Buffer[] | undefined;
  private readonly chunks = TICK_FILES.map(() => Buffer.allocUnsafe(64 * 1024));
  private closed = false;
  constructor(private readonly sftp: SFTPWrapper) {}

  async sample(): Promise<Snapshot> {
    if (this.closed) throw new Error("monitor stopped");
    if (!this.handles) this.handles = await Promise.all(TICK_FILES.map((f) => sftpOpen(this.sftp, f)));
    const handles = this.handles;
    try {
      // All five files are read concurrently: they share round-trips.
      const files = await Promise.all(handles.map((h, i) => readFromStart(this.sftp, h, this.chunks[i])));
      return parseSnapshot(files);
    } catch (e) {
      this.handles = undefined; // stale handle? reopen next time
      void Promise.all(handles.map((h) => sftpClose(this.sftp, h)));
      throw e;
    }
  }

  close(): void {
    this.closed = true;
    const h = this.handles;
    this.handles = undefined;
    if (h) void Promise.all(h.map((x) => sftpClose(this.sftp, x)));
  }
}

class ExecSource implements MetricsSource {
  readonly tier = "exec" as const;
  private buf = "";
  private waiter: { resolve: (s: string) => void; reject: (e: Error) => void } | undefined;
  private dead: Error | undefined;
  constructor(private readonly ch: ClientChannel) {
    ch.setEncoding("utf8");
    ch.on("data", (d: Buffer | string) => {
      this.buf += typeof d === "string" ? d : d.toString("utf8");
      if (this.buf.length > MAX_PROC_BYTES) return this.fail(new Error("/proc sample too large"));
      this.flush();
    });
    ch.stderr.on("data", (d: Buffer | string) => {
      const msg = String(d).trim();
      if (msg) this.fail(new Error(`metrics unavailable: ${msg}`));
    });
    ch.on("close", () => this.fail(new Error("monitor channel closed")));
    ch.on("error", (e: Error) => this.fail(e));
  }

  private fail(e: Error): void {
    if (!this.dead) this.dead = e;
    const w = this.waiter;
    this.waiter = undefined;
    w?.reject(e);
  }

  private flush(): void {
    const end = this.buf.indexOf("\x1d\n");
    if (end < 0 || !this.waiter) return;
    const chunk = this.buf.slice(0, end);
    this.buf = this.buf.slice(end + 2);
    const w = this.waiter;
    this.waiter = undefined;
    w.resolve(chunk);
  }

  async sample(): Promise<Snapshot> {
    if (this.dead) throw this.dead;
    if (this.waiter) throw new Error("a sample is already in progress");
    const text = await new Promise<string>((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.ch.write("\n");
      this.flush();
    });
    return parseSnapshot(splitExecSample(text));
  }

  close(): void {
    this.fail(new Error("monitor stopped"));
    try {
      // stdin EOF makes the loop exit; close the channel too so nothing lingers.
      this.ch.end();
      this.ch.close();
    } catch {
      /* already closed */
    }
  }
}

/** SFTP when /proc is readable through it, otherwise the exec loop (needs bash on the server). */
export async function openMetricsSource(conn: Connection): Promise<MetricsSource> {
  let sftpErr: unknown;
  try {
    const sftp = await withTimeout(conn.sftp(), SAMPLE_TIMEOUT_MS, "SFTP");
    parseUptime(await withTimeout(sftpReadFile(sftp, "/proc/uptime"), SAMPLE_TIMEOUT_MS, "reading /proc/uptime"));
    return new SftpSource(sftp);
  } catch (e) {
    sftpErr = e;
  }
  const ch = await new Promise<ClientChannel>((res, rej) => {
    try {
      conn.client.exec(EXEC_LOOP_COMMAND, (e, c) => (e ? rej(e) : res(c)));
    } catch (e) {
      rej(e instanceof Error ? e : new Error(String(e)));
    }
  });
  const src = new ExecSource(ch);
  try {
    await withTimeout(src.sample(), SAMPLE_TIMEOUT_MS, "first sample"); // fails fast if bash or /proc is missing
  } catch (e) {
    src.close();
    throw new Error(
      `cannot read /proc on this server (SFTP: ${(sftpErr as Error)?.message ?? "n/a"}; exec: ${(e as Error).message})`,
    );
  }
  return src;
}

export async function sampleWithTimeout(src: MetricsSource): Promise<Snapshot> {
  return withTimeout(src.sample(), SAMPLE_TIMEOUT_MS, "sample");
}

const DF_CMD = "LC_ALL=C df -kP -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null || LC_ALL=C df -kP / 2>/dev/null";
const INFO_SEP = "@@nanotunnel@@";

/** Disks and system info: on open and on manual refresh only, never on a timer. */
export async function readDisksAndInfo(conn: Connection, tier: Tier): Promise<{ disks: DiskUsage[]; info: SystemInfo; diskError?: string }> {
  if (tier === "sftp") {
    const sftp = await conn.sftp();
    const opt = (p: string): Promise<string> => sftpReadFile(sftp, p).catch(() => "");
    const [mounts, osr, kernel, host] = await Promise.all([
      opt("/proc/mounts"),
      opt("/etc/os-release"),
      opt("/proc/sys/kernel/osrelease"),
      opt("/proc/sys/kernel/hostname"),
    ]);
    const info: SystemInfo = { os: parseOsRelease(osr), kernel: kernel.trim() || undefined, hostname: host.trim() || undefined };
    let paths = parseMounts(mounts);
    if (paths.length === 0) paths = ["/"];
    try {
      const disks = await Promise.all(paths.map((p) => statvfs(sftp, p)));
      return { disks, info };
    } catch {
      // No statvfs@openssh.com extension: one df exec, on open / manual refresh only.
      try {
        const r = await conn.exec(DF_CMD, { timeoutMs: SAMPLE_TIMEOUT_MS });
        return { disks: parseDfK(r.stdout), info };
      } catch (e) {
        return { disks: [], info, diskError: (e as Error).message };
      }
    }
  }
  // Exec tier: a single exec for everything.
  const cmd =
    `${DF_CMD}; echo ${INFO_SEP}; cat /etc/os-release 2>/dev/null; echo ${INFO_SEP}; ` +
    `cat /proc/sys/kernel/osrelease 2>/dev/null; echo ${INFO_SEP}; cat /proc/sys/kernel/hostname 2>/dev/null`;
  const r = await conn.exec(cmd, { timeoutMs: SAMPLE_TIMEOUT_MS });
  const [df = "", osr = "", kernel = "", host = ""] = r.stdout.split(`${INFO_SEP}\n`);
  return {
    disks: parseDfK(df),
    info: { os: parseOsRelease(osr), kernel: kernel.trim() || undefined, hostname: host.trim() || undefined },
  };
}
