import { Channel } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { api, errorText, InstallProgress, NtHomeStatus, ServerProfile, ShellConfig } from "../api";
import { I } from "../icons";
import { useStore } from "../store";
import { Modal } from "./Dialogs";
import { ask } from "../ask";
import { InfoTip } from "./InfoTip";

const DEFAULT_CONFIG: ShellConfig = { style: "styled", prefer: "zsh", theme: "night-owl", include_user_rc: true };

/**
 * Why setting up / applying the nanoTunnel shell failed, in plain words, with the
 * raw reason kept at the end so nothing is hidden.
 */
function explainShellError(raw: string): string {
  const r = raw.toLowerCase();
  const why =
    /http|download|dns|resolve|timed out|tls|certificate/.test(r) && !/on the server/.test(r)
      ? "this computer could not download the nanoTunnel shell files (check its internet connection or proxy)"
      : /no space|disk quota|quota exceeded/.test(r)
        ? "the server has no free disk space (or your disk quota is full) in your home folder"
        : /permission denied|read-only file system|operation not permitted/.test(r)
          ? "nanoTunnel may not write to ~/.nanotunnel in your home folder on the server"
          : /incomplete|connection|channel|closed|eof/.test(r)
            ? "the connection dropped while files were being copied; try again"
            : /corrupt|checksum|sha/.test(r)
              ? "a downloaded file did not match its checksum; try again"
              : /linux|unsupported|arch/.test(r)
                ? "the nanoTunnel shell needs a Linux server (x86_64, aarch64 or armv7)"
                : /not installed/.test(r)
                  ? "the nanoTunnel shell is not installed on this server yet"
                  : "";
  return why ? `nanoTunnel shell setup failed: ${why}.

Details: ${raw}` : `nanoTunnel shell setup failed: ${raw}`;
}

const fmtKb = (kb: number) => (kb >= 1024 ? `${(kb / 1024).toFixed(kb >= 10240 ? 0 : 1)} MB` : `${kb} KB`);

/** Forget per-viewer flags that only made sense while nanoTunnel had files on the server. */
function forgetLocal(serverId: string) {
  try { localStorage.removeItem(`persist.used.${serverId}`); } catch { /* storage unavailable */ }
}

/**
 * "nanoTunnel on this server": everything the app ever places on a server lives in
 * ~/.nanotunnel. Here the user opts in (persistent sessions, styled shell), updates,
 * or removes all of it in one go. Nothing is written without a click here.
 */
export function ServerHomeDialog({ server, focus, onClose, onApplied }: {
  server: ServerProfile;
  /** Which part the user came for; that section is shown first and highlighted. */
  focus?: "sessions" | "look";
  onClose: () => void;
  /** After the look changed (or nanoTunnel was removed): lets the open terminal tabs switch over. */
  onApplied?: (styled: boolean) => void;
}) {
  const upsert = useStore((s) => s.upsert);
  const [status, setStatus] = useState<NtHomeStatus | null>(null);
  const [themes, setThemes] = useState<string[]>(["night-owl"]);
  const [cfg, setCfg] = useState<ShellConfig>({ ...DEFAULT_CONFIG, style: server.styledShell ? "styled" : "default" });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<InstallProgress | null>(null);
  const [done, setDone] = useState("");

  const refresh = async () => {
    setErr("");
    try {
      const st = await api.nthomeStatus(server.id);
      setStatus(st);
      // Theme etc. come from the server; whether new tabs use it is this profile's choice
      // (read fresh from the store: this runs after an apply has just changed it).
      const styled = !!useStore.getState().servers.find((x) => x.id === server.id)?.styledShell;
      if (st.config) setCfg({ ...st.config, style: styled ? "styled" : "default" });
    } catch (e) {
      setErr(errorText(e));
    }
  };
  useEffect(() => {
    refresh();
    api.nthomeThemes().then((t) => t.length && setThemes(t), () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id]);

  const run = async (label: string, f: () => Promise<unknown>, after?: string, explain?: (e: string) => string): Promise<boolean> => {
    let ok = false;
    setBusy(label);
    setErr("");
    setDone("");
    setProgress(null);
    try {
      await f();
      ok = true;
      if (after) setDone(after);
    } catch (e) {
      setErr(explain ? explain(errorText(e)) : errorText(e));
    }
    setBusy(null);
    setProgress(null);
    await refresh();
    return ok;
  };
  const install = (components: ("keeper" | "shell")[], config: ShellConfig | null) => {
    const ch = new Channel<InstallProgress>();
    ch.onmessage = setProgress;
    return api.nthomeInstall(server.id, components, config, ch);
  };
  const setStyled = (on: boolean) => (server.styledShell ?? false) === on ? Promise.resolve() : upsert({ ...server, styledShell: on });

  const installKeeper = () =>
    run("Installing persistent sessions…", () => install(["keeper"], null),
      "Persistent sessions are ready. Use Sessions in the terminal tab bar.");

  const applyLook = async () => {
    const styled = cfg.style === "styled";
    const ok = await run(styled && !status?.shell ? "Setting up the nanoTunnel shell…" : "Applying shell look…", async () => {
      if (styled && !status?.shell) await install(["shell"], cfg);
      else if (status?.installed) await api.nthomeConfigure(server.id, cfg);
      await setStyled(styled);
    }, styled ? "Done. New shells use the nanoTunnel shell." : "Done. Shells use your normal login shell again.", explainShellError);
    if (ok) onApplied?.(styled);
  };

  const update = () => {
    const parts: ("keeper" | "shell")[] = [];
    if (status?.keeper) parts.push("keeper");
    // Also when the launcher is damaged (status.shell false but the shell was set up
    // before: config present or this profile uses it), so Update repairs it.
    const styledHere = !!useStore.getState().servers.find((x) => x.id === server.id)?.styledShell;
    if (status?.shell || status?.config || styledHere) parts.push("shell");
    return run("Updating…", () => install(parts, status?.config ?? null), "Updated.", parts.includes("shell") ? explainShellError : undefined);
  };

  const remove = async () => {
    const s = status;
    const running = s?.sessions ? `\n\n${s.sessions} persistent session(s) are still running and will be ENDED (everything running in them stops).` : "";
    if (!(await ask(
      `Remove everything nanoTunnel placed on ${server.name}?\n\n` +
      `• deletes ~/.nanotunnel (${s ? fmtKb(s.size_kb) : "all files"})\n` +
      `• removes the nanoTunnel alert cron job, if any` +
      running +
      `\n\nYour own files and dotfiles are not touched.`,
      { ok: "Remove" },
    ))) return;
    const ok = await run("Removing…", async () => {
      await api.nthomeRemove(server.id);
      await setStyled(false);
      forgetLocal(server.id);
    }, `Removed. ${server.name} has no nanoTunnel files left.`);
    if (ok) onApplied?.(false);
  };

  const unsupported = status && !status.supported;
  const pct = progress && progress.total ? Math.min(100, (progress.done / progress.total) * 100) : null;

  const sessions = (
    <section className={`nth-card ${focus === "sessions" ? "focus" : ""}`}>
      <h3>
        <I n="pin" /> Persistent sessions
        <InfoTip label="About persistent sessions">
          Shells keep running when you close the tab, lose the connection or quit nanoTunnel.
          Uses nanoTunnel's own tiny session keeper (<code>nt-keeper</code>, under 1 MB), no tmux needed.
        </InfoTip>
      </h3>
      <p className="sub">Shells that survive disconnects.</p>
      {status?.keeper ? (
        <p className="ok-text"><I n="check" /> Installed{status.sessions ? ` · ${status.sessions} running` : ""}</p>
      ) : (
        <button className="primary" disabled={!!busy || !status || !!unsupported} onClick={installKeeper}>
          <I n="import" /> Set up persistent sessions
        </button>
      )}
    </section>
  );

  const look = (
    <section className={`nth-card ${focus === "look" ? "focus" : ""}`}>
      <h3>
        <I n="brush" /> Shell look
        <InfoTip label="About applying a shell look">
          Open shells switch over when you apply (they restart; you're asked first).
          Persistent sessions keep the shell they started with.
        </InfoTip>
      </h3>
      <div className="nth-styles">
        <label className={`nth-style ${cfg.style === "default" ? "on" : ""}`}>
          <input type="radio" name="nth-style" checked={cfg.style === "default"} onChange={() => setCfg({ ...cfg, style: "default" })} />
          <b>Default</b>
          <span className="sub">Your normal login shell</span>
        </label>
        <label className={`nth-style ${cfg.style === "styled" ? "on" : ""}`}>
          <input type="radio" name="nth-style" checked={cfg.style === "styled"} onChange={() => setCfg({ ...cfg, style: "styled" })} />
          <b>
            nanoTunnel shell
            <InfoTip label="About the nanoTunnel shell">
              A ready-made prompt with git status, exit codes and times. Works with the server's bash or zsh;
              with zsh you also get grey suggestions from your history as you type (→ or End takes one) and
              command colouring.
              Needs a Nerd Font for the icons; nanoTunnel's terminal already uses one.
            </InfoTip>
          </b>
          <span className="sub">Styled prompt, git, suggestions</span>
        </label>
      </div>
      {cfg.style === "styled" && (
        <div className="form nth-opts">
          <div className="row">
            <label className="grow">Theme
              <select value={cfg.theme} onChange={(e) => setCfg({ ...cfg, theme: e.target.value })}>
                {themes.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
            <label className="grow">
              <span>Shell <InfoTip label="About the shell choice">Auto uses zsh if the server has it, else bash. Pick bash to always use bash.</InfoTip></span>
              <select value={cfg.prefer} onChange={(e) => setCfg({ ...cfg, prefer: e.target.value as ShellConfig["prefer"] })}>
                <option value="zsh">Auto</option>
                <option value="bash">bash</option>
              </select>
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={cfg.include_user_rc} onChange={(e) => setCfg({ ...cfg, include_user_rc: e.target.checked })} />
            Load my ~/.zshrc / ~/.bashrc first
            <InfoTip label="About loading your rc file">
              Your aliases and PATH load first; the nanoTunnel prompt goes on top. Your dotfiles are not edited.
            </InfoTip>
          </label>
          {!status?.shell && (
            <p className="hint">
              First setup: ~18 MB download, ~9 MB upload
              <InfoTip label="About the download">
                First use downloads the nanoTunnel shell files (about 18 MB, pinned and checksum-verified) to this
                computer once, then uploads about 9 MB to <code>~/.nanotunnel</code> on {server.name}. The server needs no
                internet access.
              </InfoTip>
            </p>
          )}
        </div>
      )}
      <div className="actions">
        <button className="primary" disabled={!!busy || !status || (cfg.style === "styled" && !!unsupported)} onClick={applyLook}>
          {cfg.style === "styled" && !status?.shell ? <><I n="import" /> Set up nanoTunnel shell</> : "Apply"}
        </button>
      </div>
    </section>
  );

  return (
    <Modal title={`nanoTunnel on ${server.name}`} onClose={busy ? undefined : onClose} className="nth">
      <p className="sub nth-promise">
        <I n="home" /> Only in <code>~/.nanotunnel</code> · no sudo
        <InfoTip label="What nanoTunnel puts on the server">
          Everything nanoTunnel puts on this server stays in <code>~/.nanotunnel</code>. Your own dotfiles
          (<code>~/.zshrc</code>, <code>~/.bashrc</code>) are never edited, nothing is installed system-wide and no sudo is used.
        </InfoTip>
      </p>
      {err && <div className="banner error">{err}</div>}
      {done && <div className="banner ok">{done}</div>}
      {!status && !err && <p className="sub"><span className="spinner" /> checking {server.name}…</p>}
      {unsupported && (
        <div className="banner warn">
          {status!.os} {status!.arch ?? ""}: needs a Linux server (x86_64, aarch64 or armv7).
        </div>
      )}
      {busy && (
        <div className="nth-progress">
          <span><span className="spinner" /> {progress?.step || busy}</span>
          <div className="bar"><div className="fill ok" style={{ width: `${pct ?? 100}%`, opacity: pct == null ? 0.4 : 1 }} /></div>
        </div>
      )}

      {focus === "look" ? <>{look}{sessions}</> : <>{sessions}{look}</>}

      {status?.installed && (
        <section className="nth-card nth-installed">
          <h3><I n="server" /> On the server</h3>
          <p className="sub">
            <code>~/.nanotunnel</code> · {fmtKb(status.size_kb)}{status.version ? ` · v${status.version}` : ""}
            {status.up_to_date ? " · up to date" : " · update available"}
          </p>
          <div className="actions">
            <button disabled={!!busy} onClick={update} title="Copy nanoTunnel's files to the server again (fixes a damaged install)">
              <I n="refresh" /> {status.up_to_date ? "Repair" : "Update"}
            </button>
            <button className="danger" disabled={!!busy} onClick={remove}><I n="trash" /> Remove nanoTunnel from this server</button>
          </div>
        </section>
      )}

      <div className="actions">
        <button disabled={!!busy} onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}
