import { Channel, invoke } from "@tauri-apps/api/core";

/** Server administration (System view). Every call is one exec on a click; root work goes through sudo (see src/sudo.ts). */

export type ServiceAction = "start" | "stop" | "restart" | "reload" | "enable" | "disable";
export type ServiceActionResult = { ok: boolean; message: string; active: string; enabled: string };

export type DuEntry = { name: string; path: string; kb: number };
export type DuResult = { path: string; totalKb: number; entries: DuEntry[]; unreadable: number; timedOut: boolean; sudo: boolean };

export type PendingUpdate = { name: string; current: string | null; available: string; origin: string | null; security: boolean };
export type UpdatesInfo = {
  manager: string | null;
  updates: PendingUpdate[];
  security: number | null;
  rebootRequired: boolean;
  rebootPackages: string[];
  listsAgeSecs: number | null;
  message: string | null;
};
export type UpdateTask = "refresh" | "apply";
export type RunOutput = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

export type FirewallInfo = { tool: string | null; active: boolean | null; rules: number | null; details: string };

export const adminApi = {
  serviceAction: (serverId: string, unit: string, action: ServiceAction) =>
    invoke<ServiceActionResult>("admin_service_action", { serverId, unit, action }),
  diskUsage: (serverId: string, path: string, sudo: boolean) => invoke<DuResult>("admin_disk_usage", { serverId, path, sudo }),
  updatesCheck: (serverId: string) => invoke<UpdatesInfo>("admin_updates_check", { serverId }),
  updatesRun: (serverId: string, manager: string, task: UpdateTask, onChunk: (s: string) => void) => {
    const ch = new Channel<string>();
    ch.onmessage = onChunk;
    return invoke<RunOutput>("admin_updates_run", { serverId, manager, task, onOutput: ch });
  },
  firewall: (serverId: string) => invoke<FirewallInfo>("admin_firewall", { serverId }),
};

/** Units whose stop/restart can cut the SSH connection we are using. */
export const isSshUnit = (unit: string) => /^(ssh|sshd|openssh|openssh-server|dropbear)(@.*)?\.(service|socket)$/.test(unit) || /^(ssh|sshd)$/.test(unit);
