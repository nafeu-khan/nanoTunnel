import { useEffect, useRef, useState } from "react";
import { api, errorText, PersistInfo, PersistSession } from "../api";
import { I } from "../icons";
import { ask } from "../ask";
import { promptText } from "../promptText";
import { InfoTip } from "./InfoTip";

/** Stricter than the backend's persist::valid_name: no dots, because tmux turns "." into "_". */
export const validSessionName = (n: string) => /^[A-Za-z0-9_][A-Za-z0-9_-]{0,47}$/.test(n);
/** Sessions created by nanoTunnel get this prefix; others (e.g. the user's own tmux) are listed too. */
const OURS = "nt-";

const usedKey = (serverId: string) => `persist.used.${serverId}`;
/** Remember (per viewer) that this server uses persistent shells, so reconnecting checks for them. */
export function markPersistUsed(serverId: string) {
  try { localStorage.setItem(usedKey(serverId), "1"); } catch { /* storage unavailable: no auto-check */ }
}
function persistUsed(serverId: string) {
  try { return localStorage.getItem(usedKey(serverId)) === "1"; } catch { return false; }
}

const ago = (t: number | null) => {
  if (!t) return "";
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};

/**
 * Session previews: one exec per request, kept a few seconds so expanding the
 * same session again (or re-opening the menu) does not hit the server. Never polled.
 */
const PEEK_TTL = 5000;
const peekCache = new Map<string, { at: number; p: Promise<string> }>();
const peekKey = (serverId: string, name: string) => `${serverId}\n${name}`;
function peekSession(serverId: string, name: string, fresh = false): Promise<string> {
  const k = peekKey(serverId, name);
  const hit = peekCache.get(k);
  if (hit && !fresh && Date.now() - hit.at < PEEK_TTL) return hit.p;
  const p = api.persistPeek(serverId, name, 15);
  peekCache.set(k, { at: Date.now(), p });
  p.catch(() => peekCache.delete(k));
  return p;
}

/** The last lines of a session's screen, fetched when this mounts (= the user expanded it). */
function PeekBox({ serverId, name }: { serverId: string; name: string }) {
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const load = (fresh: boolean) => {
    setErr("");
    let alive = true;
    peekSession(serverId, name, fresh).then(
      (t) => alive && setText(t),
      (e) => alive && (setText(null), setErr(errorText(e))),
    );
    return () => void (alive = false);
  };
  useEffect(() => load(false), [serverId, name]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="persist-peek">
      {err ? <span className="sub">{/not available|older/i.test(err) ? "Preview not available." : err}</span>
        : text == null ? <span className="sub"><span className="spinner" /> reading the screen…</span>
        : <pre>{text || " "}</pre>}
      {(text != null || err) && (
        <button className="link" title="Read the screen again" onClick={() => (setText(null), load(true))}><I n="refresh" /></button>
      )}
    </div>
  );
}

export function nextSessionName(taken: string[]) {
  for (let i = 1; ; i++) if (!taken.includes(`${OURS}${i}`)) return `${OURS}${i}`;
}

/**
 * Tab-bar menu: start a persistent shell, reattach or end running sessions.
 * Talks to the server only when opened or clicked (one exec per refresh).
 */
export function PersistMenu({ serverId, openNames, onAttach, onSetup, onRenamed }: {
  serverId: string;
  openNames: string[];
  onAttach: (name: string) => void;
  /** A session was renamed on the server: open tabs attached to it follow the new name. */
  onRenamed?: (oldName: string, newName: string) => void;
  /** Opens the ~/.nanotunnel setup dialog (installs nanoTunnel's own session keeper, with consent). */
  onSetup: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<PersistInfo | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  /** The session whose preview is shown (one at a time). */
  const [peek, setPeek] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  const refresh = async () => {
    setBusy(true);
    setErr("");
    try {
      const i = await api.persistList(serverId);
      setInfo(i);
      setName((n) => n || nextSessionName([...i.sessions.map((s) => s.name), ...openNames]));
    } catch (e) {
      setErr(errorText(e));
    }
    setBusy(false);
  };

  useEffect(() => {
    if (!open) return;
    refresh();
    const close = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const start = (n: string) => {
    markPersistUsed(serverId);
    onAttach(n);
    setOpen(false);
    setName("");
  };
  const kill = async (s: PersistSession) => {
    const warn = s.attached ? ` It is open in ${s.attached} place(s) right now.` : "";
    if (!(await ask(`End session "${s.name}" on the server? Everything running in it is stopped.${warn}`, { ok: "End session" }))) return;
    try {
      await api.persistKill(serverId, s.name);
    } catch (e) {
      setErr(errorText(e));
    }
    refresh();
  };
  const rename = async (s: PersistSession) => {
    const taken = info?.sessions.map((x) => x.name) ?? [];
    const to = await promptText(`New name for session "${s.name}":`, {
      title: "Rename session", value: s.name, ok: "Rename",
      validate: (v) => !validSessionName(v.trim()) ? "Letters, digits, - and _ only (max 48)."
        : v.trim() !== s.name && taken.includes(v.trim()) ? "A session with that name is already running." : null,
    });
    const nn = to?.trim();
    if (!nn || nn === s.name) return;
    try {
      await api.persistRename(serverId, s.name, nn);
      peekCache.delete(peekKey(serverId, s.name));
      if (peek === s.name) setPeek(nn);
      onRenamed?.(s.name, nn);
    } catch (e) {
      setErr(errorText(e));
    }
    refresh();
  };
  const exists = info?.sessions.some((s) => s.name === name);

  return (
    <div className="persist" ref={box}>
      <button className={`tab persist-btn ${open ? "active" : ""}`} onClick={() => setOpen(!open)}
        title="Persistent shells: keep running after you close the tab, disconnect or quit nanoTunnel">
        <I n="pin" /> <span className="vl">Sessions</span>
      </button>
      {open && (
        <div className="persist-pop">
          <header>
            <b>Persistent shells</b>
            <InfoTip label="About persistent shells">
              Closing the tab, disconnecting or quitting nanoTunnel only <b>detaches</b>; your commands keep
              running on the server and you can reattach later.
            </InfoTip>
            <span className="sub">{info?.tool && info.tool !== "nanotunnel" ? `via ${info.tool}` : ""}</span>
            <button className="link" disabled={busy} onClick={refresh} title="Refresh"><I n="refresh" /></button>
          </header>
          {err && <div className="banner error">{err}</div>}
          {!info && !err && <p className="sub"><span className="spinner" /> checking the server…</p>}
          {info && !info.tool && (
            <div className="persist-setup">
              <p className="sub">
                Not set up on this server yet.
                <InfoTip label="About the session keeper">
                  nanoTunnel brings its own tiny session keeper (under 1 MB, no tmux and
                  no sudo needed), kept in <code>~/.nanotunnel</code> and removable in one click.
                </InfoTip>
              </p>
              <button className="primary" onClick={() => (setOpen(false), onSetup())}><I n="import" /> Set up…</button>
            </div>
          )}
          {info?.tool && (
            <>
              <form className="persist-new" onSubmit={(e) => (e.preventDefault(), validSessionName(name) && start(name))}>
                <input value={name} onChange={(e) => setName(e.target.value.trim())} spellCheck={false} placeholder="session name" />
                <button className="primary" type="submit" disabled={!validSessionName(name)}>
                  {exists ? "Attach" : "Start"}
                </button>
              </form>
              {!validSessionName(name) && name && <p className="sub warn-text">Letters, digits, - and _ only (max 48).</p>}
              <ul className="persist-list">
                {info.sessions.map((s) => {
                  const inTab = openNames.includes(s.name);
                  const shown = peek === s.name;
                  return (
                    <li key={s.name} className={shown ? "expanded" : undefined}>
                      <div className="persist-row">
                      <button className="link" title={shown ? "Hide preview" : "Preview: the last lines of its screen (reads it once)"}
                        onClick={() => setPeek(shown ? null : s.name)}><I n="eye" /></button>
                      <span className={`dot ${s.attached ? "connected" : "detached"}`} />
                      <span className="grow" onClick={() => setPeek(shown ? null : s.name)}>
                        <b>{s.name}</b>
                        {!s.name.startsWith(OURS) && <span className="sub"> · yours</span>}
                        <span className="sub">
                          {" "}· {s.attached ? `attached (${s.attached})` : "detached, running"}
                          {s.windows != null && ` · ${s.windows} win`}
                          {s.activity != null && ` · ${ago(s.activity)}`}
                        </span>
                      </span>
                      {!shown && <button onClick={() => start(s.name)}>{inTab ? "Show" : "Attach"}</button>}
                      <button title="Rename this session" onClick={() => rename(s)}><I n="pencil" /></button>
                      <button className="danger" title="End this session on the server" onClick={() => kill(s)}><I n="trash" /></button>
                      </div>
                      {shown && <PeekBox serverId={serverId} name={s.name} />}
                      {shown && <button className="primary persist-attach" onClick={() => start(s.name)}>{inTab ? "Show" : "Attach"}</button>}
                    </li>
                  );
                })}
                {!info.sessions.length && <li className="sub">No sessions running.</li>}
              </ul>
              {info.tool === "tmux" && (
                <p className="sub">
                  Mouse wheel scrolls history; <b>Shift</b> selects text.
                </p>
              )}
              {info.tool !== "nanotunnel" && (
                <p className="sub">
                  Using {info.tool}.{" "}
                  <button className="link" onClick={() => (setOpen(false), onSetup())}>Use nanoTunnel's keeper</button>
                  <InfoTip label="About nanoTunnel's keeper">Scrollback in the terminal, no tmux key bindings.</InfoTip>
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * After (re)connecting: if this server used persistent shells before, check once
 * whether any of ours are still running detached and offer to reattach them.
 */
export function PersistBanner({ serverId, openNames, onAttach }: {
  serverId: string;
  openNames: string[];
  onAttach: (names: string[]) => void;
}) {
  const [waiting, setWaiting] = useState<string[]>([]);
  useEffect(() => {
    if (!persistUsed(serverId)) return;
    let alive = true;
    api.persistList(serverId).then(
      (i) => alive && setWaiting(i.sessions.filter((s) => s.attached === 0 && s.name.startsWith(OURS)).map((s) => s.name)),
      () => {},
    );
    return () => void (alive = false);
  }, [serverId]);
  const left = waiting.filter((n) => !openNames.includes(n));
  if (!left.length) return null;
  return (
    <div className="banner persist-banner">
      <I n="pin" /> {left.length === 1 ? "A persistent shell is" : `${left.length} persistent shells are`} still running on this server:
      {left.map((n) => (
        <button key={n} className="link" onClick={() => onAttach([n])}>{n}</button>
      ))}
      <button className="primary" onClick={() => onAttach(left)}>Reattach {left.length > 1 ? "all" : ""}</button>
      <button className="link" title="Dismiss" onClick={() => setWaiting([])}><I n="close" /></button>
    </div>
  );
}
