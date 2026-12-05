import { Channel } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, authFor, errorText, protocolOf, ServerProfile } from "../../api";
import { ask } from "../../ask";
import { copyText } from "../../clipboard";
import { Modal } from "../../components/Dialogs";
import { InfoTip } from "../../components/InfoTip";
import { I } from "../../icons";
import { showMessage } from "../../promptText";
import { useStore } from "../../store";
import { ExecEvent, ExecSummary, snippetsApi, useRunDialog, useSnippets } from "./api";
import { fillSnippet } from "./fillVars";
import { destructive, parseVars } from "./vars";
import "./snippets.css";

/** Output kept per server; the command keeps running past it, only the text stops. */
const CAP = 1 << 20;
const TIMEOUTS: [number, string][] = [[0, "no timeout"], [30, "30 s"], [60, "1 min"], [300, "5 min"], [900, "15 min"], [3600, "1 hour"]];

interface Pane {
  serverId: string;
  name: string;
  runId?: number;
  /** stdout/stderr pieces in arrival order; neighbours of the same stream are merged. */
  parts: { err: boolean; text: string }[];
  started: number;
  summary?: ExecSummary;
  truncated?: boolean;
  error?: string;
}

/**
 * Connects a server with what is stored for it (agent or keychain secret), its jump
 * server first. Never asks: servers without a saved login are left for the user.
 */
async function connectSaved(s: ServerProfile, servers: ServerProfile[], seen = new Set<string>()): Promise<boolean> {
  const st = useStore.getState();
  if (st.live[s.id]?.state === "connected") return true;
  if (seen.has(s.id)) return false;
  seen.add(s.id);
  if (s.jumpVia) {
    const j = servers.find((x) => x.id === s.jumpVia);
    if (!j || !(await connectSaved(j, servers, seen))) return false;
  }
  if (s.useAgent) return st.connect(s, { kind: "agent" });
  const secret = await api.getSecret(s.id).catch(() => null);
  if (secret == null) return false;
  return st.connect(s, authFor(s, secret));
}

const fmtMs = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

function statusText(p: Pane): string {
  const s = p.summary;
  if (p.error) return "failed to start";
  if (!s) return "running";
  if (s.reason === "timeout") return "timed out";
  if (s.reason === "stopped") return "stopped";
  if (s.signal) return `killed (${s.signal})`;
  if (s.code == null) return "connection closed";
  return `exit ${s.code}`;
}
const statusClass = (p: Pane) =>
  !p.summary && !p.error ? "run" : p.summary?.reason === "exited" && p.summary.code === 0 ? "ok" : "bad";

/** Mounted once in App; shown via useRunDialog().show(command?, servers?). */
export function RunOnServersHost() {
  const open = useRunDialog((r) => r.open);
  return open ? <RunOnServers /> : null;
}

function RunOnServers() {
  const { command: initialCmd, servers: preset, hide } = useRunDialog();
  // Only SSH servers can run commands (Telnet/Serial/FTP profiles have no exec).
  const allServers = useStore((s) => s.servers);
  const servers = useMemo(() => allServers.filter((s) => protocolOf(s) === "ssh"), [allServers]);
  const live = useStore((s) => s.live);
  const snippets = useSnippets();
  useEffect(() => void snippets.load(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const isOn = (id: string) => live[id]?.state === "connected";
  const [picked, setPicked] = useState<Set<string>>(() => new Set(
    servers.filter((s) => (preset ? preset.includes(s.id) : true) && useStore.getState().live[s.id]?.state === "connected").map((s) => s.id),
  ));
  const [cmd, setCmd] = useState(initialCmd);
  const [timeout, setTimeoutSecs] = useState(300);
  const [layout, setLayout] = useState<"grid" | "stack">("grid");
  const [connecting, setConnecting] = useState<Set<string>>(new Set());
  const [noLogin, setNoLogin] = useState<Set<string>>(new Set());
  const [panes, setPanes] = useState<Pane[]>([]);
  // Output arrives in many small pieces: collect in a ref, render at most once a frame.
  const data = useRef<Pane[]>([]);
  const frame = useRef(0);
  /** Bumped per run, so late events of an earlier run are ignored. */
  const gen = useRef(0);
  const [, setTick] = useState(0);
  const redraw = () => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => ((frame.current = 0), setPanes([...data.current]), setTick((t) => t + 1)));
  };
  const running = panes.some((p) => !p.summary && !p.error);

  const offline = servers.filter((s) => !isOn(s.id));
  const connectOne = async (s: ServerProfile) => {
    setConnecting((c) => new Set(c).add(s.id));
    const ok = await connectSaved(s, servers);
    setConnecting((c) => ((c = new Set(c)), c.delete(s.id), c));
    if (ok) setPicked((p) => new Set(p).add(s.id));
    else if (useStore.getState().live[s.id]?.state !== "error") setNoLogin((n) => new Set(n).add(s.id));
  };
  const connectAll = () => Promise.all(offline.filter((s) => !connecting.has(s.id)).map(connectOne));

  const toggle = (id: string) => setPicked((p) => ((p = new Set(p)), p.has(id) ? p.delete(id) : p.add(id), p));
  const targets = servers.filter((s) => picked.has(s.id) && isOn(s.id));

  const pickSnippet = async (id: string) => {
    const s = snippets.list.find((x) => x.id === id);
    if (!s) return;
    if (s.servers.length) setPicked(new Set(s.servers.filter(isOn)));
    const filled = await fillSnippet(s.command, s.name);
    if (filled != null) setCmd(filled);
  };

  const stopOne = (p: Pane) => p.runId != null && snippetsApi.stop(p.runId).catch(() => {});
  const stopAll = () => data.current.forEach((p) => !p.summary && stopOne(p));

  const run = async () => {
    let command = cmd.trim();
    if (!command || !targets.length) return;
    if (parseVars(command).length) {
      const filled = await fillSnippet(command);
      if (filled == null) return;
      command = filled;
      setCmd(filled);
    }
    const danger = destructive(command);
    const why: string[] = [];
    if (danger.length) why.push(`This command looks destructive (${danger.join(", ")}).`);
    if (targets.length > 5) why.push(`It will run on ${targets.length} servers at once.`);
    if (why.length && !(await ask(
      `${why.join("\n")}\n\n${command}\n\nRun it on: ${targets.map((s) => s.name).join(", ")}?`,
      { title: "Run on servers", ok: `Run on ${targets.length}` },
    ))) return;

    const now = Date.now();
    const g = ++gen.current;
    data.current = targets.map((s) => ({ serverId: s.id, name: s.name, parts: [], started: now }));
    setPanes([...data.current]);
    data.current.forEach((pane, i) => {
      const at = () => data.current[i];
      const ch = new Channel<ExecEvent>();
      ch.onmessage = (ev) => {
        const p = at();
        if (g !== gen.current || !p) return;
        if (ev.kind === "output") {
          const err = ev.stream === "err";
          const last = p.parts[p.parts.length - 1];
          if (last && last.err === err) last.text += ev.text;
          else p.parts.push({ err, text: ev.text });
        } else if (ev.kind === "truncated") p.truncated = true;
        else p.summary = ev;
        data.current[i] = { ...p };
        redraw();
      };
      snippetsApi.start(pane.serverId, command, timeout || null, CAP, ch).then(
        (id) => void (g === gen.current && ((data.current[i] = { ...at(), runId: id }), redraw())),
        (e) => void (g === gen.current && ((data.current[i] = { ...at(), error: errorText(e) }), redraw())),
      );
    });
  };

  const textOf = (p: Pane) => p.parts.map((x) => x.text).join("");
  const report = () =>
    panes.map((p) => {
      const head = `===== ${p.name} · ${statusText(p)}${p.summary ? ` · ${fmtMs(p.summary.ms)}` : ""}${p.truncated ? " · output cut at 1 MB" : ""} =====`;
      return `${head}\n${p.error ?? textOf(p)}${textOf(p).endsWith("\n") || p.error ? "" : "\n"}`;
    }).join("\n");
  const saveAll = async () => {
    const path = await save({ defaultPath: `run-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`, title: "Save output" });
    if (!path) return;
    try {
      await snippetsApi.writeFile(path, `$ ${cmd}\n\n${report()}`);
    } catch (e) {
      showMessage(`Could not save: ${errorText(e)}`);
    }
  };
  const close = async () => {
    if (running && !(await ask("Stop the commands that are still running and close?", { ok: "Stop and close" }))) return;
    stopAll();
    hide();
  };
  // Closing the dialog any other way (e.g. unmount) still stops what runs.
  useEffect(() => () => {
    cancelAnimationFrame(frame.current);
    stopAll();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Modal title="Run on servers" onClose={close} className="run-srv">
      <div className="rs-setup">
        <div className="rs-servers">
          <div className="rs-head">
            <span>Servers</span>
            <span className="grow" />
            <button className="link" onClick={() => setPicked(new Set(servers.filter((s) => isOn(s.id)).map((s) => s.id)))}>all</button>
            <button className="link" onClick={() => setPicked(new Set())}>none</button>
          </div>
          <div className="rs-list">
            {servers.map((s) => {
              const on = isOn(s.id);
              const busy = connecting.has(s.id) || live[s.id]?.state === "connecting";
              return (
                <label key={s.id} className={`check rs-srv${on ? "" : " off"}`}>
                  <input type="checkbox" disabled={!on} checked={on && picked.has(s.id)} onChange={() => toggle(s.id)} />
                  <span className={`dot ${live[s.id]?.state ?? "disconnected"}`} />
                  <span className="rs-name">{s.name}</span>
                  {!on && (busy ? <span className="spinner" />
                    : noLogin.has(s.id) ? <span className="hint" title="Connect it from its server page (no saved password or key passphrase)">no saved login</span>
                    : <button className="link" onClick={(e) => (e.preventDefault(), connectOne(s))}
                        title={live[s.id]?.error ?? "Connect with the saved login"}>{live[s.id]?.state === "error" ? "retry" : "connect"}</button>)}
                </label>
              );
            })}
            {!servers.length && <div className="hint">No servers yet.</div>}
          </div>
          {offline.length > 0 && <button className="rs-conn" onClick={connectAll} disabled={connecting.size > 0}>
            <I n="plug" /> Connect {offline.length} other{offline.length > 1 ? "s" : ""} with saved logins</button>}
        </div>
        <div className="rs-cmd form">
          <div className="row">
            <select value="" onChange={(e) => pickSnippet(e.target.value)} className="grow">
              <option value="">Pick a snippet…</option>
              {snippets.list.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <select value={timeout} onChange={(e) => setTimeoutSecs(Number(e.target.value))} title="Stop each run after this long">
              {TIMEOUTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          <textarea className="snp-text" rows={3} value={cmd} spellCheck={false} placeholder="uptime"
            onChange={(e) => setCmd(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) (e.preventDefault(), run()); }} />
          <div className="row rs-go">
            <span className="hint">No terminal, no sudo prompt · Ctrl+Enter
              <InfoTip label="How Run on servers works">
                Runs once per server on its open connection, without a terminal, so there is no sudo password prompt. Ctrl+Enter runs.
              </InfoTip>
            </span>
            <button className="primary" disabled={running || !cmd.trim() || !targets.length} onClick={run}>
              <I n="bolt" /> Run on {targets.length} server{targets.length === 1 ? "" : "s"}
            </button>
          </div>
        </div>
      </div>

      {panes.length > 0 && (
        <>
          <div className="rs-bar">
            <span className="rs-sum">
              {panes.filter((p) => statusClass(p) === "ok").length} ok · {panes.filter((p) => statusClass(p) === "bad").length} failed
              {running && ` · ${panes.filter((p) => statusClass(p) === "run").length} running`}
            </span>
            <span className="grow" />
            {running && <button onClick={stopAll}><I n="close" /> Stop all</button>}
            <button onClick={() => setLayout(layout === "grid" ? "stack" : "grid")} title="Side by side or stacked">
              {layout === "grid" ? "Stacked" : "Side by side"}</button>
            <button onClick={() => copyText(`$ ${cmd}\n\n${report()}`)} title="Copy the output of every server"><I n="file" /> Copy all</button>
            <button onClick={saveAll} title="Save the output of every server to a text file"><I n="save" /> Save…</button>
          </div>
          <div className={`rs-panes ${layout}`}>
            {panes.map((p) => <PaneView key={p.serverId} p={p} onStop={() => stopOne(p)} />)}
          </div>
        </>
      )}
      <div className="actions"><button onClick={close}>Close</button></div>
    </Modal>
  );
}

function PaneView({ p, onStop }: { p: Pane; onStop: () => void }) {
  const out = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const [now, setNow] = useState(Date.now());
  // A clock for the running time only while it runs (local, nothing is sent anywhere).
  useEffect(() => {
    if (p.summary || p.error) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [p.summary, p.error]);
  // Follow new output unless the user scrolled up to read.
  useLayoutEffect(() => {
    const el = out.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  const ms = p.summary ? p.summary.ms : now - p.started;
  return (
    <section className={`rs-pane ${statusClass(p)}`}>
      <header>
        <b>{p.name}</b>
        <span className={`rs-status ${statusClass(p)}`}>{!p.summary && !p.error && <span className="spinner" />} {statusText(p)}</span>
        <span className="hint">{fmtMs(Math.max(0, ms))}</span>
        <span className="grow" />
        {p.truncated && <span className="hint" title="Only the first 1 MB of output is kept">cut at 1 MB</span>}
        {!p.summary && !p.error && <button onClick={onStop} title="Stop this server's run"><I n="close" /> Stop</button>}
        <button onClick={() => copyText(p.error ?? p.parts.map((x) => x.text).join(""))} title="Copy this output"><I n="file" /></button>
      </header>
      <pre ref={out} onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}>
        {p.error ? <span className="err">{p.error}</span> : p.parts.map((x, i) => <span key={i} className={x.err ? "err" : undefined}>{x.text}</span>)}
        {p.summary && !p.parts.length && !p.error && <span className="hint">(no output)</span>}
      </pre>
    </section>
  );
}
