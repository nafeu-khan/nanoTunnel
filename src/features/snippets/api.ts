// Snippets (saved commands, kept locally in snippets.json) and "Run on servers".
import { Channel, invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { errorText } from "../../api";

export interface Snippet {
  id: string;
  name: string;
  command: string;
  description?: string | null;
  /** Server ids it is meant for; empty = every server. */
  servers: string[];
  tags: string[];
}

export interface ExecSummary {
  code: number | null;
  signal: string | null;
  reason: "exited" | "stopped" | "timeout" | "closed";
  ms: number;
  bytes: number;
  truncated: boolean;
}
export type ExecEvent =
  | { kind: "output"; stream: "out" | "err"; text: string }
  | { kind: "truncated"; cap: number }
  | ({ kind: "done" } & ExecSummary);

export const snippetsApi = {
  load: () => invoke<Snippet[] | null>("snippets_load"),
  save: (snippets: Snippet[]) => invoke<void>("snippets_save", { snippets }),
  importFile: (path: string) => invoke<Snippet[]>("snippets_import", { path }),
  writeFile: (path: string, text: string) => invoke<void>("snippets_write_file", { path, text }),
  /** One exec channel on the server's open connection; returns a run id for stop(). */
  start: (serverId: string, command: string, timeoutSecs: number | null, capBytes: number, onEvent: Channel<ExecEvent>) =>
    invoke<number>("broadcast_start", { serverId, command, timeoutSecs, capBytes, onEvent }),
  stop: (id: number) => invoke<void>("broadcast_stop", { id }),
};

/** Shipped only when the user has no snippets file yet. */
export const STARTERS: Omit<Snippet, "id">[] = [
  { name: "Disk usage", command: "df -h -x tmpfs -x devtmpfs -x overlay", description: "Free space per filesystem", servers: [], tags: ["disk"] },
  { name: "Biggest folders", command: "du -xh --max-depth=1 {path:/var} 2>/dev/null | sort -rh | head -20", description: "What fills a folder", servers: [], tags: ["disk"] },
  { name: "Failing systemd units", command: "systemctl --failed --no-pager", servers: [], tags: ["systemd"] },
  { name: "Journal for a service", command: "journalctl -u {service} -n {lines:100} --no-pager", servers: [], tags: ["systemd", "logs"] },
  { name: "Docker compose pull + up", command: "cd {dir} && docker compose pull && docker compose up -d", description: "Update a compose project", servers: [], tags: ["docker"] },
  { name: "Memory and load", command: "free -h; uptime", servers: [], tags: ["system"] },
];

interface SnippetStore {
  list: Snippet[];
  loaded: boolean;
  error?: string;
  load: () => Promise<void>;
  /** Replaces the whole list and writes it to disk. */
  set: (list: Snippet[]) => Promise<void>;
  upsert: (s: Snippet) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

export const useSnippets = create<SnippetStore>((set, get) => ({
  list: [],
  loaded: false,
  load: async () => {
    if (get().loaded) return;
    try {
      const saved = await snippetsApi.load();
      if (saved) return set({ list: saved, loaded: true });
      const list = STARTERS.map((s) => ({ ...s, id: crypto.randomUUID() }));
      set({ list, loaded: true });
      await snippetsApi.save(list);
    } catch (e) {
      set({ loaded: true, error: errorText(e) });
    }
  },
  set: async (list) => {
    set({ list, error: undefined });
    await snippetsApi.save(list);
  },
  upsert: async (s) => {
    const cur = get().list;
    await get().set(cur.some((x) => x.id === s.id) ? cur.map((x) => (x.id === s.id ? s : x)) : [...cur, s]);
  },
  remove: async (id) => get().set(get().list.filter((x) => x.id !== id)),
}));

/** Opens the "Run on servers…" dialog from anywhere (sidebar, snippet menu, palette). */
interface RunDialog {
  open: boolean;
  command: string;
  /** Pre-ticked servers (e.g. the snippet's scope). */
  servers?: string[];
  show: (command?: string, servers?: string[]) => void;
  hide: () => void;
}
export const useRunDialog = create<RunDialog>((set) => ({
  open: false,
  command: "",
  show: (command = "", servers) => set({ open: true, command, servers }),
  hide: () => set({ open: false }),
}));
