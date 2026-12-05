import { describe, expect, it } from "vitest";
import {
  cpuTotal,
  parseDfK,
  parseLoadavg,
  parseMeminfo,
  parseMounts,
  parseNetDev,
  parseOsRelease,
  parseSnapshot,
  parseStat,
  parseUptime,
  Sampler,
  Snapshot,
  splitExecSample,
  TICK_FILES,
} from "../src/features/procParse";

const STAT =
  "cpu  4705 356 584 3699 23 23 0 0 0 0\n" +
  "cpu0 1393280 32966 572056 13343292 6130 0 17875 0 23933 0\n" +
  "cpu1 1 2 3 4 5 6 7 8 0 0\n" +
  "intr 114930548 113199788 3 0 5 263 0 4\n" +
  "ctxt 1990473\nbtime 1062191376\nprocesses 2915\nprocs_running 1\nprocs_blocked 2\n";

describe("/proc parsers", () => {
  it("parses /proc/stat", () => {
    const s = parseStat(STAT);
    expect(s.total.user).toBe(4705);
    expect(cpuTotal(s.total)).toBe(4705 + 356 + 584 + 3699 + 23 + 23);
    expect(s.perCore).toHaveLength(2);
    expect(s.perCore[1].steal).toBe(8);
    expect([s.procsRunning, s.procsBlocked]).toEqual([1, 2]);
    expect(() => parseStat("intr 1 2\n")).toThrow(/proc\/stat/);
  });

  it("parses /proc/meminfo with and without MemAvailable", () => {
    const m = parseMeminfo("MemTotal: 2000 kB\nMemFree: 100 kB\nMemAvailable: 800 kB\nSwapTotal: 10 kB\nSwapFree: 4 kB\n");
    expect([m.totalKb, m.availableKb, m.swapTotalKb, m.swapFreeKb]).toEqual([2000, 800, 10, 4]);
    const old = parseMeminfo("MemTotal: 2000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 300 kB\n");
    expect(old.availableKb).toBe(450);
    expect(() => parseMeminfo("")).toThrow();
  });

  it("parses /proc/loadavg and /proc/uptime", () => {
    const l = parseLoadavg("0.20 0.18 0.12 1/80 11206\n");
    expect(l).toEqual({ one: 0.2, five: 0.18, fifteen: 0.12, running: 1, totalTasks: 80 });
    expect(() => parseLoadavg("garbage")).toThrow();
    expect(parseUptime("350735.47 234388.90\n")).toBe(350735.47);
    expect(() => parseUptime("")).toThrow();
  });

  it("parses /proc/net/dev, skipping lo and headers, with no space after the colon", () => {
    const s =
      "Inter-|   Receive                                                |  Transmit\n" +
      " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n" +
      "    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0\n" +
      "  eth0:5000 10 0 0 0 0 0 0 7000 20 0 0 0 0 0 0\n" +
      "wlan0: 1 2 0 0 0 0 0 0 3 4 0 0 0 0 0 0\n";
    expect(parseNetDev(s)).toEqual([
      { iface: "eth0", rxBytes: 5000, txBytes: 7000 },
      { iface: "wlan0", rxBytes: 1, txBytes: 3 },
    ]);
  });

  it("parses /proc/mounts, df -kP and os-release", () => {
    const m =
      "sysfs /sys sysfs rw 0 0\n/dev/sda1 / ext4 rw 0 0\ntmpfs /run tmpfs rw 0 0\n" +
      "/dev/sda1 /var/lib/docker ext4 rw 0 0\n/dev/sdb1 /mnt/my\\040disk xfs rw 0 0\n/dev/loop3 /snap/core/1 squashfs ro 0 0\n";
    expect(parseMounts(m)).toEqual(["/", "/mnt/my disk"]);
    const df = "Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/sda1 100 40 60 40% /\n/dev/sdb1 10 1 9 10% /mnt/my disk\n";
    expect(parseDfK(df)).toEqual([
      { mount: "/", totalBytes: 102400, usedBytes: 40960, availBytes: 61440 },
      { mount: "/mnt/my disk", totalBytes: 10240, usedBytes: 1024, availBytes: 9216 },
    ]);
    expect(parseOsRelease('NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n')).toBe("Ubuntu 24.04.1 LTS");
    expect(parseOsRelease("NAME=x")).toBeUndefined();
  });

  it("splits an exec-loop sample", () => {
    const text = TICK_FILES.map((f, i) => `\x1e${f}\nline${i}a\nline${i}b\n`).join("");
    const out = splitExecSample(text);
    expect(out).toHaveLength(5);
    expect(out[2]).toBe("line2a\nline2b\n");
  });
});

function snap(uptime: number, user: number, idle: number, rx: number): Snapshot {
  return parseSnapshot([
    `${uptime} 0\n`,
    `cpu  ${user} 0 0 ${idle} 0 0 0 0\ncpu0 ${user} 0 0 ${idle} 0 0 0 0\n`,
    "MemTotal: 1000 kB\nMemAvailable: 250 kB\n",
    "0.1 0.2 0.3 1/10 5\n",
    `eth0: ${rx} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`,
  ]);
}

describe("Sampler", () => {
  it("has no rates on the first sample", () => {
    const m = new Sampler().push(snap(10, 100, 900, 0));
    expect(m.cpuPercent).toBeNull();
    expect(m.net).toEqual([]);
    expect(m.memUsedPercent).toBe(75);
  });
  it("computes CPU and network rates from deltas over the server uptime", () => {
    const s = new Sampler();
    s.push(snap(10, 100, 900, 1000));
    const m = s.push(snap(12, 125, 975, 5000));
    expect(m.cpuPercent).toBe(25);
    expect(m.perCorePercent).toEqual([25]);
    expect(m.net[0].rxBytesPerSec).toBe(2000);
  });
  it("resets the baseline after a reboot", () => {
    const s = new Sampler();
    s.push(snap(1000, 100000, 900000, 9999999));
    expect(s.push(snap(5, 10, 90, 10)).cpuPercent).toBeNull();
  });
});
