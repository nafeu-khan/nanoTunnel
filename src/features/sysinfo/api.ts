import { invoke } from "@tauri-apps/api/core";
import { rememberOs } from "../ai/api";

export type OsRelease = {
  prettyName: string | null;
  name: string | null;
  id: string | null;
  idLike: string | null;
  versionId: string | null;
};

export type CpuInfo = {
  model: string | null;
  sockets: number;
  cores: number;
  threads: number;
  mhz: number | null;
  virtExt: string | null;
  hypervisorFlag: boolean;
  archHint: string | null;
};

export type Virtualization = { kind: "container" | "vm" | "none" | "unknown"; name: string | null };

export type ListenSocket = { proto: string; address: string; port: number; uid: number; user: string | null };

export type SysInventory = {
  os: OsRelease;
  kernel: string | null;
  kernelVersion: string | null;
  hostname: string | null;
  uptimeSecs: number | null;
  arch: string | null;
  cpu: CpuInfo | null;
  memTotalKb: number | null;
  swapTotalKb: number | null;
  vendor: string | null;
  product: string | null;
  biosVersion: string | null;
  virtualization: Virtualization | null;
  timezone: string | null;
  listening: ListenSocket[];
};

export type IfAddr = { family: "inet" | "inet6" | string; address: string; prefix: number | null };
export type Interface = { name: string; state: string | null; mac: string | null; mtu: number | null; addrs: IfAddr[] };

export type Process = {
  pid: number;
  ppid: number | null;
  user: string;
  cpu: number | null;
  mem: number | null;
  rssKb: number | null;
  vszKb: number | null;
  elapsedSecs: number | null;
  stat: string;
  comm: string;
  args: string;
};
export type ProcessList = { full: boolean; processes: Process[] };
export type KillResult = { ok: boolean; message: string };

export type ServiceUnit = { unit: string; load: string; active: string; sub: string; description: string };
export type ServiceList = { available: boolean; message: string | null; units: ServiceUnit[] };
export type ServiceStatus = { code: number | null; output: string };

export const sysApi = {
  // The OS name is remembered for the AI helper, so it never has to ask the server itself.
  inventory: (serverId: string) =>
    invoke<SysInventory>("sysinfo_inventory", { serverId }).then((v) => (rememberOs(serverId, v.os, v.arch), v)),
  interfaces: (serverId: string) => invoke<Interface[]>("sysinfo_interfaces", { serverId }),
  processes: (serverId: string) => invoke<ProcessList>("sysinfo_processes", { serverId }),
  kill: (serverId: string, pid: number, force: boolean) =>
    invoke<KillResult>("sysinfo_kill", { serverId, pid: String(pid), force }),
  services: (serverId: string) => invoke<ServiceList>("sysinfo_services", { serverId }),
  serviceStatus: (serverId: string, unit: string) => invoke<ServiceStatus>("sysinfo_service_status", { serverId, unit }),
};

export function errText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}
