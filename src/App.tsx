import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import { api, authFor, endpointLabel, errorText, isTermOnly, protocolOf, ServerProfile } from "./api";
import { isAndroid } from "./androidFiles";
import { Dashboard } from "./components/Dashboard";
import { I } from "./icons";
import { SettingsDialog } from "./components/SettingsDialog";
import { UpdateNotice } from "./updater";
import { usePrefs } from "./settings";
import { ConnectDialog, HostKeyDialog, ImportDialog, ServerForm } from "./components/Dialogs";
import { FileManager } from "./components/FileManager";
import { Tunnels } from "./components/Tunnels";
import { TerminalView } from "./components/TerminalView";
import { PersistBanner, PersistMenu } from "./components/PersistentSessions";
import { ServerHomeDialog } from "./components/ServerHome";
import { Live, useStore } from "./store";
import { AlertsSettings, AlertsView, AlertToasts, startAlertEngine } from "./features/alerts";
import { cleanupAlertsBeforeRemove } from "./features/alerts/cleanup";
import { CronView } from "./features/cron/CronView";
import { DockerView } from "./features/docker/DockerView";
import { LogsView } from "./features/logs/LogsView";
import { SystemView } from "./features/sysinfo/SystemView";
import { ask } from "./ask";
import { isFtp } from "./ftpApi";
import { ReconnectBanner } from "./components/ReconnectBanner";
import { startReconnector } from "./reconnect";
import { promptText, showMessage } from "./promptText";
import { Sidebar, useSidebarStyle } from "./components/Sidebar";
import { CommandPalette, registerPaletteItems } from "./components/CommandPalette";
import { registerSnippetPalette, RunOnServersHost, SnippetsButton } from "./features/snippets";
import { AiPanel, AskAiButton, registerAiPalette } from "./features/ai";

/** Shell tabs per server; see TerminalTabs. */
const MAX_TABS = 8;

function StatusDot({ live }: { live?: Live }) {
  return <span className={`dot ${live?.rawDown ? "error" : live?.state ?? "disconnected"}`} />;
}

/** Terminal tabs for one connected server. Tabs stay mounted while hidden. */
function TerminalTabs({ serverId, visible }: { serverId: string; visible: boolean }) {
  const server = useStore((s) => s.servers.find((x) => x.id === serverId));
  const [home, setHome] = useState<"sessions" | "look" | null>(null);
  // `persist`: the tab runs inside that kept session (nt-keeper, tmux or screen) on the server.
  // `styled` is fixed per tab when it opens; changing the look restarts plain tabs (restyle).
  // `label` stays the same when a tab is restarted with a new look (its key `n` changes).
  // `name`: the user's own tab name (double-click / right-click); kept through restyle and
  // reconnects like `label`. For persistent tabs it is only the tab's label, not the session's.
  type Tab = { n: number; label: number; persist?: string; styled?: boolean; name?: string };
  const [tabs, setTabs] = useState<Tab[]>(() => [{ n: 1, label: 1, styled: server?.styledShell }]);
  const [active, setActive] = useState(1);
  const counter = useRef(1);
  // OpenSSH allows 10 channels per connection (MaxSessions) and the monitor and open
  // views use some too, so shells stop at MAX_TABS instead of failing at random.
  // Telnet / serial tabs are separate sockets/ports: no SSH session limit, no persistence.
  const termOnly = isTermOnly(server);
  const atCap = !termOnly && tabs.length >= MAX_TABS;
  const add = (persist?: string, have = tabs.length) => {
    if (!termOnly && have >= MAX_TABS) return false;
    const n = ++counter.current;
    setTabs((ts) => [...ts, { n, label: n, persist, styled: server?.styledShell }]);
    setActive(n);
    return true;
  };
  // "New terminal tab" in the command palette, for the selected server only.
  const addRef = useRef(add);
  addRef.current = add;
  const atCapRef = useRef(atCap);
  atCapRef.current = atCap;
  useEffect(() => registerPaletteItems(`terminal-tabs:${serverId}`, () =>
    useStore.getState().selected !== serverId ? [] : [{
      id: "new-tab", group: "Actions", label: "New terminal tab", icon: "terminal", keywords: "shell",
      hint: atCapRef.current ? `limit of ${MAX_TABS} reached` : undefined,
      run: () => (useStore.getState().setView("terminal"), addRef.current()),
    }]), [serverId]);
  /** Reattach: switch to the tab if that session is already open here, else open one. */
  const attach = (names: string[]) => {
    let have = tabs.length;
    for (const name of names) {
      const open = tabs.find((t) => t.persist === name);
      if (open) setActive(open.n);
      else if (add(name, have)) have++;
    }
  };
  const close = (t: number) => {
    const rest = tabs.filter((x) => x.n !== t);
    setTabs(rest);
    if (active === t && rest.length) setActive(rest[rest.length - 1].n);
  };
  const openNames = tabs.flatMap((t) => (t.persist ? [t.persist] : []));
  // Keep the active tab in view when it changes (new tab, reattach, switching).
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>("[data-active]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, tabs.length]);
  /**
   * The shell look changed: restart the plain shells with it (a new key remounts the
   * terminal: old channel closed, new one opened). Persistent sessions are left alone,
   * their shell keeps running on the server with the look it started with.
   */
  const restyle = async (styled: boolean) => {
    const plain = tabs.filter((t) => !t.persist);
    if (!plain.length) return;
    if (!(await ask(
      `Apply the new look to the ${plain.length} open shell${plain.length > 1 ? "s" : ""} now?\n\n` +
        "They restart, so anything running in them stops. Persistent sessions keep running unchanged.",
      { ok: "Restart shells" },
    ))) return;
    const renum = new Map<number, number>();
    for (const t of plain) renum.set(t.n, ++counter.current);
    setTabs((ts) => ts.map((t) => (renum.has(t.n) ? { ...t, n: renum.get(t.n)!, styled } : t)));
    setActive((a) => renum.get(a) ?? a);
    setRenaming(null);
  };
  // Tab names: inline (double-click) or from the right-click menu. Empty = default label.
  const [renaming, setRenaming] = useState<number | null>(null);
  const [tabMenu, setTabMenu] = useState<{ n: number; x: number; y: number } | null>(null);
  const defaultLabel = (t: Tab) => t.persist ?? `shell ${t.label}`;
  const tabLabel = (t: Tab) => t.name ?? defaultLabel(t);
  const setName = (n: number, v: string) => {
    const name = v.trim().slice(0, 64) || undefined;
    setTabs((ts) => ts.map((t) => (t.n === n ? { ...t, name } : t)));
  };
  const renameViaPrompt = async (n: number) => {
    const t = tabs.find((x) => x.n === n);
    if (!t) return;
    const v = await promptText(
      t.persist ? `Tab name (only this tab's label; to rename the session "${t.persist}" itself, use Sessions). Leave empty for the default.`
        : "Tab name. Leave empty for the default.",
      { title: "Rename tab", value: tabLabel(t), placeholder: defaultLabel(t), ok: "Rename" },
    );
    if (v !== null) setName(n, v);
  };
  useEffect(() => {
    if (!tabMenu) return;
    const off = () => setTabMenu(null);
    const key = (e: KeyboardEvent) => e.key === "Escape" && off();
    document.addEventListener("mousedown", off);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", off);
    return () => {
      document.removeEventListener("mousedown", off);
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", off);
    };
  }, [tabMenu]);
  const tabTitle = (t: Tab) => t.persist
    ? `${tabLabel(t)}\nPersistent session "${t.persist}" on the server: keeps running after you close this tab, disconnect or quit.\n` +
      "Double-click or right-click to rename this tab (label only; rename the session itself under Sessions)."
    : `${tabLabel(t)}\nDouble-click or right-click to rename this tab.`;
  return (
    <div className="term-tabs" style={{ display: visible ? "flex" : "none" }}>
      <div className="tabbar">
        {/* Tabs shrink, then scroll sideways; the tools on the right always stay reachable. */}
        <div className="tab-strip" ref={strip} onWheel={(e) => {
          if (strip.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) strip.current.scrollLeft += e.deltaY;
        }}>
        {tabs.map((t) => renaming === t.n ? (
          // Not a <button> while editing: an input inside a button can't be clicked into.
          <div key={t.n} data-active={t.n === active || undefined} className={`tab ${t.n === active ? "active" : ""} ${t.persist ? "persistent" : ""}`}>
            <I n={t.persist ? "pin" : "terminal"} />
            <input className="tab-rename" autoFocus defaultValue={tabLabel(t)} placeholder={defaultLabel(t)} maxLength={64}
              spellCheck={false} aria-label="Tab name" onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                else if (e.key === "Escape") (e.preventDefault(), (e.currentTarget.dataset.cancel = "1"), e.currentTarget.blur());
              }}
              onBlur={(e) => {
                if (!e.currentTarget.dataset.cancel) setName(t.n, e.currentTarget.value);
                setRenaming(null);
              }} />
          </div>
        ) : (
          <button key={t.n} data-active={t.n === active || undefined} className={`tab ${t.n === active ? "active" : ""} ${t.persist ? "persistent" : ""}`} onClick={() => setActive(t.n)}
            onDoubleClick={() => (setActive(t.n), setRenaming(t.n))}
            onContextMenu={(e) => (e.preventDefault(), setTabMenu({ n: t.n, x: e.clientX, y: e.clientY }))}
            title={tabTitle(t)}>
            <I n={t.persist ? "pin" : "terminal"} /> <span className="tab-label">{tabLabel(t)}</span>
            <span className="x" title={t.persist ? "Detach (keeps running on the server)" : "Close"}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => (e.stopPropagation(), close(t.n))}><I n="close" /></span>
          </button>
        ))}
        </div>
        {tabMenu && (
          <div className="tab-menu" role="menu" style={{ left: tabMenu.x, top: tabMenu.y }} onMouseDown={(e) => e.stopPropagation()}>
            <button role="menuitem" onClick={() => (setTabMenu(null), void renameViaPrompt(tabMenu.n))}>Rename tab…</button>
            {tabs.find((t) => t.n === tabMenu.n)?.name !== undefined && (
              <button role="menuitem" onClick={() => (setTabMenu(null), setName(tabMenu.n, ""))}>Reset name</button>
            )}
            <button role="menuitem" onClick={() => (setTabMenu(null), close(tabMenu.n))}>
              {tabs.find((t) => t.n === tabMenu.n)?.persist ? "Detach tab" : "Close tab"}
            </button>
          </div>
        )}
        <div className="tab-tools">
        <button className="tab add" onClick={() => add()} disabled={atCap}
          title={atCap ? `${MAX_TABS} shells is the limit per server: OpenSSH allows 10 sessions per connection (MaxSessions), shared with monitoring and the other views. Close a tab to open another.` : "New shell on the same connection"}><I n="plus" /></button>
        {!termOnly && <>
        <PersistMenu serverId={serverId} openNames={openNames} onAttach={(name) => attach([name])} onSetup={() => setHome("sessions")}
          onRenamed={(from, to) => setTabs((ts) => ts.map((t) => (t.persist === from ? { ...t, persist: to } : t)))} />
        <button className="tab persist-btn" onClick={() => setHome("look")}
          title="Shell look and everything nanoTunnel keeps in ~/.nanotunnel on this server">
          <I n="brush" /> <span className="vl">Look</span>
        </button>
        </>}
        <SnippetsButton serverId={serverId} />
        <AskAiButton serverId={serverId} />
        <TermZoom />
        </div>
      </div>
      {!termOnly && <PersistBanner serverId={serverId} openNames={openNames} onAttach={attach} />}
      {tabs.map((t) => (
        <TerminalView key={t.n} serverId={serverId} visible={visible && t.n === active} persist={t.persist} styled={t.styled} />
      ))}
      {home && server && <ServerHomeDialog server={server} focus={home} onClose={() => setHome(null)} onApplied={restyle} />}
      {!tabs.length && <div className="empty">No shells open. <button onClick={() => add()}>Open one</button></div>}
    </div>
  );
}

/** Terminal font zoom, shown at the right of the shell tab bar (same as Ctrl +/−/0). */
function TermZoom() {
  const size = usePrefs((p) => p.termFontSize);
  const zoom = usePrefs((p) => p.zoomTerminal);
  return (
    <span className="term-zoom">
      <button onClick={() => zoom(-1)} title="Smaller text (Ctrl −)">A−</button>
      <button className="size" onClick={() => zoom("reset")} title="Reset (Ctrl 0)">{size}px</button>
      <button onClick={() => zoom(1)} title="Larger text (Ctrl +)">A+</button>
    </span>
  );
}

/** True on phone-sized screens (the Android build, or a very narrow window). */
function useNarrow() {
  const q = "(max-width: 700px)";
  const [narrow, setNarrow] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setNarrow(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return narrow;
}

export default function App() {
  const narrow = useNarrow();
  const sideStyle = useSidebarStyle();
  // On phones: either the server list or one server, full screen.
  const [showList, setShowList] = useState(true);
  const st = useStore();
  const [editing, setEditing] = useState<ServerProfile | "new" | null>(null);
  const [connecting, setConnecting] = useState<{ server: ServerProfile; error?: string } | null>(null);
  /** RDP profiles open in the system's Remote Desktop app: last result per profile. */
  const [rdp, setRdpState] = useState<Record<string, { ok?: string; err?: string; busy?: boolean }>>({});
  const setRdp = (id: string, v: { ok?: string; err?: string; busy?: boolean }) => setRdpState((r) => ({ ...r, [id]: v }));
  const [importing, setImporting] = useState(false);
  const [alertSettings, setAlertSettings] = useState(false);
  const [settings, setSettings] = useState(false);
  // In-app alert rules run on the metrics already streamed; no extra server traffic.
  useEffect(() => startAlertEngine(), []);
  // Auto-reconnect after a dropped connection (src/reconnect.ts).
  useEffect(() => startReconnector(), []);
  // Snippets and "Run on servers…" in the command palette (src/features/snippets).
  useEffect(() => registerSnippetPalette(), []);
  useEffect(() => registerAiPalette(), []);
  const [canRemember, setCanRemember] = useState(false);

  useEffect(() => {
    // VS Code sync (docs/SYNC.md): a round after the list loads and whenever the window gets focus.
    st.load().then(() => useStore.getState().sync(), console.error);
    const onFocus = () => void useStore.getState().sync();
    window.addEventListener("focus", onFocus);
    api.secretsAvailable().then(setCanRemember, () => setCanRemember(false));
    // Minimized window / backgrounded Android app → monitors pause (zero traffic).
    // Two signals: the webview's visibility and the native minimize state.
    let nativeHidden = false;
    const update = () => useStore.getState().setWindowHidden(document.hidden || nativeHidden);
    document.addEventListener("visibilitychange", update);
    const un = listen<boolean>("window-hidden", (e) => {
      nativeHidden = e.payload;
      update();
    });
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", onFocus);
      un.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const server = st.servers.find((s) => s.id === st.selected) ?? null;
  const live = server ? st.live[server.id] : undefined;
  /** Telnet / serial: only the terminal, no dashboard or other views. */
  const termOnly = isTermOnly(server);
  /** FTP / FTPS: only the Files view. */
  const filesOnly = isFtp(server);
  // Terminal tabs also stay mounted while a dropped connection is being re-established.
  const shellIds = Object.entries(st.live)
    .filter(([id, l]) => (l.state === "connected" || l.state === "reconnecting") && !isFtp(st.servers.find((x) => x.id === id)))
    .map(([id]) => id);

  /** A server waiting for its jump server to finish connecting. */
  const afterJump = useRef<ServerProfile | null>(null);
  useEffect(() => {
    const s = afterJump.current;
    const j = s?.jumpVia ? st.live[s.jumpVia] : undefined;
    if (!s || !j) return;
    if (j.state === "connected") (afterJump.current = null), startConnect(s);
    else if (j.state === "error") afterJump.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st.live]);

  /** Uses the saved secret if there is one; otherwise (or if it fails) asks. */
  const startConnect = async (s: ServerProfile): Promise<void> => {
    if (s.jumpVia && useStore.getState().live[s.jumpVia]?.state !== "connected") {
      const jump = st.servers.find((x) => x.id === s.jumpVia);
      if (!jump) return st.fail(s.id, "Its jump server was deleted; edit this server to pick another.");
      afterJump.current = s; // continued by the effect below once the jump server is up
      return startConnect(jump);
    }
    if (protocolOf(s) === "rdp") return void openRdp(s);
    // Telnet / serial: no SSH login; the terminal opens the socket or port itself.
    if (isTermOnly(s)) return void st.connect(s, { kind: "agent" });
    // Agent login needs nothing from the user; errors show on the server page.
    if (s.useAgent) return void st.connect(s, { kind: "agent" });
    const saved = canRemember ? await api.getSecret(s.id).catch(() => null) : null;
    if (saved !== null) {
      if (await st.connect(s, authFor(s, saved))) return;
      const err = useStore.getState().live[s.id]?.error;
      setConnecting({ server: s, error: `Saved credential did not work: ${err ?? "unknown error"}` });
      return;
    }
    setConnecting({ server: s });
  };

  /** RDP: start the system client (FreeRDP needs the password from us; others ask themselves). */
  const openRdp = async (s: ServerProfile, password?: string, remember?: boolean) => {
    setRdp(s.id, { busy: true });
    try {
      if (password === undefined && !isAndroid) {
        const c = await api.rdpClient();
        if (!c.name) return setRdp(s.id, { err: c.hint });
        if (c.needsPassword) {
          const saved = canRemember ? await api.getSecret(s.id).catch(() => null) : null;
          if (saved === null) return setRdp(s.id, {}), setConnecting({ server: s });
          password = saved;
        }
      }
      const r = await api.rdpOpen(s, password ?? null);
      if (remember && password && canRemember) api.setSecret(s.id, password).catch(() => {});
      setRdp(s.id, {
        ok: r.client
          ? `Opened in ${r.client}${r.tunnelId != null ? ` · through SSH (${r.address})` : ""}`
          : `Tunnel ready: point your RDP app at ${r.address}`,
      });
    } catch (e) {
      setRdp(s.id, { err: errorText(e) });
    }
  };

  const doConnect = async (secret: string, remember: boolean) => {
    const s = connecting!.server;
    setConnecting(null);
    if (protocolOf(s) === "rdp") return void openRdp(s, secret, remember);
    const ok = await st.connect(s, authFor(s, secret), remember ? { secret } : undefined);
    if (!ok) {
      const err = useStore.getState().live[s.id]?.error;
      // Wrong password: ask again right away instead of leaving a dead banner.
      if (err && /auth/i.test(err)) setConnecting({ server: s, error: err });
    }
  };

  const importServers = async (list: ServerProfile[]) => {
    setImporting(false);
    try {
      for (const s of list) await st.upsert(s);
    } catch (e) {
      showMessage(errorText(e));
    }
  };

  return (
    <div className={`app${narrow ? (showList ? " narrow show-list" : " narrow show-main") : ""}`} style={narrow ? undefined : sideStyle}>
      <Sidebar
        narrow={narrow}
        onPicked={() => setShowList(false)}
        onAddServer={() => setEditing("new")}
        onSshConfig={() => setImporting(true)}
        onAlertSettings={() => setAlertSettings(true)}
        onSettings={() => setSettings(true)}
      />

      <main className="main">
        {!server && (
          <div className="empty hero">
            <div className="hero-ico"><I n="server" /></div>
            <h1>No server selected</h1>
            <p>Add a server to open a terminal and watch its health. Nothing is installed on the server unless you opt in (then only in ~/.nanotunnel).</p>
            <button className="primary" onClick={() => setEditing("new")}><I n="plus" /> Add server</button>
          </div>
        )}

        {server && (
          <>
            <header className="toolbar">
              {narrow && <button className="back" onClick={() => setShowList(true)} aria-label="Back to servers"><I n="back" /></button>}
              <div className="title">
                <h2><StatusDot live={live} /> {server.name}</h2>
                <span className="sub">{endpointLabel(server)}</span>
              </div>
              {live?.state === "connected" && !termOnly && !filesOnly && (
                <nav className="views">
                  <button className={st.view === "terminal" ? "active" : ""} title="Terminal" onClick={() => st.setView("terminal")}><I n="terminal" /> <span className="vl">Terminal</span></button>
                  <button className={st.view === "dashboard" ? "active" : ""} title="Dashboard" onClick={() => st.setView("dashboard")}><I n="dashboard" /> <span className="vl">Dashboard</span></button>
                  <button className={st.view === "system" ? "active" : ""} title="System" onClick={() => st.setView("system")}><I n="linux" /> <span className="vl">System</span></button>
                  <button className={st.view === "docker" ? "active" : ""} title="Docker" onClick={() => st.setView("docker")}><I n="docker" /> <span className="vl">Docker</span></button>
                  <button className={st.view === "logs" ? "active" : ""} title="Logs" onClick={() => st.setView("logs")}><I n="fileText" /> <span className="vl">Logs</span></button>
                  <button className={st.view === "cron" ? "active" : ""} title="Cron" onClick={() => st.setView("cron")}><I n="clock" /> <span className="vl">Cron</span></button>
                  <button className={st.view === "files" ? "active" : ""} title="Files" onClick={() => st.setView("files")}><I n="folder" /> <span className="vl">Files</span></button>
                  <button className={st.view === "tunnels" ? "active" : ""} title="Tunnels" onClick={() => st.setView("tunnels")}><I n="tunnel" /> <span className="vl">Tunnels</span></button>
                  <button className={st.view === "alerts" ? "active" : ""} title="Alerts" onClick={() => st.setView("alerts")}><I n="bell" /> <span className="vl">Alerts</span></button>
                </nav>
              )}
              <div className="right">
                <button onClick={() => setEditing(server)} title="Edit"><I n="pencil" /></button>
                <button className="danger" title="Remove" onClick={async () => {
                  if (!(await ask(`Remove ${server.name} from nanoTunnel?`, { ok: "Remove" }))) return;
                  if (await cleanupAlertsBeforeRemove(server, live?.state === "connected")) st.remove(server.id);
                }}><I n="trash" /></button>
                {protocolOf(server) === "rdp" ? (
                  <button className="primary" disabled={rdp[server.id]?.busy} onClick={() => startConnect(server)}>
                    <I n="plug" /> {rdp[server.id]?.busy ? "Opening…" : "Open"}
                  </button>
                ) : live?.state === "connected" ? (
                  <button onClick={() => st.disconnect(server.id)}><I n="power" /> Disconnect</button>
                ) : (
                  <button className="primary" disabled={live?.state === "connecting"} onClick={() => startConnect(server)}>
                    <I n="plug" /> {live?.state === "connecting" ? "Connecting…" : "Connect"}
                  </button>
                )}
              </div>
            </header>

            <ReconnectBanner serverId={server.id} />
            {live?.error && live.state !== "reconnecting" && <div className="banner error">{live.error}</div>}
            {protocolOf(server) === "rdp" && rdp[server.id]?.err && <div className="banner error">{rdp[server.id].err}</div>}
            {protocolOf(server) === "rdp" && (
              <div className="empty"><I n="server" /> {rdp[server.id]?.ok ?? "Remote Desktop opens in your computer's RDP app."}</div>
            )}
            {protocolOf(server) !== "rdp" && live?.state !== "connected" && live?.state !== "connecting" && live?.state !== "reconnecting" && !live?.error && (
              <div className="empty"><I n="plug" /> Not connected.</div>
            )}
          </>
        )}

        {/* Keep every connected server's terminals mounted so switching servers never drops a shell. */}
        {shellIds.map((id) => (
          <TerminalTabs key={id} serverId={id} visible={id === st.selected && (st.view === "terminal" || isTermOnly(st.servers.find((x) => x.id === id)))} />
        ))}
        {server && !termOnly && !filesOnly && live?.state === "connected" && st.view === "dashboard" && <Dashboard live={live} serverId={server.id} />}
        {server && !termOnly && live?.state === "connected" && (st.view === "files" || filesOnly) && <FileManager key={server.id} serverId={server.id} />}
        {server && !termOnly && !filesOnly && live?.state === "connected" && st.view === "tunnels" && <Tunnels key={server.id} server={server} />}
        {server && !termOnly && !filesOnly && live?.state === "connected" && st.view === "system" && <SystemView key={server.id} serverId={server.id} />}
        {server && !termOnly && !filesOnly && live?.state === "connected" && st.view === "docker" && <DockerView key={server.id} serverId={server.id} />}
        {server && !termOnly && !filesOnly && live?.state === "connected" && st.view === "logs" && <LogsView key={server.id} serverId={server.id} />}
        {server && !termOnly && !filesOnly && live?.state === "connected" && st.view === "cron" && <CronView key={server.id} serverId={server.id} />}
        {server && !termOnly && !filesOnly && live?.state === "connected" && st.view === "alerts" && <AlertsView key={server.id} server={server} />}
      </main>

      {editing && (
        <ServerForm
          initial={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
          onSave={(s) => (st.upsert(s), setEditing(null))}
        />
      )}
      {connecting && (
        <ConnectDialog
          key={connecting.server.id + (connecting.error ?? "")}
          server={connecting.server}
          error={connecting.error}
          canRemember={canRemember}
          onClose={() => ((afterJump.current = null), setConnecting(null))}
          onConnect={doConnect}
        />
      )}
      {importing && <ImportDialog existing={st.servers} onClose={() => setImporting(false)} onImport={importServers} />}
      <HostKeyDialog />
      <CommandPalette onConnect={startConnect} onSettings={() => setSettings(true)} onAddServer={() => setEditing("new")} />
      <AlertToasts />
      <AiPanel />
      <RunOnServersHost />
      <UpdateNotice />
      {alertSettings && <AlertsSettings onClose={() => setAlertSettings(false)} />}
      {settings && <SettingsDialog onClose={() => setSettings(false)} onAlertSettings={() => setAlertSettings(true)} />}
    </div>
  );
}
