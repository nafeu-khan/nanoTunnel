import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { alertsKeepAwake } from "./features/alerts/engine";
import { api, Auth, DiskUsage, errorText, Metrics, MonitorEvent, PollMode, ServerProfile, Tier } from "./api";

export const HISTORY = 90; // points kept for sparklines (3 min at 2s)

export type View = "terminal" | "dashboard" | "system" | "docker" | "logs" | "cron" | "files" | "tunnels" | "alerts";

export type ConnState = "disconnected" | "connecting" | "connected" | "error";

export interface Live {
  state: ConnState;
  error?: string;
  tier?: Tier;
  metrics?: Metrics;
  disks?: DiskUsage[];
  cpuHist: number[];
  memHist: number[];
  rxHist: number[];
  txHist: number[];
  mode?: PollMode;
}

const emptyLive = (): Live => ({ state: "disconnected", cpuHist: [], memHist: [], rxHist: [], txHist: [] });
const push = (a: number[], v: number) => (a.length >= HISTORY ? [...a.slice(1), v] : [...a, v]);

interface Store {
  servers: ServerProfile[];
  live: Record<string, Live>;
  selected: string | null;
  view: View;
  windowHidden: boolean;

  load: () => Promise<void>;
  upsert: (s: ServerProfile) => Promise<void>;
  remove: (id: string) => Promise<void>;
  select: (id: string | null) => void;
  setView: (v: View) => void;
  setWindowHidden: (h: boolean) => void;
  /** Resolves true on success. With `remember`, the secret is saved in the OS keychain. */
  connect: (s: ServerProfile, auth: Auth, remember?: { secret: string }) => Promise<boolean>;
  disconnect: (id: string) => Promise<void>;
  /** Show a connection error for a server without trying to connect. */
  fail: (id: string, error: string) => void;
  syncModes: () => void;
}

export const useStore = create<Store>((set, get) => {
  const patch = (id: string, p: Partial<Live>) =>
    set((st) => ({ live: { ...st.live, [id]: { ...(st.live[id] ?? emptyLive()), ...p } } }));

  /** The one place that decides how often each server is sampled. */
  const desiredMode = (id: string): PollMode => {
    const st = get();
    if (st.windowHidden) return alertsKeepAwake(id) ? "background" : "paused";
    return st.selected === id && st.view === "dashboard" ? "foreground" : "background";
  };

  const onMonitor = (id: string) => (ev: MonitorEvent) => {
    const cur = get().live[id] ?? emptyLive();
    switch (ev.type) {
      case "started":
        return patch(id, { tier: ev.tier });
      case "metrics": {
        const m = ev.metrics;
        const rx = m.net.reduce((a, n) => a + n.rx_bytes_per_sec, 0);
        const tx = m.net.reduce((a, n) => a + n.tx_bytes_per_sec, 0);
        return patch(id, {
          metrics: m,
          cpuHist: m.cpu_percent == null ? cur.cpuHist : push(cur.cpuHist, m.cpu_percent),
          memHist: push(cur.memHist, m.mem_used_percent),
          rxHist: m.cpu_percent == null ? cur.rxHist : push(cur.rxHist, rx),
          txHist: m.cpu_percent == null ? cur.txHist : push(cur.txHist, tx),
        });
      }
      case "disks":
        return patch(id, { disks: ev.disks });
      case "error":
        return patch(id, { error: ev.message });
      case "stopped":
        return;
    }
  };

  return {
    servers: [],
    live: {},
    selected: null,
    view: "terminal",
    windowHidden: false,

    load: async () => {
      const servers = await api.loadServers();
      set({ servers, selected: servers[0]?.id ?? null });
    },
    upsert: async (s) => {
      const list = get().servers;
      const servers = list.some((x) => x.id === s.id) ? list.map((x) => (x.id === s.id ? s : x)) : [...list, s];
      await api.saveServers(servers);
      set({ servers, selected: s.id });
    },
    remove: async (id) => {
      await get().disconnect(id);
      await api.deleteSecret(id).catch(() => {});
      const servers = get().servers.filter((x) => x.id !== id);
      await api.saveServers(servers);
      set({ servers, selected: get().selected === id ? (servers[0]?.id ?? null) : get().selected });
    },
    select: (id) => {
      set({ selected: id });
      get().syncModes();
    },
    setView: (view) => {
      set({ view });
      get().syncModes();
    },
    setWindowHidden: (windowHidden) => {
      set({ windowHidden });
      get().syncModes();
    },

    connect: async (s, auth, remember) => {
      patch(s.id, { ...emptyLive(), state: "connecting" });
      try {
        await api.connect(s, auth);
        patch(s.id, { state: "connected" });
        if (remember) await api.setSecret(s.id, remember.secret).catch(console.error);
        const ch = new Channel<MonitorEvent>();
        ch.onmessage = onMonitor(s.id);
        const mode = desiredMode(s.id);
        await api.startMonitor(s.id, mode, ch);
        patch(s.id, { mode });
        return true;
      } catch (e) {
        patch(s.id, { state: "error", error: errorText(e) });
        return false;
      }
    },
    fail: (id, error) => patch(id, { state: "error", error }),
    disconnect: async (id) => {
      // Servers reached through this one lose their path too.
      for (const s of get().servers)
        if (s.jumpVia === id && get().live[s.id]?.state === "connected") await get().disconnect(s.id);
      await api.disconnect(id).catch(() => {});
      patch(id, emptyLive());
    },

    syncModes: () => {
      for (const [id, l] of Object.entries(get().live)) {
        if (l.state !== "connected") continue;
        const mode = desiredMode(id);
        if (mode !== l.mode) {
          patch(id, { mode });
          api.setMonitorMode(id, mode).catch(() => {});
        }
      }
    },
  };
});
