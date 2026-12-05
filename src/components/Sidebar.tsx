// The left sidebar: brand, server actions, the server list and the "N/M online" footer.
// On desktop widths it can be resized (drag handle / arrow keys on its right edge) and
// collapsed to a narrow icon rail (button, Ctrl+B, command palette). Both are saved in
// localStorage. On the phone layout (`narrow`) neither applies: the sidebar is the full
// screen server list, as before.
import { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { endpointLabel, protocolOf, ServerProfile } from "../api";
import { useRunDialog } from "../features/snippets";
import { I } from "../icons";
import { getItem, setItem } from "../storage";
import { Live, useStore } from "../store";
import { registerPaletteItems } from "./CommandPalette";
import { level } from "./Dashboard";
import { ImportExportMenu } from "./ServerImportExport";
import "./sidebar.css";

export const SIDEBAR_DEFAULT = 264;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 480;
/** Width of the collapsed icon rail. */
export const SIDEBAR_RAIL = 56;
/** Dragging the handle this far left collapses the sidebar to the rail. */
const COLLAPSE_BELOW = 130;
const KEY = "nanotunnel.sidebar";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const SHORTCUT = isMac ? "⌘B" : "Ctrl+B";

const clampW = (w: number) => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)));

function loadPrefs(): { width: number; collapsed: boolean } {
  try {
    const raw = JSON.parse(getItem(KEY) ?? "{}");
    return {
      width: typeof raw.width === "number" && isFinite(raw.width) ? clampW(raw.width) : SIDEBAR_DEFAULT,
      collapsed: raw.collapsed === true,
    };
  } catch {
    return { width: SIDEBAR_DEFAULT, collapsed: false };
  }
}

interface SidebarState {
  width: number;
  collapsed: boolean;
  setWidth: (w: number) => void;
  setCollapsed: (c: boolean) => void;
  toggle: () => void;
}

export const useSidebar = create<SidebarState>((set, get) => {
  const save = () => setItem(KEY, JSON.stringify({ width: get().width, collapsed: get().collapsed }));
  return {
    ...loadPrefs(),
    setWidth: (w) => (set({ width: clampW(w) }), save()),
    setCollapsed: (collapsed) => (set({ collapsed }), save()),
    toggle: () => (set({ collapsed: !get().collapsed }), save()),
  };
});

/** Style for `.app`: the sidebar's grid column width on desktop layouts (see sidebar.css). */
export function useSidebarStyle(): CSSProperties {
  const w = useSidebar((s) => (s.collapsed ? SIDEBAR_RAIL : s.width));
  return { ["--side-w" as string]: `${w}px` };
}

function StatusDot({ live }: { live?: Live }) {
  return <span className={`dot ${live?.rawDown ? "error" : live?.state ?? "disconnected"}`} />;
}

/** Up to two letters for a server's rail avatar: "web-prod-1" → "WP", "db" → "DB". */
function initials(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return (words[0] ?? name).slice(0, 2).toUpperCase() || "?";
}

export function Sidebar({ narrow, onPicked, onAddServer, onSshConfig, onAlertSettings, onSettings }: {
  /** Phone layout: no rail, no resizing. */
  narrow: boolean;
  /** A server was clicked (the phone layout then shows that server). */
  onPicked: () => void;
  onAddServer: () => void;
  onSshConfig: () => void;
  onAlertSettings: () => void;
  onSettings: () => void;
}) {
  const st = useStore();
  const { width, collapsed, setWidth, setCollapsed, toggle } = useSidebar();
  const rail = collapsed && !narrow;
  // "Add server" drops its label (icon only) when the label would be cut off, so the action
  // row always fits. `compactAt`: the widest width at which the label was seen cut off.
  const [compactAt, setCompactAt] = useState<number | null>(null);
  const compact = !narrow && compactAt != null && width <= compactAt;
  const lbl = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const l = lbl.current;
    if (l && l.scrollWidth > l.clientWidth + 1) setCompactAt(width);
  }, [width, rail, compact, narrow]);

  // Ctrl+B (⌘B) toggles the rail. Inside a terminal plain Ctrl+B belongs to the shell
  // (tmux's prefix), so there it takes Ctrl+Shift+B, like the command palette's Ctrl+K.
  useEffect(() => {
    if (narrow) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "KeyB" || e.altKey) return;
      const inTerm = !!(document.activeElement as HTMLElement | null)?.closest?.(".xterm");
      const hit = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey && (e.shiftKey || !inTerm);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      useSidebar.getState().toggle();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [narrow]);

  useEffect(() => {
    if (narrow) return;
    return registerPaletteItems("sidebar", () => [{
      id: "toggle-sidebar", group: "Actions", label: "Toggle sidebar", icon: useSidebar.getState().collapsed ? "chevRight" : "back",
      hint: SHORTCUT, keywords: "collapse expand hide show server list rail panel",
      run: () => useSidebar.getState().toggle(),
    }]);
  }, [narrow]);

  /** Drag the right edge: the width follows the pointer live (CSS variable), saved on release. */
  const startDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    const app = el.closest<HTMLElement>(".app");
    const startX = e.clientX;
    const startW = rail ? SIDEBAR_RAIL : width;
    let raw = startW;
    el.setPointerCapture(e.pointerId);
    document.body.classList.add("side-resizing");
    const move = (ev: PointerEvent) => {
      raw = startW + ev.clientX - startX;
      const w = raw < COLLAPSE_BELOW ? SIDEBAR_RAIL : clampW(raw);
      app?.style.setProperty("--side-w", `${w}px`);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      document.body.classList.remove("side-resizing");
      if (raw === startW) return; // a plain click (or the first click of a double-click)
      if (raw < COLLAPSE_BELOW) setCollapsed(true);
      else (setWidth(raw), setCollapsed(false));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  const onHandleKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    switch (e.key) {
      case "ArrowLeft":
        if (rail) break;
        if (width <= SIDEBAR_MIN) setCollapsed(true);
        else setWidth(width - step);
        break;
      case "ArrowRight":
        if (rail) setCollapsed(false); // back to the saved width
        else setWidth(width + step);
        break;
      case "Home": setWidth(SIDEBAR_MIN), setCollapsed(false); break;
      case "End": setWidth(SIDEBAR_MAX), setCollapsed(false); break;
      case "Enter": toggle(); break;
      default: return;
    }
    e.preventDefault();
  };

  const reset = () => (setWidth(SIDEBAR_DEFAULT), setCollapsed(false));

  const pick = (s: ServerProfile) => (st.select(s.id), onPicked());
  const online = Object.entries(st.live).filter(([, l]) => l.state === "connected" && !l.rawDown).length;
  const collapseBtn = !narrow && (
    <button className="side-toggle" onClick={toggle} aria-expanded={!rail} aria-controls="server-list"
      title={rail ? `Expand sidebar (${SHORTCUT})` : `Collapse sidebar (${SHORTCUT})`}
      aria-label={rail ? "Expand sidebar" : "Collapse sidebar"}>
      <I n={rail ? "chevRight" : "back"} />
    </button>
  );

  const actions = (
    <div className="side-actions">
      <button className="add-server" onClick={onAddServer} title="Add server" aria-label="Add server">
        <I n="plus" />{!rail && !compact && <span className="lbl" ref={lbl}>Add server</span>}
      </button>
      <div className="side-icons">
        <ImportExportMenu onSshConfig={onSshConfig} />
        <button onClick={onAlertSettings} title="Alert settings: channels, default mode, history" aria-label="Alert settings"><I n="bell" /></button>
        <button onClick={() => useRunDialog.getState().show()} title="Run on servers…: one command on several servers at once" aria-label="Run on servers"><I n="bolt" /></button>
      </div>
    </div>
  );

  return (
    <aside className={`sidebar${rail ? " rail" : ""}${compact ? " compact" : ""}`}>
      {rail ? (
        <div className="brand rail-brand" title="nanoTunnel"><I n="server" className="logo" /></div>
      ) : (
        <div className="brand">
          <I n="server" className="logo" />
          <span className="brand-name">nanoTunnel<span className="cur">_</span></span>
          <button className="brand-cog" onClick={onSettings} title="Settings: theme, text size, terminal font"><I n="cog" /></button>
          {collapseBtn}
        </div>
      )}
      {actions}
      <ul className="servers" id="server-list">
        {st.servers.map((s) => {
          const l = st.live[s.id];
          const cpu = l?.metrics?.cpu_percent;
          const mem = l?.metrics?.mem_used_percent;
          const on = l?.state === "connected" && l.metrics;
          const proto = protocolOf(s);
          const cls = `${s.id === st.selected ? "active" : ""} ${l?.state ?? ""}`;
          if (rail) {
            const tip = `${s.name}\n${proto !== "ssh" ? proto.toUpperCase() + " " : ""}${endpointLabel(s)}` +
              (on ? `\ncpu ${cpu == null ? "–" : cpu.toFixed(0) + "%"} · mem ${mem == null ? "–" : mem.toFixed(0) + "%"}` : "");
            return (
              <li key={s.id} className={cls}>
                <button className="srv-avatar" onClick={() => pick(s)} title={tip} aria-label={s.name}
                  aria-current={s.id === st.selected ? "true" : undefined}>
                  <span className="ini">{initials(s.name)}</span>
                  {proto !== "ssh" && <span className="rail-proto">{proto === "ftps" ? "FTPS" : proto.toUpperCase().slice(0, 3)}</span>}
                  <StatusDot live={l} />
                  {on && <span className="rail-bar"><span className={level(cpu ?? 0)} style={{ width: `${cpu ?? 0}%` }} /></span>}
                </button>
              </li>
            );
          }
          return (
            <li key={s.id} className={cls} onClick={() => pick(s)}>
              <span className="srv-ico"><I n="linux" /><StatusDot live={l} /></span>
              <div className="meta">
                <span className="name">{s.name}</span>
                <span className="host">{proto !== "ssh" && <span className="proto-badge">{proto.toUpperCase()}</span>}{endpointLabel(s)}</span>
                {on && (
                  <div className="minis">
                    <span>cpu</span><div className="mbar"><div className={level(cpu ?? 0)} style={{ width: `${cpu ?? 0}%` }} /></div><b>{cpu == null ? "–" : `${cpu.toFixed(0)}%`}</b>
                    <span>mem</span><div className="mbar"><div className={`${level(mem ?? 0)} mem`} style={{ width: `${mem ?? 0}%` }} /></div><b>{mem == null ? "–" : `${mem.toFixed(0)}%`}</b>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {rail ? (
        <div className="foot rail-foot">
          <span className="rail-online" title={`${online} of ${st.servers.length} servers online`}>{online}/{st.servers.length}</span>
          <button className="brand-cog" onClick={onSettings} title="Settings: theme, text size, terminal font" aria-label="Settings"><I n="cog" /></button>
          {collapseBtn}
        </div>
      ) : (
        <p className="foot"><I n="heart" /> agentless · local-first · {online}/{st.servers.length} online</p>
      )}
      {!narrow && (
        <div className="side-resize" role="separator" aria-orientation="vertical" tabIndex={0}
          aria-label="Resize sidebar" aria-controls="server-list"
          aria-valuemin={SIDEBAR_MIN} aria-valuemax={SIDEBAR_MAX} aria-valuenow={rail ? SIDEBAR_RAIL : width}
          title="Drag to resize · double-click to reset · arrow keys when focused"
          onPointerDown={startDrag} onDoubleClick={reset} onKeyDown={onHandleKey} />
      )}
    </aside>
  );
}
