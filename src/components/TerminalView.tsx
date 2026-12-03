import { Channel } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { api, errorText } from "../api";
import { copyText, pasteText } from "../clipboard";
import { usePrefs } from "../settings";

const darkTheme = {
  background: "#080b10",
  foreground: "#d7e0ea",
  cursor: "#3df5a0",
  cursorAccent: "#080b10",
  selectionBackground: "#1f3b5c",
  black: "#0f141c", red: "#ff5c6c", green: "#3df5a0", yellow: "#ffcb52",
  blue: "#4da3ff", magenta: "#c08cff", cyan: "#33d6ff", white: "#d7e0ea",
  brightBlack: "#5c6b7e", brightRed: "#ff8a96", brightGreen: "#8affc8", brightYellow: "#ffe08a",
  brightBlue: "#8cc4ff", brightMagenta: "#dcbcff", brightCyan: "#8ae8ff", brightWhite: "#ffffff",
};
const lightTheme = {
  background: "#fbfcfe",
  foreground: "#1b2430",
  cursor: "#0f9a57",
  cursorAccent: "#fbfcfe",
  selectionBackground: "#cfe3ff",
  black: "#1b2430", red: "#cf2234", green: "#0f8a4e", yellow: "#9a6400",
  blue: "#1f6feb", magenta: "#7c3aed", cyan: "#0587a8", white: "#8a95a5",
  brightBlack: "#5d6a7c", brightRed: "#e0394b", brightGreen: "#12a65c", brightYellow: "#b37800",
  brightBlue: "#3b82f6", brightMagenta: "#9061f9", brightCyan: "#0a9cc2", brightWhite: "#3a4554",
};
const termTheme = (t: "dark" | "light") => (t === "light" ? lightTheme : darkTheme);

type OutMsg = ArrayBuffer | Uint8Array | number[] | { exit: number | null };

// Keys a phone keyboard lacks. Sequences are what xterm itself sends.
const KEYS: [string, string][] = [
  ["Esc", "\x1b"], ["Tab", "\t"], ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["←", "\x1b[D"], ["→", "\x1b[C"],
  ["Home", "\x1b[H"], ["End", "\x1b[F"], ["PgUp", "\x1b[5~"], ["PgDn", "\x1b[6~"], ["|", "|"], ["~", "~"], ["/", "/"], ["-", "-"],
];
const isTouch = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** Ctrl+letter → control byte (Ctrl+C = 0x03 …). */
const ctrlOf = (d: string) => {
  const c = d.toUpperCase().charCodeAt(0);
  return d.length === 1 && c >= 64 && c <= 95 ? String.fromCharCode(c - 64) : d;
};

/** Pastes the clipboard as if typed; xterm wraps it in bracketed-paste markers when the app asked for that. */
function pasteInto(term: Terminal) {
  pasteText().then((t) => t && term.paste(t), () => {});
}

/** One interactive shell: a PTY channel on the server's shared SSH connection. */
/** `initialInput` is typed into the shell once it opens (e.g. "docker exec -it … sh\n"). */
/** `persist` runs the shell inside that kept session (nt-keeper/tmux/screen), so it survives closing the tab. */
/** `styled` starts the styled shell from ~/.nanotunnel instead of the plain login shell. */
export function TerminalView({ serverId, visible, initialInput, persist, styled }: {
  serverId: string; visible: boolean; initialInput?: string; persist?: string; styled?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const idRef = useRef<number | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const ctrlRef = useRef(false);
  const [ctrl, setCtrl] = useState(false);
  /** Right-click menu position (Copy / Paste / Select all / Clear). */
  const [menu, setMenu] = useState<{ x: number; y: number; sel: boolean } | null>(null);
  const setCtrlBoth = (v: boolean) => ((ctrlRef.current = v), setCtrl(v));

  useEffect(() => {
    const term = new Terminal({
      fontFamily: '"nanoTunnel Mono", "JetBrainsMono Nerd Font", "JetBrains Mono", Menlo, Consolas, monospace',
      fontSize: usePrefs.getState().termFontSize,
      cursorBlink: true,
      scrollback: 10000,
      theme: termTheme(usePrefs.getState().resolved),
    });
    // Copy: Ctrl+Shift+C (Cmd+C on macOS), or plain Ctrl+C while text is selected
    // (like Windows Terminal; without a selection Ctrl+C still interrupts).
    // Paste: Ctrl+Shift+V (Cmd+V on macOS), Shift+Insert, or the right-click menu.
    // Plain Ctrl+V is left to the shell/vim (visual block, literal next).
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const ctrlShift = ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey;
      const cmd = isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey;
      if (ev.code === "KeyC" && (ctrlShift || cmd || (ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey && term.hasSelection()))) {
        ev.preventDefault();
        if (term.hasSelection()) copyText(term.getSelection()).then(() => term.clearSelection(), () => {});
        return false;
      }
      if ((ev.code === "KeyV" && (ctrlShift || cmd)) || (ev.code === "Insert" && ev.shiftKey && !ev.ctrlKey)) {
        ev.preventDefault();
        pasteInto(term);
        return false;
      }
      // Zoom: Ctrl + / Ctrl − / Ctrl 0 (and Ctrl + wheel). Shared by all terminals, remembered.
      if (!ev.ctrlKey || ev.altKey || ev.metaKey) return true;
      const zoom = usePrefs.getState().zoomTerminal;
      if (ev.key === "=" || ev.key === "+") return zoom(1), ev.preventDefault(), false;
      if (ev.key === "-" || ev.key === "_") return zoom(-1), ev.preventDefault(), false;
      if (ev.key === "0") return zoom("reset"), ev.preventDefault(), false;
      return true;
    });
    const onWheel = (ev: WheelEvent) => {
      if (!ev.ctrlKey) return;
      ev.preventDefault();
      usePrefs.getState().zoomTerminal(ev.deltaY < 0 ? 1 : -1);
    };
    const hostEl = host.current!;
    hostEl.addEventListener("wheel", onWheel, { passive: false, capture: true });
    const onContext = (ev: MouseEvent) => {
      ev.preventDefault();
      setMenu({ x: ev.clientX, y: ev.clientY, sel: term.hasSelection() });
    };
    hostEl.addEventListener("contextmenu", onContext);
    const fit = new FitAddon();
    fitRef.current = fit;
    term.loadAddon(fit);
    term.open(host.current!);
    fit.fit();

    let id: number | null = null;
    let disposed = false;

    const out = new Channel<OutMsg>();
    out.onmessage = (m) => {
      if (m instanceof ArrayBuffer) term.write(new Uint8Array(m));
      else if (m instanceof Uint8Array) term.write(m);
      else if (Array.isArray(m)) term.write(new Uint8Array(m));
      else term.write(`\r\n\x1b[2m[session ended${m.exit != null ? `, exit ${m.exit}` : ""}]\x1b[0m\r\n`);
    };

    api
      .openTerminal(serverId, term.cols, term.rows, out, persist, styled)
      .then((tid) => {
        if (disposed) api.closeTerminal(tid);
        else {
          id = idRef.current = tid;
          if (initialInput) api.writeTerminal(tid, initialInput);
        }
      })
      .catch((e) => {
        const msg = errorText(e);
        term.write(`\x1b[31m${msg}\x1b[0m\r\n`);
        // OpenSSH allows MaxSessions (default 10) channels per connection; all tabs,
        // the monitor and open views share one connection.
        if (/ConnectFailed|open channel/i.test(msg))
          term.write(
            "\x1b[2mThe server refused another session on this connection. OpenSSH allows 10 per connection by default\r\n" +
              "(sshd_config MaxSessions); every shell tab and open view uses one. Close a tab, or raise MaxSessions.\x1b[0m\r\n",
          );
      });

    termRef.current = term;
    const onData = term.onData((d) => {
      if (id == null) return;
      if (ctrlRef.current) {
        setCtrlBoth(false);
        d = ctrlOf(d);
      }
      api.writeTerminal(id, d);
    });
    const onResize = term.onResize(({ cols, rows }) => id != null && api.resizeTerminal(id, cols, rows));

    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => host.current?.offsetParent && fit.fit());
    });
    ro.observe(host.current!);

    return () => {
      disposed = true;
      hostEl.removeEventListener("wheel", onWheel, { capture: true });
      hostEl.removeEventListener("contextmenu", onContext);
      ro.disconnect();
      onData.dispose();
      onResize.dispose();
      if (id != null) api.closeTerminal(id);
      term.dispose();
    };
  }, [serverId]);

  // Font size / theme changes from Settings or Ctrl +/− apply live; re-fit so the PTY gets the new cols/rows.
  const fontSize = usePrefs((p) => p.termFontSize);
  const resolved = usePrefs((p) => p.resolved);
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    term.options.theme = termTheme(resolved);
    if (host.current?.offsetParent) requestAnimationFrame(() => fitRef.current?.fit());
  }, [fontSize, resolved]);

  // Re-fit when a hidden tab becomes visible (it had zero size while hidden), and take
  // the keyboard so a new/switched-to tab can be typed in right away (not on touch
  // screens: that would pop up the on-screen keyboard on every tab switch).
  useEffect(() => {
    if (visible)
      requestAnimationFrame(() => {
        fitRef.current?.fit();
        if (!isTouch) termRef.current?.focus();
      });
  }, [visible]);

  // Close the right-click menu on any outside click, Escape, or when the tab is hidden.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
    };
  }, [menu]);
  useEffect(() => void (!visible && setMenu(null)), [visible]);

  const menuAction = (f: (t: Terminal) => void) => (e: React.MouseEvent) => {
    e.preventDefault();
    setMenu(null);
    const t = termRef.current;
    if (t) (f(t), t.focus());
  };
  const shortcut = (k: string) => (isMac ? `⌘${k}` : `Ctrl+Shift+${k}`);

  const send = (seq: string) => {
    if (idRef.current != null) api.writeTerminal(idRef.current, seq);
    termRef.current?.focus();
  };

  return (
    <>
      <div className="terminal-host" ref={host} style={{ display: visible ? "block" : "none" }} />
      {menu && (
        <div className="term-menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()} role="menu">
          <button disabled={!menu.sel} onClick={menuAction((t) => copyText(t.getSelection()).then(() => t.clearSelection(), () => {}))}>
            Copy <kbd>{shortcut("C")}</kbd>
          </button>
          <button onClick={menuAction((t) => pasteInto(t))}>Paste <kbd>{shortcut("V")}</kbd></button>
          <hr />
          <button onClick={menuAction((t) => t.selectAll())}>Select all</button>
          <button onClick={menuAction((t) => t.clear())}>Clear scrollback</button>
        </div>
      )}
      {isTouch && visible && (
        <div className="keybar" onMouseDown={(e) => e.preventDefault() /* keep the keyboard open */}>
          <button className={ctrl ? "on" : ""} onClick={() => (setCtrlBoth(!ctrl), termRef.current?.focus())}>Ctrl</button>
          {KEYS.map(([label, seq]) => (
            <button key={label} onClick={() => send(seq)}>{label}</button>
          ))}
          <button onClick={() => termRef.current && pasteInto(termRef.current)}>Paste</button>
        </div>
      )}
    </>
  );
}
