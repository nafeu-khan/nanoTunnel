// App updates (desktop). The check is one request to GitHub for the latest release's
// latest.json, done in Rust (src-tauri/src/updater.rs); it never touches the managed servers.
// Settings → Updates checks by hand; the optional startup check runs at most once a day.
import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect } from "react";
import { create } from "zustand";
import { errorText } from "./api";
import { I } from "./icons";
import { InfoTip } from "./components/InfoTip";

interface Support {
  canInstall: boolean;
  canCheck: boolean;
  note: string | null;
}
export interface UpdateInfo {
  version: string;
  current: string;
  notes: string | null;
  date: string | null;
}

const AUTO_KEY = "nanotunnel.updates.auto";
const LAST_KEY = "nanotunnel.updates.lastCheck";
const DAY = 24 * 60 * 60 * 1000;

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* not remembered; harmless */
  }
};

type Phase = "idle" | "checking" | "latest" | "available" | "installing" | "error";

interface UpdateStore {
  support: Support | null;
  /** Check automatically at startup (at most once a day). Default on. */
  auto: boolean;
  phase: Phase;
  info: UpdateInfo | null;
  error: string;
  done: number;
  total: number;
  /** Show the "update available" dialog (startup check found one). */
  notice: boolean;
  setAuto: (on: boolean) => void;
  check: () => Promise<void>;
  install: () => Promise<void>;
  dismiss: () => void;
}

export const useUpdates = create<UpdateStore>((set) => ({
  support: null,
  auto: read(AUTO_KEY) !== "0",
  phase: "idle",
  info: null,
  error: "",
  done: 0,
  total: 0,
  notice: false,
  setAuto: (on) => (write(AUTO_KEY, on ? "1" : "0"), set({ auto: on })),
  check: async () => {
    set({ phase: "checking", error: "" });
    try {
      const info = await invoke<UpdateInfo | null>("update_check");
      write(LAST_KEY, String(Date.now()));
      set({ info, phase: info ? "available" : "latest" });
    } catch (e) {
      set({ phase: "error", error: errorText(e) });
    }
  },
  install: async () => {
    const ch = new Channel<{ done: number; total: number }>();
    ch.onmessage = (p) => set(p);
    set({ phase: "installing", error: "", done: 0, total: 0 });
    try {
      await invoke("update_install", { onProgress: ch }); // restarts the app on success
    } catch (e) {
      set({ phase: "available", error: errorText(e) });
    }
  },
  dismiss: () => set({ notice: false }),
}));

async function loadSupport(): Promise<Support | null> {
  const s = useUpdates.getState();
  if (s.support) return s.support;
  try {
    const support = await invoke<Support>("update_support");
    useUpdates.setState({ support });
    return support;
  } catch {
    return null; // not inside Tauri
  }
}

/** Startup check: once a day at most, only if enabled, and silent unless something is found. */
async function startupCheck() {
  const support = await loadSupport();
  const s = useUpdates.getState();
  if (!support?.canCheck || !s.auto) return;
  if (Date.now() - Number(read(LAST_KEY) ?? 0) < DAY) return;
  await s.check();
  const after = useUpdates.getState();
  if (after.phase === "available") useUpdates.setState({ notice: true });
  else if (after.phase === "error") useUpdates.setState({ phase: "idle" }); // offline etc.: say nothing at startup
}

function Progress() {
  const { done, total } = useUpdates();
  const mb = (b: number) => (b / 1048576).toFixed(1);
  return (
    <p className="sub">
      Downloading… {mb(done)} MB{total ? ` of ${mb(total)} MB` : ""}. Restarts when done.
    </p>
  );
}

function Details({ info }: { info: UpdateInfo }) {
  const u = useUpdates();
  return (
    <>
      <p>
        <b>nanoTunnel {info.version}</b> is available (you have {info.current}).
      </p>
      {info.notes && (
        <pre style={{ whiteSpace: "pre-wrap", maxHeight: 220, overflow: "auto", margin: "8px 0", fontSize: 12 }}>{info.notes}</pre>
      )}
      {u.support?.canInstall ? (
        u.phase === "installing" ? (
          <Progress />
        ) : (
          <button className="primary" onClick={u.install}>
            <I n="import" /> Download and restart
          </button>
        )
      ) : (
        <p className="sub">{u.support?.note ?? "Install the new version from the releases page."}</p>
      )}
    </>
  );
}

/** Settings → Updates. Renders nothing where the app can't update itself (Android). */
export function UpdatesSection() {
  const u = useUpdates();
  useEffect(() => void loadSupport(), []);
  if (!u.support?.canCheck) return null;
  return (
    <section>
      <h3>Updates</h3>
      <label className="check" style={{ display: "flex" }}>
        <input type="checkbox" checked={u.auto} onChange={(e) => u.setAuto(e.target.checked)} /> Check for updates at startup
        <InfoTip label="About update checks">At most once a day; asks GitHub, not your servers.</InfoTip>
      </label>
      <div style={{ marginTop: 8 }}>
        {u.phase === "available" || u.phase === "installing" ? (
          u.info && <Details info={u.info} />
        ) : (
          <button onClick={u.check} disabled={u.phase === "checking"}>
            {u.phase === "checking" ? "Checking…" : "Check for updates"}
          </button>
        )}
        {u.phase === "latest" && <span className="sub"> You have the latest version.</span>}
        {u.error && <div className="banner error">{u.error}</div>}
      </div>
    </section>
  );
}

/** Mount once in App: runs the startup check and shows what it found. */
export function UpdateNotice() {
  const u = useUpdates();
  useEffect(() => void startupCheck(), []);
  if (!u.notice || !u.info) return null;
  const close = () => u.phase !== "installing" && u.dismiss();
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal">
        <h2>Update available</h2>
        <Details info={u.info} />
        {u.error && <div className="banner error">{u.error}</div>}
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
          <button className="link" onClick={close} disabled={u.phase === "installing"}>
            Later
          </button>
        </div>
      </div>
    </div>
  );
}
