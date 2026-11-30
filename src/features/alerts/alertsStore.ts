import { create } from "zustand";
import { useStore } from "../../store";
import { alertsApi, AlertsSettings, emptySettings, HistoryEvent } from "./api";

export const HISTORY_MAX = 300;

export type Severity = "crit" | "warn" | "ok" | "info";

export interface Toast {
  id: number;
  severity: Severity;
  title: string;
  body: string;
  time: number;
}

/** Live state of one in-app rule (for the rules table). */
export interface RuleRuntime {
  count: number;
  firing: boolean;
  value: number | null;
  /** For disk: the mount with the highest usage. */
  detail?: string;
}

interface AlertsStore {
  settings: AlertsSettings;
  loaded: boolean;
  loadError?: string;
  /** serverId → rule key → runtime (in-app engine only). */
  runtime: Record<string, Record<string, RuleRuntime>>;
  toasts: Toast[];

  load: () => Promise<void>;
  /** Apply a change and save (debounced). */
  update: (fn: (s: AlertsSettings) => AlertsSettings) => void;
  addHistory: (evs: HistoryEvent[]) => void;
  clearHistory: (serverId?: string) => void;
  setRuntime: (serverId: string, key: string, r: RuleRuntime | null) => void;
  clearRuntime: (serverId: string) => void;
  pushToast: (t: Omit<Toast, "id" | "time">) => void;
  dismissToast: (id: number) => void;
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let loading: Promise<void> | null = null;
let nextToast = 1;

export const useAlerts = create<AlertsStore>((set, get) => {
  const scheduleSave = () => {
    if (!get().loaded) return; // never overwrite the file with defaults before it was read
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      alertsApi.save(get().settings).catch((e) => console.error("alerts_save", e));
    }, 400);
  };

  return {
    settings: emptySettings(),
    loaded: false,
    runtime: {},
    toasts: [],

    load: () => {
      if (get().loaded) return Promise.resolve();
      loading ??= alertsApi
        .load()
        .then((settings) => {
          set({ settings, loaded: true, loadError: undefined });
          // Modes may now keep minimized servers sampling (see alertsKeepAwake).
          useStore.getState().syncModes();
        })
        .catch((e) => {
          console.error("alerts_load", e);
          set({ loadError: String(e) });
          loading = null;
        });
      return loading;
    },

    update: (fn) => {
      set({ settings: fn(get().settings) });
      scheduleSave();
      useStore.getState().syncModes();
    },

    addHistory: (evs) => {
      if (!evs.length) return;
      const have = new Set(get().settings.history.map((h) => h.id));
      const add = evs.filter((e) => !have.has(e.id));
      if (!add.length) return;
      const history = [...get().settings.history, ...add].sort((a, b) => a.time - b.time).slice(-HISTORY_MAX);
      set({ settings: { ...get().settings, history } });
      scheduleSave();
    },

    clearHistory: (serverId) => {
      const s = get().settings;
      const history = serverId ? s.history.filter((h) => h.serverId !== serverId) : [];
      set({ settings: { ...s, history } });
      scheduleSave();
    },

    setRuntime: (serverId, key, r) => {
      const cur = get().runtime[serverId] ?? {};
      const old = cur[key];
      if (!r) {
        if (!old) return;
        const { [key]: _gone, ...rest } = cur;
        set({ runtime: { ...get().runtime, [serverId]: rest } });
        return;
      }
      if (old && old.count === r.count && old.firing === r.firing && old.value === r.value && old.detail === r.detail) return;
      set({ runtime: { ...get().runtime, [serverId]: { ...cur, [key]: r } } });
    },

    clearRuntime: (serverId) => {
      if (!get().runtime[serverId]) return;
      const { [serverId]: _gone, ...rest } = get().runtime;
      set({ runtime: rest });
    },

    pushToast: (t) => {
      const toast: Toast = { ...t, id: nextToast++, time: Date.now() };
      set({ toasts: [...get().toasts.slice(-4), toast] });
    },
    dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
  };
});
