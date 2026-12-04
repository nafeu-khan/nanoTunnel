// App preferences (look & feel). Stored in the webview's localStorage, which Tauri keeps in the
// app data folder; every access is guarded so a blocked/empty storage just means defaults.
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { create } from "zustand";
import { getItemMigrated } from "./storage";

export type ThemePref = "dark" | "light" | "system";

export interface Prefs {
  theme: ThemePref;
  /** Whole-UI zoom (text and layout), 0.8 – 1.3. */
  uiScale: number;
  /** Terminal font size in px, 8 – 32 (Ctrl +/−/0 in a terminal). */
  termFontSize: number;
  /** Reconnect by itself (with backoff) when a connection drops. */
  autoReconnect: boolean;
}

const KEY = "nanotunnel.prefs";
const LEGACY_KEY = "ops.prefs"; // written by older versions; migrated on first read
export const DEFAULT_PREFS: Prefs = { theme: "dark", uiScale: 0.9, termFontSize: 13, autoReconnect: true };
export const UI_SCALES = [0.8, 0.85, 0.9, 1, 1.1, 1.2, 1.3];
export const TERM_MIN = 8, TERM_MAX = 32;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function load(): Prefs {
  try {
    const raw = JSON.parse(getItemMigrated(KEY, LEGACY_KEY) ?? "{}");
    return {
      theme: ["dark", "light", "system"].includes(raw.theme) ? raw.theme : DEFAULT_PREFS.theme,
      uiScale: typeof raw.uiScale === "number" ? clamp(raw.uiScale, 0.8, 1.3) : DEFAULT_PREFS.uiScale,
      termFontSize: typeof raw.termFontSize === "number" ? clamp(Math.round(raw.termFontSize), TERM_MIN, TERM_MAX) : DEFAULT_PREFS.termFontSize,
      autoReconnect: typeof raw.autoReconnect === "boolean" ? raw.autoReconnect : DEFAULT_PREFS.autoReconnect,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

const darkQuery = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : null;
export const resolveTheme = (t: ThemePref): "dark" | "light" => (t === "system" ? (darkQuery?.matches === false ? "light" : "dark") : t);

interface PrefsStore extends Prefs {
  /** The theme actually shown ("system" resolved). */
  resolved: "dark" | "light";
  set: (p: Partial<Prefs>) => void;
  zoomTerminal: (delta: number | "reset") => void;
}

export const usePrefs = create<PrefsStore>((set, get) => {
  const initial = load();
  const save = () => {
    const { theme, uiScale, termFontSize, autoReconnect } = get();
    try {
      localStorage.setItem(KEY, JSON.stringify({ theme, uiScale, termFontSize, autoReconnect }));
    } catch {
      /* not persisted; still applied for this run */
    }
  };
  return {
    ...initial,
    resolved: resolveTheme(initial.theme),
    set: (p) => {
      set({ ...p, resolved: resolveTheme(p.theme ?? get().theme) });
      save();
      apply();
    },
    zoomTerminal: (d) => {
      const n = d === "reset" ? DEFAULT_PREFS.termFontSize : clamp(get().termFontSize + d, TERM_MIN, TERM_MAX);
      set({ termFontSize: n });
      save();
    },
  };
});

/** Pushes theme + UI scale to the page. Native webview zoom keeps xterm's mouse maths correct
 *  (CSS `zoom` would break selection); CSS zoom is only the fallback where it isn't available. */
export function apply() {
  const { resolved, uiScale } = usePrefs.getState();
  document.documentElement.dataset.theme = resolved;
  getCurrentWebview()
    .setZoom(uiScale)
    .then(() => (document.documentElement.style.zoom = ""))
    .catch(() => (document.documentElement.style.zoom = String(uiScale)));
}

/** Call once at startup: applies prefs and follows the OS theme when "system" is chosen. */
export function initPrefs() {
  apply();
  darkQuery?.addEventListener("change", () => {
    const st = usePrefs.getState();
    if (st.theme === "system") usePrefs.setState({ resolved: resolveTheme("system") }), apply();
  });
}
