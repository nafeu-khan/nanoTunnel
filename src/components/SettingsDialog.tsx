import { useEffect } from "react";
import { I } from "../icons";
import { DEFAULT_PREFS, TERM_MAX, TERM_MIN, ThemePref, UI_SCALES, usePrefs } from "../settings";
import { UpdatesSection } from "../updater";
import { AiSettingsSection } from "../features/ai/AiPanel";
import { KeysBackupSection } from "./BackupSection";
import { InfoTip } from "./InfoTip";

const THEMES: [ThemePref, string, string][] = [
  ["dark", "Dark", "Neon on near-black"],
  ["light", "Light", "Dark text on white"],
  ["system", "System", "Follow the OS setting"],
];

/** App-wide look & feel. Changes apply instantly and are remembered. */
export function SettingsDialog({ onClose, onAlertSettings }: { onClose: () => void; onAlertSettings: () => void }) {
  const p = usePrefs();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal settings">
        <header className="settings-head">
          <h2><I n="cog" /> Settings</h2>
          <button className="link" onClick={onClose} aria-label="Close"><I n="close" /></button>
        </header>

        <section>
          <h3>Theme</h3>
          <div className="theme-cards">
            {THEMES.map(([t, label, hint]) => (
              <button key={t} className={`theme-card ${p.theme === t ? "on" : ""}`} onClick={() => p.set({ theme: t })}>
                <span className={`swatch ${t}`}><i /><i /><i /></span>
                <b>{label}</b>
                <span className="sub">{hint}</span>
              </button>
            ))}
          </div>
        </section>

        <section>
          <h3>Text size <span className="sub">whole app</span></h3>
          <div className="seg">
            {UI_SCALES.map((s) => (
              <button key={s} className={Math.abs(p.uiScale - s) < 0.001 ? "on" : ""} onClick={() => p.set({ uiScale: s })}>
                {Math.round(s * 100)}%
              </button>
            ))}
          </div>
        </section>

        <section>
          <h3>
            Terminal font
            <InfoTip label="Terminal font shortcuts">
              In a terminal: <kbd>Ctrl</kbd> <kbd>+</kbd> / <kbd>Ctrl</kbd> <kbd>−</kbd> / <kbd>Ctrl</kbd> <kbd>0</kbd>, or <kbd>Ctrl</kbd> + mouse wheel.
            </InfoTip>
          </h3>
          <div className="term-size">
            <button onClick={() => p.zoomTerminal(-1)} disabled={p.termFontSize <= TERM_MIN} title="Smaller (Ctrl −)">A−</button>
            <b>{p.termFontSize}px</b>
            <button onClick={() => p.zoomTerminal(1)} disabled={p.termFontSize >= TERM_MAX} title="Larger (Ctrl +)">A+</button>
            <button className="link" onClick={() => p.zoomTerminal("reset")} disabled={p.termFontSize === DEFAULT_PREFS.termFontSize}>reset</button>
          </div>
        </section>

        <section>
          <h3>Connections</h3>
          <label className="check">
            <input type="checkbox" checked={p.autoReconnect} onChange={(e) => p.set({ autoReconnect: e.target.checked })} />
            Reconnect automatically when a connection drops
            <InfoTip label="About automatic reconnect">
              Retries after 2 s, 5 s, 10 s, 30 s, then every minute for about 10 minutes, with the saved password, key or agent. Paused while offline.
            </InfoTip>
          </label>
        </section>

        <section>
          <h3>Alerts</h3>
          <button onClick={() => (onClose(), onAlertSettings())}><I n="bell" /> Alert channels &amp; defaults…</button>
        </section>

        <KeysBackupSection onCloseSettings={onClose} />

        <AiSettingsSection />

        <UpdatesSection />
      </div>
    </div>
  );
}
