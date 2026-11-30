import { invoke, Channel } from "@tauri-apps/api/core";

export type DockerStatus =
  | { state: "not_installed" }
  | { state: "permission_denied"; message: string; client_version: string | null }
  | { state: "daemon_down"; message: string; client_version: string | null }
  | { state: "ready"; client_version: string; server_version: string; api_version: string; os: string; arch: string }
  | { state: "error"; message: string };

export interface Container {
  id: string;
  name: string;
  image: string;
  command: string;
  state: string;
  status: string;
  ports: string;
  createdAt: string;
  runningFor: string;
  networks: string;
  labels: Record<string, string>;
  project: string | null;
  service: string | null;
  workingDir: string | null;
  configFiles: string[];
}

export interface ContainerStats {
  id: string;
  name: string;
  cpuPct: number | null;
  memPct: number | null;
  memUsed: number | null;
  memLimit: number | null;
  netRx: number | null;
  netTx: number | null;
  blockRead: number | null;
  blockWrite: number | null;
  pids: number | null;
  memUsage: string;
  netIo: string;
  blockIo: string;
}

export interface Image {
  id: string;
  repository: string;
  tag: string;
  digest: string;
  createdAt: string;
  createdSince: string;
  size: string;
  sizeBytes: number | null;
  containers: string;
}

export interface DfRow {
  kind: string;
  total: number;
  active: number;
  size: string;
  sizeBytes: number | null;
  reclaimable: string;
}

export interface Volume { name: string; driver: string; scope: string; mountpoint: string; labels: Record<string, string> }
export interface Network { id: string; name: string; driver: string; scope: string; internal: boolean; ipv6: boolean; createdAt: string }

export interface ContainerDetail {
  id: string;
  name: string;
  image: string;
  created: string;
  status: string;
  startedAt: string;
  finishedAt: string;
  exitCode: number;
  health: string | null;
  restartPolicy: string;
  restartMax: number;
  restartCount: number;
  command: string;
  workingDir: string;
  user: string;
  hostname: string;
  env: { key: string; value: string }[];
  labels: Record<string, string>;
  ports: { container: string; hostIp: string | null; hostPort: string | null }[];
  mounts: { kind: string; name: string | null; source: string; destination: string; mode: string; rw: boolean }[];
  networks: { name: string; ip: string; gateway: string; mac: string; aliases: string[] }[];
}

export interface CommandOutput { ok: boolean; code: number | null; command: string; output: string }

export type ContainerAction = "start" | "stop" | "restart" | "pause" | "unpause" | "remove";
export type ComposeAction = "up" | "down" | "restart" | "pull";

/** Same shape check as the backend; used to avoid sending obviously bad ids. */
export const validId = (s: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(s);

export const dockerApi = {
  status: (serverId: string) => invoke<DockerStatus>("docker_status", { serverId }),
  containers: (serverId: string) => invoke<Container[]>("docker_containers", { serverId }),
  stats: (serverId: string) => invoke<ContainerStats[]>("docker_stats", { serverId }),
  action: (serverId: string, id: string, action: ContainerAction) => invoke<void>("docker_action", { serverId, id, action }),
  inspect: (serverId: string, id: string) => invoke<ContainerDetail>("docker_inspect", { serverId, id }),
  logs: (serverId: string, id: string, tail: number) => invoke<string>("docker_logs", { serverId, id, tail }),
  follow: (serverId: string, id: string, onLines: (lines: string[]) => void) => {
    const ch = new Channel<string[]>();
    ch.onmessage = onLines;
    return invoke<number>("docker_logs_follow", { serverId, id, onLines: ch });
  },
  stopStream: (id: number) => invoke<void>("docker_stream_stop", { id }),
  downloadLogs: (serverId: string, id: string, local: string) => invoke<number>("docker_logs_download", { serverId, id, local }),
  images: (serverId: string) => invoke<Image[]>("docker_images", { serverId }),
  removeImage: (serverId: string, image: string) => invoke<void>("docker_image_remove", { serverId, image }),
  pruneImages: (serverId: string) => invoke<CommandOutput>("docker_image_prune", { serverId }),
  df: (serverId: string) => invoke<DfRow[]>("docker_df", { serverId }),
  volumes: (serverId: string) => invoke<Volume[]>("docker_volumes", { serverId }),
  networks: (serverId: string) => invoke<Network[]>("docker_networks", { serverId }),
  compose: (serverId: string, project: string, workingDir: string | null, configFiles: string[], action: ComposeAction) =>
    invoke<CommandOutput>("docker_compose", { serverId, project, workingDir, configFiles, action }),
};
