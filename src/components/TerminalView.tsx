import { Channel } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { FitAddon } from "@xterm/addon-fit";
import { ISearchOptions, SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import "../polish.css";
import { useEffect, useRef, useState } from "react";
import { api, errorText, isTermOnly, Progress, protocolOf } from "../api";
import { I } from "../icons";
import { openTerminalLink } from "../openLink";
import { showMessage } from "../promptText";
import { useStore } from "../store";
import { useFileDrop } from "../useFileDrop";
import { copyText, pasteText } from "../clipboard";
import { usePrefs } from "../settings";
import { useTermBus } from "../termBus";
import { lastLines, openAi, useAiTermReader } from "../features/ai/api";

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

/** Quotes a path for the shell prompt (single quotes; a ' inside becomes '\''). */
const shellQuote = (p: string) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/**
 * The whole scrollback as plain text. Uses the normal buffer, so a full-screen app
 * (vim, htop) on the alternate screen doesn't hide the shell history. Soft-wrapped
 * rows are joined back into one line.
 */
function scrollbackText(term: Terminal): string {
  const b = term.buffer.normal;
  const out: string[] = [];
  for (let i = 0; i < b.length; i++) {
    const line = b.getLine(i);
    if (!line) continue;
    const t = line.translateToString(true);
    if (line.isWrapped && out.length) out[out.length - 1] += t;
    else out.push(t);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join("\n") + "\n";
}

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
  /** After a dropped connection (see "Auto-reconnect" below): forget the dead channel / open a new one. */
  const lostRef = useRef<() => void>(() => {});
  const reopenRef = useRef<() => void>(() => {});
  /** A plain shell whose connection came back: the next key (or the button) opens a fresh shell. */
  const [needShell, setNeedShell] = useState(false);
  const needShellRef = useRef(false);
  const ctrlRef = useRef(false);
  const [ctrl, setCtrl] = useState(false);
  /** Right-click menu position (Copy / Paste / Select all / Clear). */
  const [menu, setMenu] = useState<{ x: number; y: number; sel: boolean } | null>(null);
  const setCtrlBoth = (v: boolean) => ((ctrlRef.current = v), setCtrl(v));
  const searchRef = useRef<SearchAddon | null>(null);
  /** Find bar (Ctrl+Shift+F / Cmd+F): query, case toggle, "3/12" result counter. */
  const [find, setFind] = useState(false);
  const [query, setQuery] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [hits, setHits] = useState<{ index: number; count: number } | null>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const openFind = () => {
    setFind(true);
    requestAnimationFrame(() => (findInput.current?.focus(), findInput.current?.select()));
  };

  useEffect(() => {
    const term = new Terminal({
      fontFamily: '"nanoTunnel Mono", "JetBrainsMono Nerd Font", "JetBrains Mono", Menlo, Consolas, monospace',
      fontSize: usePrefs.getState().termFontSize,
      cursorBlink: true,
      scrollback: 10000,
      theme: termTheme(usePrefs.getState().resolved),
      // Search highlights use the decoration API, which xterm still marks as proposed.
      allowProposedApi: true,
      // OSC 8 hyperlinks: the visible text can differ from the target, so always ask first.
      linkHandler: { activate: (_e, uri) => void openTerminalLink(uri, { confirm: true }), allowNonHttpProtocols: false },
    });
    // Copy: Ctrl+Shift+C (Cmd+C on macOS), or plain Ctrl+C while text is selected
    // (like Windows Terminal; without a selection Ctrl+C still interrupts).
    // Paste: Ctrl+Shift+V (Cmd+V on macOS), Shift+Insert, or the right-click menu.
    // Plain Ctrl+V is left to the shell/vim (visual block, literal next).
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const ctrlShift = ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey;
      const cmd = isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey;
      if (ev.code === "KeyF" && (ctrlShift || cmd)) {
        ev.preventDefault();
        openFind();
        return false;
      }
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
    const search = new SearchAddon();
    searchRef.current = search;
    term.loadAddon(search);
    const onHits = search.onDidChangeResults((r) => setHits(r.resultCount > 0 ? { index: r.resultIndex, count: r.resultCount } : { index: -1, count: 0 }));
    // Plain URLs in the output: the visible text is the target, so they open on click.
    term.loadAddon(new WebLinksAddon((_e, uri) => void openTerminalLink(uri)));
    term.open(host.current!);
    fit.fit();

    let id: number | null = null;
    let disposed = false;
    // Telnet and serial profiles: no SSH connection behind the tab; a key press reopens.
    const profile = () => useStore.getState().servers.find((s) => s.id === serverId);
    const raw = isTermOnly(profile());
    // The sidebar dot follows whether the Telnet socket / serial port is really open.
    const markRaw = (down: boolean) => {
      if (!raw) return;
      useStore.setState((st) => (st.live[serverId] ? { live: { ...st.live, [serverId]: { ...st.live[serverId], rawDown: down } } } : {}));
    };
    const offerReopen = (what: string) => {
      markRaw(true);
      needShellRef.current = true;
      term.write(`\x1b[2m[press any key to ${what}]\x1b[0m\r\n`);
    };

    const onOut = (m: OutMsg) => {
      if (m instanceof ArrayBuffer) term.write(new Uint8Array(m));
      else if (m instanceof Uint8Array) term.write(m);
      else if (Array.isArray(m)) term.write(new Uint8Array(m));
      else {
        term.write(`\r\n\x1b[2m[session ended${m.exit != null ? `, exit ${m.exit}` : ""}]\x1b[0m\r\n`);
        if (raw) {
          if (id != null) api.closeTerminal(id).catch(() => {});
          id = idRef.current = null;
          offerReopen("reconnect");
        }
      }
    };

    // A fresh Channel per shell: a Channel numbers its messages, so it can't be reused
    // by a second terminal_open after a reconnect.
    const newOut = () => {
      const out = new Channel<OutMsg>();
      out.onmessage = onOut;
      return out;
    };
    const openAny = async (): Promise<number> => {
      const p = profile();
      if (p && protocolOf(p) === "telnet") {
        // Auto-login only when the profile has a user; the password comes from the keychain.
        const pw = p.user ? await api.getSecret(p.id).catch(() => null) : null;
        return api.openTelnet(p.host, p.port, term.cols, term.rows, newOut(), p.user, pw);
      }
      if (p && protocolOf(p) === "serial") {
        if (!p.serial?.path) throw new Error("No serial port set. Edit this profile and pick one.");
        return api.openSerial(p.serial, newOut());
      }
      return api.openTerminal(serverId, term.cols, term.rows, newOut(), persist, styled);
    };
    const openShell = (first: boolean) => openAny()
      .then((tid) => {
        if (disposed) api.closeTerminal(tid);
        else {
          id = idRef.current = tid;
          markRaw(false);
          if (first && initialInput) api.writeTerminal(tid, initialInput);
        }
      })
      .catch((e) => {
        const msg = errorText(e);
        term.write(`\x1b[31m${msg}\x1b[0m\r\n`);
        if (raw) return offerReopen("retry");
        // OpenSSH allows MaxSessions (default 10) channels per connection; all tabs,
        // the monitor and open views share one connection.
        if (/ConnectFailed|open channel/i.test(msg))
          term.write(
            "\x1b[2mThe server refused another session on this connection. OpenSSH allows 10 per connection by default\r\n" +
              "(sshd_config MaxSessions); every shell tab and open view uses one. Close a tab, or raise MaxSessions.\x1b[0m\r\n",
          );
      });
    openShell(true);
    lostRef.current = () => {
      if (id != null) api.closeTerminal(id).catch(() => {}); // only frees the local bookkeeping
      id = idRef.current = null;
    };
    reopenRef.current = () => void openShell(false);

    termRef.current = term;
    const onData = term.onData((d) => {
      if (id == null) {
        if (needShellRef.current) ((needShellRef.current = false), setNeedShell(false), reopenRef.current());
        return;
      }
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
      onHits.dispose();
      if (id != null) api.closeTerminal(id);
      term.dispose();
    };
  }, [serverId]);

  // Auto-reconnect (src/reconnect.ts): when the connection drops, say so; when it is back
  // (a new `gen`), a persistent session reattaches by itself, and a plain shell, whose
  // processes died with the connection, waits for a key press or the button.
  const connState = useStore((s) => s.live[serverId]?.state);
  const gen = useStore((s) => s.live[serverId]?.gen);
  const lastGen = useRef(gen);
  const wasLost = useRef(false);
  useEffect(() => {
    if (connState === "reconnecting" && !wasLost.current) {
      wasLost.current = true;
      lostRef.current();
      termRef.current?.write("\r\n\x1b[33m[connection lost, reconnecting…]\x1b[0m\r\n");
    }
  }, [connState]);
  useEffect(() => {
    if (gen === lastGen.current) return;
    lastGen.current = gen;
    if (!wasLost.current) return;
    wasLost.current = false;
    if (persist) {
      termRef.current?.write("\x1b[32m[reconnected, reattaching session]\x1b[0m\r\n");
      reopenRef.current();
    } else {
      termRef.current?.write("\x1b[32m[reconnected]\x1b[0m\x1b[2m The old shell ended with the connection. Press any key for a new one.\x1b[0m\r\n");
      needShellRef.current = true;
      setNeedShell(true);
    }
  }, [gen, persist]);
  const reconnectShell = () => {
    needShellRef.current = false;
    setNeedShell(false);
    reopenRef.current();
    termRef.current?.focus();
  };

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
  // Snippets type into the tab shown last on this server (src/termBus.ts).
  useTermBus(serverId, visible, termRef, idRef);
  useAiTermReader(serverId, visible, termRef); // "Last output" in the AI drawer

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

  const searchOpts = (incremental = false): ISearchOptions => ({
    caseSensitive: matchCase,
    incremental,
    decorations: {
      matchBackground: "#6b5a1a", matchOverviewRuler: "#ffcb52",
      activeMatchBackground: "#b35c00", activeMatchColorOverviewRuler: "#ff9a4a",
    },
  });
  const findStep = (back: boolean, q = query, incremental = false) => {
    const s = searchRef.current;
    if (!s) return;
    if (!q) return s.clearDecorations(), setHits(null);
    if (back) s.findPrevious(q, searchOpts());
    else s.findNext(q, searchOpts(incremental));
  };
  // Re-run when the case toggle flips so the highlights match it.
  useEffect(() => void (find && query && findStep(false, query, true)), [matchCase]);
  const closeFind = () => {
    setFind(false);
    setHits(null);
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  };
  useEffect(() => void (!visible && find && closeFind()), [visible]);

  /** "Save output…": the scrollback as a text file on this computer. */
  const saveOutput = async (t: Terminal) => {
    const text = scrollbackText(t);
    const name = (useStore.getState().servers.find((s) => s.id === serverId)?.name ?? "terminal").replace(/[^\w.-]+/g, "_");
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
    const path = await save({ title: "Save terminal output", defaultPath: `${name}-${stamp}.txt`, filters: [{ name: "Text", extensions: ["txt", "log"] }] }).catch(() => null);
    if (!path) return;
    await api.localWriteText(path, text).catch((e) => showMessage(`Could not save the output: ${errorText(e)}`));
  };

  // Files dropped on the terminal: upload to the home folder, then type their quoted
  // remote paths at the prompt (no Enter), ready for a command like `tar xf`.
  const wrap = useRef<HTMLDivElement>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  // Uploads need SFTP, so dropping files works on SSH terminals only.
  const termOnly = useStore((s) => isTermOnly(s.servers.find((x) => x.id === serverId)));
  const dropOver = useFileDrop(wrap, visible && !termOnly, async (paths) => {
    if (uploading) return;
    const done: string[] = [];
    const errors: string[] = [];
    try {
      const home = (await api.listDir(serverId, "")).path;
      for (const [i, local] of paths.entries()) {
        const name = local.split(/[\\/]/).pop()!;
        const label = `${name}${paths.length > 1 ? ` (${i + 1}/${paths.length})` : ""}`;
        setUploading(`Uploading ${label}…`);
        const ch = new Channel<Progress>();
        ch.onmessage = (p) => setUploading(`Uploading ${label} ${p.total ? Math.round((p.done / p.total) * 100) : 0}%`);
        try {
          done.push(await api.upload(serverId, local, home, ch));
        } catch (e) {
          errors.push(`${name}: ${errorText(e)}`);
        }
      }
    } catch (e) {
      errors.push(errorText(e));
    }
    setUploading(null);
    if (done.length && idRef.current != null) api.writeTerminal(idRef.current, done.map(shellQuote).join(" ") + " ");
    termRef.current?.focus();
    if (errors.length) showMessage(`Upload failed:\n${errors.join("\n")}`);
  });

  const send = (seq: string) => {
    if (idRef.current != null) api.writeTerminal(idRef.current, seq);
    termRef.current?.focus();
  };

  return (
    <>
      <div className={`term-wrap${dropOver ? " drop-over" : ""}`} ref={wrap} style={{ display: visible ? "flex" : "none" }}>
        <div className="terminal-host" ref={host} />
        {needShell && (
          <div className="banner warn term-reconnect">
            <span className="grow">Connection lost. The server is back.</span>
            <button className="primary" onClick={reconnectShell}>Reconnect shell</button>
          </div>
        )}
        {find && (
          <div className="term-find" role="search">
            <input
              ref={findInput}
              value={query}
              placeholder="Find"
              spellCheck={false}
              onChange={(e) => (setQuery(e.target.value), findStep(false, e.target.value, true))}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.preventDefault(), findStep(e.shiftKey));
                else if (e.key === "Escape") (e.preventDefault(), closeFind());
              }}
            />
            <span className="count">{hits ? (hits.count ? `${hits.index + 1}/${hits.count}` : "no matches") : ""}</span>
            <button className={matchCase ? "on" : ""} title="Match case" aria-pressed={matchCase} onClick={() => setMatchCase(!matchCase)}>Aa</button>
            <button title="Previous (Shift+Enter)" onClick={() => findStep(true)}>↑</button>
            <button title="Next (Enter)" onClick={() => findStep(false)}>↓</button>
            <button title="Close (Escape)" onClick={closeFind}><I n="close" /></button>
          </div>
        )}
        {uploading && <div className="term-upload">{uploading}</div>}
      </div>
      {menu && (
        <div className="term-menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()} role="menu">
          <button disabled={!menu.sel} onClick={menuAction((t) => copyText(t.getSelection()).then(() => t.clearSelection(), () => {}))}>
            Copy <kbd>{shortcut("C")}</kbd>
          </button>
          <button onClick={menuAction((t) => pasteInto(t))}>Paste <kbd>{shortcut("V")}</kbd></button>
          <hr />
          <button onClick={menuAction(() => openFind())}>Find… <kbd>{isMac ? "⌘F" : "Ctrl+Shift+F"}</kbd></button>
          <button onClick={menuAction((t) => t.selectAll())}>Select all</button>
          <button onClick={menuAction((t) => void saveOutput(t))}>Save output…</button>
          <button onClick={menuAction((t) => openAi({ serverId, context: t.hasSelection() ? t.getSelection() : lastLines(t, 100) }))}
            title="Opens the AI drawer with this text; nothing is sent until you press Send">
            {menu.sel ? "Explain selection with AI…" : "Explain last output with AI…"}
          </button>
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
