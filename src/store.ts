import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { alertsKeepAwake } from "./features/alerts/engine";
import { api, Auth, DiskUsage, errorText, isTermOnly, Metrics, MonitorEvent, PollMode, ServerProfile, Tier } from "./api";
import { rememberAuth, startAutoTunnels } from "./connAuto";
import { ftpApi, ftpConnect, isFtp } from "./ftpApi";

/** One sync round at a time; a request during a round runs one more round after it. */
let syncRunning: Promise<void> | null = null;
let syncAgain = false;

export const HISTORY = 90; // points kept for sparklines (3 min at 2s)

export type View = "terminal" | "dashboard" | "system" | "docker" | "logs" | "cron" | "files" | "tunnels" | "alerts";

/** "reconnecting": the connection dropped and src/reconnect.ts is retrying (terminal tabs stay open). */
export type ConnState = "disconnected" | "connecting" | "connected" | "error" | "reconnecting";

export interface Live {
  state: ConnState;
  /** Telnet/serial: the tab's socket/port is not open (connect failed or ended). */
  rawDown?: boolean;
  error?: string;
  tier?: Tier;
  metrics?: Metrics;
  disks?: DiskUsage[];
  cpuHist: number[];
  memHist: number[];
  rxHist: number[];
  txHist: number[];
  mode?: PollMode;
  /** Changes on every successful (re)connect; terminals watch it to reopen after a drop. */
  gen?: number;
  /** Reconnect attempt number while state is "reconnecting". */
  attempt?: number;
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
  /** One VS Code sync round (docs/SYNC.md); reloads the list if it changed. Never throws. */
  sync: () => Promise<void>;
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
    sync: () => {
      if (syncRunning) {
        syncAgain = true;
        return syncRunning;
      }
      syncRunning = (async () => {
        do {
          syncAgain = false;
          try {
            const r = await api.syncNow();
            if (r.error) console.warn("sync:", r.error);
            if (!r.changed || !r.servers) continue;
            const servers = r.servers;
            // Servers deleted on the other side: close their connections first.
            for (const s of get().servers)
              if (!servers.some((x) => x.id === s.id) && get().live[s.id]?.state === "connected") await get().disconnect(s.id).catch(() => {});
            const sel = get().selected;
            set({ servers, selected: servers.some((x) => x.id === sel) ? sel : (servers[0]?.id ?? null) });
          } catch (e) {
            console.warn("sync failed", e);
          }
        } while (syncAgain);
      })().finally(() => {
        syncRunning = null;
      });
      return syncRunning;
    },
    upsert: async (s) => {
      const list = get().servers;
      const servers = list.some((x) => x.id === s.id) ? list.map((x) => (x.id === s.id ? s : x)) : [...list, s];
      await api.saveServers(servers);
      set({ servers, selected: s.id });
      void get().sync();
    },
    remove: async (id) => {
      await get().disconnect(id);
      await api.deleteSecret(id).catch(() => {});
      const servers = get().servers.filter((x) => x.id !== id);
      await api.saveServers(servers);
      set({ servers, selected: get().selected === id ? (servers[0]?.id ?? null) : get().selected });
      void get().sync();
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
      // FTP / FTPS: no SSH at all, no monitor; only the Files view. The control connection
      // is re-opened lazily by the backend if the server timed it out.
      if (isFtp(s)) {
        patch(s.id, { ...emptyLive(), state: "connecting" });
        try {
          await ftpConnect(s, auth.kind === "password" ? auth.password : auth.kind === "key_file" ? (auth.passphrase ?? "") : "");
          patch(s.id, { state: "connected", error: undefined, gen: Date.now() });
          if (get().selected === s.id) set({ view: "files" });
          rememberAuth(s.id, auth);
          if (remember) await api.setSecret(s.id, remember.secret).catch(console.error);
          return true;
        } catch (e) {
          patch(s.id, { state: "error", error: errorText(e) });
          return false;
        }
      }
      // Telnet / serial: no SSH session, no monitor. "Connected" only mounts the terminal
      // tabs; each tab opens its own Telnet socket or serial port (TerminalView).
      if (isTermOnly(s)) {
        set({ view: "terminal" });
        patch(s.id, { ...emptyLive(), state: "connected", gen: Date.now() });
        return true;
      }
      // A reconnect keeps its state (and with it the open terminal tabs) until it succeeds.
      const re = get().live[s.id]?.state === "reconnecting";
      if (!re) patch(s.id, { ...emptyLive(), state: "connecting" });
      try {
        await api.connect(s, auth);
        // Cancelled while this attempt was under way: don't come back to life.
        if (re && get().live[s.id]?.state !== "reconnecting") {
          await api.disconnect(s.id).catch(() => {});
          return false;
        }
        patch(s.id, { state: "connected", error: undefined, attempt: undefined, gen: Date.now() });
        rememberAuth(s.id, auth);
        if (remember) await api.setSecret(s.id, remember.secret).catch(console.error);
        const ch = new Channel<MonitorEvent>();
        ch.onmessage = onMonitor(s.id);
        const mode = desiredMode(s.id);
        await api.startMonitor(s.id, mode, ch);
        patch(s.id, { mode });
        startAutoTunnels(s);
        return true;
      } catch (e) {
        if (re && get().live[s.id]?.state === "reconnecting") patch(s.id, { error: errorText(e) });
        else if (!re) patch(s.id, { state: "error", error: errorText(e) });
        return false;
      }
    },
    fail: (id, error) => patch(id, { state: "error", error }),
    disconnect: async (id) => {
      // Servers reached through this one lose their path too.
      for (const s of get().servers)
        if (s.jumpVia === id && get().live[s.id]?.state === "connected") await get().disconnect(s.id);
      if (isFtp(get().servers.find((x) => x.id === id))) await ftpApi.disconnect(id).catch(() => {});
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
