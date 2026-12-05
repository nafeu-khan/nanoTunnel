// /proc parsing and client-side rate computation for the dashboard. A port of
// crates/metrics-core: the server never computes anything, it only serves in-memory
// kernel files. Percentages and rates come from the difference between two snapshots,
// with the server's own /proc/uptime as the clock so network jitter does not distort them.
// Pure module (no vscode import) so it can be unit-tested.

/** Files read on every tick, in this order (the exec fallback streams them in this order too). */
export const TICK_FILES = ["/proc/uptime", "/proc/stat", "/proc/meminfo", "/proc/loadavg", "/proc/net/dev"] as const;

/**
 * Bash builtins only (read, mapfile, printf): zero processes started per sample. RS (\036)
 * prefixes a file name line, GS (\035) ends a sample. Exits on stdin EOF, so it can never
 * spin or outlive the channel. Same script as crates/ssh-core/src/monitor.rs.
 */
export const EXEC_LOOP_SCRIPT =
  'while IFS= read -r _; do for f in /proc/uptime /proc/stat /proc/meminfo /proc/loadavg /proc/net/dev; do printf "\\036%s\\n" "$f"; mapfile -t l < "$f"; printf "%s\\n" "${l[@]}"; done; printf "\\035\\n"; done';
export const EXEC_LOOP_COMMAND = `exec bash --noprofile --norc -c '${EXEC_LOOP_SCRIPT}'`;

export class ParseError extends Error {
  constructor(file: string) {
    super(`cannot parse ${file}`);
    this.name = "ParseError";
  }
}

export interface CpuTimes {
  user: number;
  nice: number;
  system: number;
  idle: number;
  iowait: number;
  irq: number;
  softirq: number;
  steal: number;
}

export interface StatInfo {
  total: CpuTimes;
  perCore: CpuTimes[];
  procsRunning: number;
  procsBlocked: number;
}

export interface MemInfo {
  totalKb: number;
  availableKb: number;
  swapTotalKb: number;
  swapFreeKb: number;
}

export interface LoadAvg {
  one: number;
  five: number;
  fifteen: number;
  running: number;
  totalTasks: number;
}

export interface NetCounters {
  iface: string;
  rxBytes: number;
  txBytes: number;
}

export interface Snapshot {
  uptimeSecs: number;
  stat: StatInfo;
  mem: MemInfo;
  load: LoadAvg;
  net: NetCounters[];
}

export interface NetRate {
  iface: string;
  rxBytesPerSec: number;
  txBytesPerSec: number;
}

export interface Metrics {
  uptimeSecs: number;
  /** null on the first sample (rates need two snapshots). */
  cpuPercent: number | null;
  perCorePercent: number[];
  mem: MemInfo;
  memUsedPercent: number;
  load: LoadAvg;
  net: NetRate[];
  procsBlocked: number;
}

export interface DiskUsage {
  mount: string;
  totalBytes: number;
  usedBytes: number;
  availBytes: number;
}

const num = (s: string | undefined): number => {
  const v = s === undefined ? NaN : Number(s);
  return Number.isFinite(v) ? v : 0;
};

export function cpuTotal(c: CpuTimes): number {
  // guest/guest_nice are already included in user/nice.
  return c.user + c.nice + c.system + c.idle + c.iowait + c.irq + c.softirq + c.steal;
}
const cpuIdle = (c: CpuTimes): number => c.idle + c.iowait;

export function parseUptime(s: string): number {
  const v = Number(s.trim().split(/\s+/)[0]);
  if (!s.trim() || !Number.isFinite(v)) throw new ParseError("/proc/uptime");
  return v;
}

function parseCpuLine(rest: string): CpuTimes {
  const f = rest.trim().split(/\s+/);
  return {
    user: num(f[0]),
    nice: num(f[1]),
    system: num(f[2]),
    idle: num(f[3]),
    iowait: num(f[4]),
    irq: num(f[5]),
    softirq: num(f[6]),
    steal: num(f[7]),
  };
}

export function parseStat(s: string): StatInfo {
  const info: StatInfo = { total: parseCpuLine(""), perCore: [], procsRunning: 0, procsBlocked: 0 };
  let sawTotal = false;
  for (const line of s.split("\n")) {
    const m = /^(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [, key, rest] = m;
    if (key === "cpu") {
      info.total = parseCpuLine(rest);
      sawTotal = true;
    } else if (/^cpu\d+$/.test(key)) info.perCore.push(parseCpuLine(rest));
    else if (key === "procs_running") info.procsRunning = num(rest.trim());
    else if (key === "procs_blocked") info.procsBlocked = num(rest.trim());
  }
  if (!sawTotal) throw new ParseError("/proc/stat");
  return info;
}

export function parseMeminfo(s: string): MemInfo {
  const m: MemInfo = { totalKb: 0, availableKb: 0, swapTotalKb: 0, swapFreeKb: 0 };
  let free = 0;
  let buffers = 0;
  let cached = 0;
  let haveAvail = false;
  for (const line of s.split("\n")) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const key = line.slice(0, i);
    const v = num(line.slice(i + 1).trim().split(/\s+/)[0]);
    switch (key) {
      case "MemTotal": m.totalKb = v; break;
      case "MemAvailable": m.availableKb = v; haveAvail = true; break;
      case "MemFree": free = v; break;
      case "Buffers": buffers = v; break;
      case "Cached": cached = v; break;
      case "SwapTotal": m.swapTotalKb = v; break;
      case "SwapFree": m.swapFreeKb = v; break;
    }
  }
  if (m.totalKb === 0) throw new ParseError("/proc/meminfo");
  // Kernels older than 3.14 have no MemAvailable: approximate it.
  if (!haveAvail) m.availableKb = free + buffers + cached;
  return m;
}

export function parseLoadavg(s: string): LoadAvg {
  const f = s.trim().split(/\s+/);
  const nums = f.slice(0, 3).map(Number);
  const rt = f[3]?.split("/");
  if (f.length < 4 || nums.some((n) => !Number.isFinite(n)) || !rt || rt.length !== 2) {
    throw new ParseError("/proc/loadavg");
  }
  return { one: nums[0], five: nums[1], fifteen: nums[2], running: num(rt[0]), totalTasks: num(rt[1]) };
}

/** Skips loopback. Handles `eth0:123` (no space after the colon). */
export function parseNetDev(s: string): NetCounters[] {
  const out: NetCounters[] = [];
  for (const line of s.split("\n")) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const iface = line.slice(0, i).trim();
    if (!iface || iface === "lo" || iface.includes("|")) continue;
    const f = line.slice(i + 1).trim().split(/\s+/).map(Number);
    if (f.length < 9 || f.some((v) => !Number.isFinite(v))) continue;
    out.push({ iface, rxBytes: f[0], txBytes: f[8] });
  }
  return out;
}

const REAL_FS = new Set([
  "ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "jfs", "reiserfs", "vfat", "exfat", "ntfs",
  "ntfs3", "fuseblk", "nfs", "nfs4", "cifs", "smb3",
]);

/** Mount points of real filesystems from /proc/mounts, deduplicated by device. */
export function parseMounts(s: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of s.split("\n")) {
    const [dev, mnt, fs] = line.trim().split(/\s+/);
    if (!dev || !mnt || !fs) continue;
    if (!REAL_FS.has(fs) || mnt.startsWith("/snap/") || seen.has(dev)) continue;
    seen.add(dev);
    // /proc/mounts escapes spaces etc. as octal (\040).
    out.push(mnt.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8))));
  }
  return out;
}

/** `df -kP` output (1024-byte blocks). */
export function parseDfK(s: string): DiskUsage[] {
  const out: DiskUsage[] = [];
  for (const line of s.split("\n").slice(1)) {
    const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    out.push({
      mount: m[5],
      totalBytes: Number(m[2]) * 1024,
      usedBytes: Number(m[3]) * 1024,
      availBytes: Number(m[4]) * 1024,
    });
  }
  return out;
}

/** PRETTY_NAME from /etc/os-release. */
export function parseOsRelease(s: string): string | undefined {
  const m = /^PRETTY_NAME=(.*)$/m.exec(s);
  if (!m) return undefined;
  return m[1].trim().replace(/^["']|["']$/g, "") || undefined;
}

export function parseSnapshot(files: readonly string[]): Snapshot {
  return {
    uptimeSecs: parseUptime(files[0] ?? ""),
    stat: parseStat(files[1] ?? ""),
    mem: parseMeminfo(files[2] ?? ""),
    load: parseLoadavg(files[3] ?? ""),
    net: parseNetDev(files[4] ?? ""),
  };
}

/** Splits one exec-loop sample (without the trailing GS) into the TICK_FILES contents. */
export function splitExecSample(text: string): string[] {
  const out: string[] = TICK_FILES.map(() => "");
  let current = -1;
  for (const line of text.split(/(?<=\n)/)) {
    if (line.startsWith("\x1e")) {
      current = (TICK_FILES as readonly string[]).indexOf(line.slice(1).trimEnd());
    } else if (current >= 0) {
      out[current] += line;
    }
  }
  return out;
}

function busyPercent(prev: CpuTimes, cur: CpuTimes): number | null {
  const dt = cpuTotal(cur) - cpuTotal(prev);
  if (dt <= 0) return null;
  const didle = Math.max(0, cpuIdle(cur) - cpuIdle(prev));
  return Math.min(100, Math.max(0, ((dt - Math.min(dt, didle)) / dt) * 100));
}

/** Keeps the previous snapshot and turns successive snapshots into Metrics. */
export class Sampler {
  private prev: Snapshot | undefined;

  reset(): void {
    this.prev = undefined;
  }

  push(cur: Snapshot): Metrics {
    // A server reboot shows up as uptime going backwards: drop the old baseline.
    if (this.prev && cur.uptimeSecs < this.prev.uptimeSecs) this.prev = undefined;
    const prev = this.prev;
    let cpuPercent: number | null = null;
    let perCorePercent: number[] = [];
    let net: NetRate[] = [];
    if (prev) {
      cpuPercent = busyPercent(prev.stat.total, cur.stat.total);
      perCorePercent = cur.stat.perCore
        .slice(0, prev.stat.perCore.length)
        .map((c, i) => busyPercent(prev.stat.perCore[i], c) ?? 0);
      const dt = cur.uptimeSecs - prev.uptimeSecs;
      if (dt > 0) {
        for (const c of cur.net) {
          const p = prev.net.find((x) => x.iface === c.iface);
          if (!p) continue;
          // Counters can reset (interface re-created): treat that as 0.
          net.push({
            iface: c.iface,
            rxBytesPerSec: Math.max(0, c.rxBytes - p.rxBytes) / dt,
            txBytesPerSec: Math.max(0, c.txBytes - p.txBytes) / dt,
          });
        }
      }
    }
    const mem = cur.mem;
    const memUsedPercent = mem.totalKb > 0 ? (Math.max(0, mem.totalKb - mem.availableKb) / mem.totalKb) * 100 : 0;
    this.prev = cur;
    return {
      uptimeSecs: cur.uptimeSecs,
      cpuPercent,
      perCorePercent,
      mem,
      memUsedPercent,
      load: cur.load,
      net,
      procsBlocked: cur.stat.procsBlocked,
    };
  }
}
