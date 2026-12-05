import { save } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, errorText } from "../api";
import { ask } from "../ask";
import { copyText } from "../clipboard";
import { I } from "../icons";
import { showMessage } from "../promptText";
import { useStore } from "../store";
import { InfoTip } from "./InfoTip";
import { AuthorizedKey, keysApi, LocalKey, ServerKeys } from "./keysBackupApi";
import "./keys.css";

/**
 * Opens the SSH key manager on top of everything (its own React root, like
 * promptText), so it can be started from Settings after that dialog closes.
 * `serverId`: the connected server to show first.
 */
export function openKeyManager(serverId?: string | null): void {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const close = () => setTimeout(() => { root.unmount(); host.remove(); });
  root.render(<KeyManager initialServer={serverId ?? null} onClose={close} />);
}

const today = () => new Date().toISOString().slice(0, 10);

function KeyManager({ initialServer, onClose }: { initialServer: string | null; onClose: () => void }) {
  const servers = useStore((s) => s.servers);
  const live = useStore((s) => s.live);
  const connected = servers.filter((s) => live[s.id]?.state === "connected");
  const [serverId, setServerId] = useState<string | null>(
    connected.find((s) => s.id === (initialServer ?? useStore.getState().selected))?.id ?? connected[0]?.id ?? null,
  );
  const server = connected.find((s) => s.id === serverId) ?? null;

  const [keys, setKeys] = useState<LocalKey[] | null>(null);
  const [remote, setRemote] = useState<ServerKeys | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Escape closes the manager, but not while a dialog opened from it is on top.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && document.querySelectorAll(".modal-backdrop").length <= 1) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const loadKeys = useCallback(() => {
    keysApi.list().then(setKeys).catch((e) => setError(errorText(e)));
  }, []);
  useEffect(loadKeys, [loadKeys]);

  // One read of authorized_keys when a server is picked (or Reload is clicked); never polled.
  const loadRemote = useCallback(async (id: string | null) => {
    setRemote(null);
    if (!id) return;
    try {
      setRemote(await keysApi.serverList(id));
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => { void loadRemote(serverId); }, [serverId, loadRemote]);

  const run = async (what: string, f: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const install = (k: LocalKey) => run("install", async () => {
    if (!server) return;
    const ok = await ask(
      `Add the key "${k.name}" (${k.fingerprint}) to ~/.ssh/authorized_keys on ${server.name} (${server.user}@${server.host})?\n\n` +
        "It is appended as one new line, only if it is not there yet. ~/.ssh (700) and the file (600) are created if missing. Other lines are not changed.",
      { title: "Install key on server", ok: "Install", danger: false },
    );
    if (!ok) return;
    const added = await keysApi.serverInstall(server.id, k.publicKey);
    await loadRemote(server.id);
    const head = added ? `Key added to ${server.name}.` : `This key was already on ${server.name}; nothing changed.`;
    const profile = useStore.getState().servers.find((s) => s.id === server.id);
    if (!profile || !k.privatePath || (profile.keyPath === k.privatePath && !profile.useAgent)) return showMessage(head, "Install key");
    const saved = await api.getSecret(profile.id).catch(() => null);
    const switchTo = await ask(
      `${head}\n\nSwitch "${profile.name}" to log in with this key from now on?\n${k.privatePath}` +
        (saved !== null ? "\n\nThe password saved in the keychain for this server will be forgotten (the key's passphrase is asked on the next connect if it has one)." : ""),
      { title: "Use this key", ok: "Use key login", danger: false },
    );
    if (!switchTo) return;
    await useStore.getState().upsert({ ...profile, keyPath: k.privatePath, useAgent: false });
    if (saved !== null) await api.deleteSecret(profile.id).catch(() => {});
  });

  const remove = (e: AuthorizedKey) => run("remove", async () => {
    if (!server || !remote) return;
    if (e.current) {
      return showMessage("This is the key the current session logged in with. Removing it could lock you out, so nanoTunnel won't do it. Log in another way first (password or another key).", "Remove key");
    }
    const label = `${e.keyType ?? "unparsed line"} ${e.comment}`.trim();
    const ok = await ask(
      `Remove this key from ~/.ssh/authorized_keys on ${server.name}?\n\n${label}\n${e.fingerprint ?? e.raw.slice(0, 80)}\n\n` +
        "Anyone who logs in to this account with this key, including you from other computers, will be locked out. Only this one line is removed." +
        (remote.sessionKey === null ? "\n\nThis session logged in with a password, so it stays connected." : ""),
      { title: "Remove key", ok: "Remove", danger: true },
    );
    if (!ok) return;
    await keysApi.serverRemove(server.id, e.line, e.raw);
    await loadRemote(server.id);
  });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal keymgr" role="dialog" aria-label="SSH keys">
        <header className="settings-head">
          <h2><I n="key" /> SSH keys</h2>
          <button className="link" onClick={onClose} aria-label="Close"><I n="close" /></button>
        </header>
        {error && <div className="banner error">{error}</div>}

        <section>
          <div className="keymgr-bar">
            <h3>On this computer</h3>
            <button onClick={() => setCreating(!creating)}><I n="plus" /> New key</button>
            <button className="link" onClick={loadKeys} title="Reload"><I n="refresh" /></button>
          </div>
          {creating && <NewKeyForm onDone={(k) => { setCreating(false); if (k) loadKeys(); }} />}
          {keys === null ? <p className="sub">Loading…</p> : keys.length === 0 ? (
            <p className="sub">No keys in the app folder or ~/.ssh yet.</p>
          ) : (
            <ul className="keylist">
              {keys.map((k) => (
                <li key={k.publicPath}>
                  <div className="keyline">
                    <b>{k.name}</b>
                    <span className="tag">{k.keyType}</span>
                    <span className="tag">{k.source === "app" ? "nanoTunnel" : "~/.ssh"}</span>
                    {k.encrypted && <span className="tag" title="Protected with a passphrase"><I n="lock" /></span>}
                    {!k.privatePath && <span className="tag" title="Only the .pub file is here">public only</span>}
                  </div>
                  <div className="mono sub" title={k.publicPath}>{k.fingerprint} {k.comment && `· ${k.comment}`}</div>
                  <div className="keyacts">
                    <button onClick={() => void copyText(k.publicKey)} title="Copy the public key line"><I n="file" /> Copy public key</button>
                    <button disabled={!server || busy !== null} onClick={() => void install(k)}
                      title={server ? `Append to ~/.ssh/authorized_keys on ${server.name}` : "Connect to a server first"}>
                      <I n="upload" /> Install on {server ? server.name : "server"}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <div className="keymgr-bar">
            <h3>Keys on server</h3>
            {connected.length > 0 && (
              <select value={serverId ?? ""} onChange={(e) => setServerId(e.target.value || null)}>
                {connected.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}
            {server && <button className="link" onClick={() => void loadRemote(server.id)} title="Read authorized_keys again"><I n="refresh" /></button>}
          </div>
          {!server ? <p className="sub">Connect to a server to manage its authorized_keys.</p>
            : remote === null ? <p className="sub">Reading ~/.ssh/authorized_keys…</p>
            : remote.entries.length === 0 ? <p className="sub">{remote.missing ? "~/.ssh/authorized_keys does not exist yet." : "No keys in ~/.ssh/authorized_keys."}</p>
            : (
              <ul className="keylist">
                {remote.entries.map((e) => (
                  <li key={`${e.line}:${e.raw}`}>
                    <div className="keyline">
                      <b>{e.comment || <span className="sub">(no comment)</span>}</b>
                      <span className="tag">{e.keyType ?? "unparsed"}</span>
                      {e.current && <span className="tag on" title="The current session logged in with this key">this session</span>}
                      {e.options && <span className="tag" title={e.options}>options</span>}
                    </div>
                    <div className="mono sub">{e.fingerprint ?? e.raw.slice(0, 80)} · line {e.line + 1}</div>
                    <div className="keyacts">
                      <button className="danger" disabled={busy !== null || e.current} onClick={() => void remove(e)}
                        title={e.current ? "The current session logged in with this key" : "Remove this line"}>
                        <I n="trash" /> Remove
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          {remote && <p className="sub">{remote.sessionKey ? <>This session logged in with key <span className="mono">{remote.sessionKey}</span>.</> : "This session logged in with a password."}</p>}
        </section>
      </div>
    </div>
  );
}

/** Generates an ed25519 key pair, in the app's keys folder or where the user saves it. */
function NewKeyForm({ onDone }: { onDone: (k: LocalKey | null) => void }) {
  const [name, setName] = useState("id_ed25519_nanotunnel");
  const [comment, setComment] = useState(`nanotunnel-${today()}`);
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async (pickPath: boolean) => {
    if (pass !== pass2) return setErr("The passphrases don't match.");
    if (!pass && !(await ask("Create the key without a passphrase? Anyone who gets the private key file can use it.", { title: "No passphrase", ok: "Create anyway" }))) return;
    let path: string | undefined;
    if (pickPath) {
      const p = await save({ title: "Save private key as", defaultPath: name });
      if (!p) return;
      path = p;
    }
    setBusy(true);
    setErr(null);
    try {
      const k = await keysApi.generate({ name: path ? undefined : name, path, comment, passphrase: pass || null });
      onDone(k);
      void showMessage(`Created ${k.privatePath}\nand ${k.publicPath}\n\n${k.fingerprint}`, "New key");
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="form keygen" onSubmit={(e) => { e.preventDefault(); void create(false); }}>
      <div className="row">
        <label className="grow">File name<input value={name} onChange={(e) => setName(e.target.value)} required pattern="[A-Za-z0-9_\-][A-Za-z0-9._\-]*" /></label>
        <label className="grow">Comment<input value={comment} onChange={(e) => setComment(e.target.value)} /></label>
      </div>
      <div className="row">
        <label className="grow">Passphrase (optional)<input type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" /></label>
        <label className="grow">Repeat<input type="password" value={pass2} onChange={(e) => setPass2(e.target.value)} autoComplete="new-password" /></label>
      </div>
      <p className="hint">
        ed25519 key
        <InfoTip label="Where the key is saved">
          "Create" puts it in nanoTunnel's own keys folder (private key readable only by you); "Save as…" lets you pick the place, e.g. ~/.ssh.
        </InfoTip>
      </p>
      {err && <div className="banner error">{err}</div>}
      <div className="actions">
        <button type="button" onClick={() => onDone(null)}>Cancel</button>
        <button type="button" disabled={busy} onClick={() => void create(true)}><I n="save" /> Save as…</button>
        <button type="submit" className="primary" disabled={busy}>{busy ? "Creating…" : "Create"}</button>
      </div>
    </form>
  );
}

