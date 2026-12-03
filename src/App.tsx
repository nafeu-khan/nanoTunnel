import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import { api, authFor, errorText, ServerProfile } from "./api";
import { Dashboard, level } from "./components/Dashboard";
import { I } from "./icons";
import { SettingsDialog } from "./components/SettingsDialog";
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

function StatusDot({ live }: { live?: Live }) {
  return <span className={`dot ${live?.state ?? "disconnected"}`} />;
}

/** Terminal tabs for one connected server. Tabs stay mounted while hidden. */
function TerminalTabs({ serverId, visible }: { serverId: string; visible: boolean }) {
  const server = useStore((s) => s.servers.find((x) => x.id === serverId));
  const [home, setHome] = useState<"sessions" | "look" | null>(null);
  // `persist`: the tab runs inside that kept session (nt-keeper, tmux or screen) on the server.
  // `styled` is fixed per tab when it opens; changing the look restarts plain tabs (restyle).
  // `label` stays the same when a tab is restarted with a new look (its key `n` changes).
  type Tab = { n: number; label: number; persist?: string; styled?: boolean };
  const [tabs, setTabs] = useState<Tab[]>(() => [{ n: 1, label: 1, styled: server?.styledShell }]);
  const [active, setActive] = useState(1);
  const counter = useRef(1);
  const add = (persist?: string) => {
    const n = ++counter.current;
    setTabs((ts) => [...ts, { n, label: n, persist, styled: server?.styledShell }]);
    setActive(n);
  };
  /** Reattach: switch to the tab if that session is already open here, else open one. */
  const attach = (names: string[]) => {
    for (const name of names) {
      const open = tabs.find((t) => t.persist === name);
      if (open) setActive(open.n);
      else add(name);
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
  };
  return (
    <div className="term-tabs" style={{ display: visible ? "flex" : "none" }}>
      <div className="tabbar">
        {/* Tabs shrink, then scroll sideways; the tools on the right always stay reachable. */}
        <div className="tab-strip" ref={strip} onWheel={(e) => {
          if (strip.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) strip.current.scrollLeft += e.deltaY;
        }}>
        {tabs.map((t) => (
          <button key={t.n} data-active={t.n === active || undefined} className={`tab ${t.n === active ? "active" : ""} ${t.persist ? "persistent" : ""}`} onClick={() => setActive(t.n)}
            title={t.persist ? `Persistent session "${t.persist}" on the server: keeps running after you close this tab, disconnect or quit` : undefined}>
            <I n={t.persist ? "pin" : "terminal"} /> <span className="tab-label">{t.persist ?? `shell ${t.label}`}</span>
            <span className="x" title={t.persist ? "Detach (keeps running on the server)" : "Close"}
              onClick={(e) => (e.stopPropagation(), close(t.n))}><I n="close" /></span>
          </button>
        ))}
        </div>
        <div className="tab-tools">
        <button className="tab add" onClick={() => add()} title="New shell on the same connection"><I n="plus" /></button>
        <PersistMenu serverId={serverId} openNames={openNames} onAttach={(name) => attach([name])} onSetup={() => setHome("sessions")} />
        <button className="tab persist-btn" onClick={() => setHome("look")}
          title="Shell look and everything nanoTunnel keeps in ~/.nanotunnel on this server">
          <I n="brush" /> <span className="vl">Look</span>
        </button>
        <TermZoom />
        </div>
      </div>
      <PersistBanner serverId={serverId} openNames={openNames} onAttach={attach} />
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
  // On phones: either the server list or one server, full screen.
  const [showList, setShowList] = useState(true);
  const st = useStore();
  const [editing, setEditing] = useState<ServerProfile | "new" | null>(null);
  const [connecting, setConnecting] = useState<{ server: ServerProfile; error?: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const [alertSettings, setAlertSettings] = useState(false);
  const [settings, setSettings] = useState(false);
  // In-app alert rules run on the metrics already streamed; no extra server traffic.
  useEffect(() => startAlertEngine(), []);
  const [canRemember, setCanRemember] = useState(false);

  useEffect(() => {
    st.load().catch(console.error);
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
      un.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const server = st.servers.find((s) => s.id === st.selected) ?? null;
  const live = server ? st.live[server.id] : undefined;
  const connectedIds = Object.entries(st.live).filter(([, l]) => l.state === "connected").map(([id]) => id);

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

  const doConnect = async (secret: string, remember: boolean) => {
    const s = connecting!.server;
    setConnecting(null);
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
      alert(errorText(e));
    }
  };

  return (
    <div className={`app${narrow ? (showList ? " narrow show-list" : " narrow show-main") : ""}`}>
      <aside className="sidebar">
        <div className="brand"><I n="server" className="logo" /> nanoTunnel<span className="cur">_</span>
          <button className="brand-cog" onClick={() => setSettings(true)} title="Settings: theme, text size, terminal font"><I n="cog" /></button>
        </div>
        <div className="side-actions">
          <button className="add-server" onClick={() => setEditing("new")}><I n="plus" /> Add server</button>
          <button onClick={() => setImporting(true)} title="Import hosts from ~/.ssh/config"><I n="import" /></button>
          <button onClick={() => setAlertSettings(true)} title="Alert settings: channels, default mode, history"><I n="bell" /></button>
        </div>
        <ul className="servers">
          {st.servers.map((s) => {
            const l = st.live[s.id];
            const cpu = l?.metrics?.cpu_percent;
            const mem = l?.metrics?.mem_used_percent;
            const on = l?.state === "connected" && l.metrics;
            return (
              <li key={s.id} className={`${s.id === st.selected ? "active" : ""} ${l?.state ?? ""}`} onClick={() => (st.select(s.id), setShowList(false))}>
                <span className="srv-ico"><I n="linux" /><StatusDot live={l} /></span>
                <div className="meta">
                  <span className="name">{s.name}</span>
                  <span className="host">{s.user}@{s.host}</span>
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
        <p className="foot"><I n="heart" /> agentless · local-first · {connectedIds.length}/{st.servers.length} online</p>
      </aside>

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
                <span className="sub">{server.user}@{server.host}:{server.port}</span>
              </div>
              {live?.state === "connected" && (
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
                {live?.state === "connected" ? (
                  <button onClick={() => st.disconnect(server.id)}><I n="power" /> Disconnect</button>
                ) : (
                  <button className="primary" disabled={live?.state === "connecting"} onClick={() => startConnect(server)}>
                    <I n="plug" /> {live?.state === "connecting" ? "Connecting…" : "Connect"}
                  </button>
                )}
              </div>
            </header>

            {live?.error && <div className="banner error">{live.error}</div>}
            {live?.state !== "connected" && live?.state !== "connecting" && !live?.error && (
              <div className="empty"><I n="plug" /> Not connected.</div>
            )}
          </>
        )}

        {/* Keep every connected server's terminals mounted so switching servers never drops a shell. */}
        {connectedIds.map((id) => (
          <TerminalTabs key={id} serverId={id} visible={id === st.selected && st.view === "terminal"} />
        ))}
        {server && live?.state === "connected" && st.view === "dashboard" && <Dashboard live={live} serverId={server.id} />}
        {server && live?.state === "connected" && st.view === "files" && <FileManager key={server.id} serverId={server.id} />}
        {server && live?.state === "connected" && st.view === "tunnels" && <Tunnels key={server.id} server={server} />}
        {server && live?.state === "connected" && st.view === "system" && <SystemView key={server.id} serverId={server.id} />}
        {server && live?.state === "connected" && st.view === "docker" && <DockerView key={server.id} serverId={server.id} />}
        {server && live?.state === "connected" && st.view === "logs" && <LogsView key={server.id} serverId={server.id} />}
        {server && live?.state === "connected" && st.view === "cron" && <CronView key={server.id} serverId={server.id} />}
        {server && live?.state === "connected" && st.view === "alerts" && <AlertsView key={server.id} server={server} />}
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
      <AlertToasts />
      {alertSettings && <AlertsSettings onClose={() => setAlertSettings(false)} />}
      {settings && <SettingsDialog onClose={() => setSettings(false)} onAlertSettings={() => setAlertSettings(true)} />}
    </div>
  );
}
