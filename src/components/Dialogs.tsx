import { listen } from "@tauri-apps/api/event";
import { FormEvent, useEffect, useRef, useState } from "react";
import { api, errorText, HostKeyRequest, ImportedHost, Protocol, protocolOf, ServerProfile } from "../api";
import { useStore } from "../store";
import { FtpFields, PROTOCOLS, SerialFields, switchProtocol, TelnetFields } from "./ProtocolFields";
import { InfoTip } from "./InfoTip";
import { showMessage } from "../promptText";

export function Modal({ title, children, onClose, className }: {
  title: string; children: React.ReactNode; onClose?: () => void; className?: string;
}) {
  // Escape closes the topmost dialog only (when closing is allowed right now,
  // e.g. not mid-install).
  const self = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!onClose) return;
    const k = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const all = document.querySelectorAll(".modal-backdrop");
      if (all[all.length - 1] !== self.current) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div ref={self} className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className={className ? `modal ${className}` : "modal"} role="dialog" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

type Method = "password" | "key" | "agent";

export function ServerForm({ initial, onSave, onClose }: {
  initial?: ServerProfile;
  onSave: (s: ServerProfile) => void;
  onClose: () => void;
}) {
  const [s, setS] = useState<ServerProfile>(
    initial ?? { id: crypto.randomUUID(), name: "", host: "", port: 22, user: "root", keyPath: null },
  );
  const field = (k: keyof ServerProfile) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setS({ ...s, [k]: k === "port" ? Number(e.target.value) : e.target.value || (k === "keyPath" ? null : "") });
  const servers = useStore((x) => x.servers);
  // Any server except this one and those already routed through it (no loops).
  const routesThrough = (j: ServerProfile): boolean => {
    const seen = new Set<string>();
    for (let c: ServerProfile | undefined = j; c && !seen.has(c.id); c = servers.find((x) => x.id === c!.jumpVia)) {
      if (c.id === s.id) return true;
      seen.add(c.id);
    }
    return false;
  };
  const jumpChoices = servers.filter((j) => protocolOf(j) === "ssh" && !routesThrough(j));
  const [method, setMethod] = useState<Method>(s.useAgent ? "agent" : s.keyPath ? "key" : "password");
  const proto = protocolOf(s);
  /** Telnet auto-login password; goes to the keychain on save, never into servers.json. */
  const [pw, setPw] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const ssh = proto === "ssh";
    if (proto === "telnet" && s.user && pw) api.setSecret(s.id, pw).catch((e) => showMessage(`Could not save the password in the keychain: ${errorText(e)}`));
    onSave({
      ...s,
      name: s.name || (proto === "serial" ? (s.serial?.path ?? "serial") : s.host),
      host: proto === "serial" ? "" : s.host,
      keyPath: ssh && method === "key" ? s.keyPath : null,
      useAgent: ssh && method === "agent",
      jumpVia: ssh || proto === "rdp" ? s.jumpVia : null,
    });
  };
  return (
    <Modal title={initial ? "Edit server" : "Add server"} onClose={onClose}>
      <form onSubmit={submit} className="form">
        <label>Protocol
          <select value={proto} onChange={(e) => setS(switchProtocol(s, e.target.value as Protocol, initial))}>
            {PROTOCOLS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label>Name<input value={s.name} onChange={field("name")} placeholder="web-1 (optional)" /></label>
        {proto !== "serial" && (
        <div className="row">
          <label className="grow">Host<input required value={s.host} onChange={field("host")} placeholder="192.0.2.10" autoFocus /></label>
          <label className="port">Port<input required type="number" min={1} max={65535} value={s.port} onChange={field("port")} /></label>
        </div>
        )}
        {proto === "telnet" && <label>User <span className="hint">(optional, for auto-login)</span><input value={s.user} onChange={field("user")} /></label>}
        {proto === "rdp" && <label><span>User <span className="hint">(optional)</span></span><input value={s.user} onChange={field("user")} placeholder={"DOMAIN\\user or user"} /></label>}
        {proto !== "telnet" && proto !== "serial" && proto !== "rdp" && <label>User<input required value={s.user} onChange={field("user")} /></label>}
        {proto === "rdp" && (
          <label><span>Connect through <span className="hint">(SSH server, recommended)</span>
            <InfoTip label="About RDP over SSH">
              Opens in your computer's Remote Desktop app. Through an SSH server, RDP travels inside the SSH connection,
              so port 3389 can stay closed to the network; the host is then as seen from that server (e.g. 127.0.0.1 or 10.0.0.5).
            </InfoTip></span>
            <select value={s.jumpVia ?? ""} onChange={(e) => setS({ ...s, jumpVia: e.target.value || null })}>
              <option value="">Direct connection</option>
              {jumpChoices.map((j) => <option key={j.id} value={j.id}>{j.name} ({j.user}@{j.host})</option>)}
            </select>
          </label>
        )}
        {proto === "telnet" && <TelnetFields s={s} pw={pw} setPw={setPw} />}
        {proto === "serial" && <SerialFields s={s} setS={setS} />}
        {(proto === "ftp" || proto === "ftps") && <FtpFields s={s} setS={setS} />}
        {proto === "ssh" && <>
        <label>Log in with
          <select value={method} onChange={(e) => setMethod(e.target.value as Method)}>
            <option value="password">Password</option>
            <option value="key">Private key file</option>
            <option value="agent">SSH agent (ssh-agent, Pageant, 1Password…)</option>
          </select>
        </label>
        {method === "key" && (
          <label>Private key file
            <input required value={s.keyPath ?? ""} onChange={field("keyPath")} placeholder="~/.ssh/id_ed25519" />
          </label>
        )}
        {method === "agent" && <p className="hint">Uses your running SSH agent's keys
          <InfoTip label="About the SSH agent">Uses the keys loaded in your running SSH agent. Nothing is stored in nanoTunnel.</InfoTip></p>}
        <label><span>Connect through <span className="hint">(jump host)</span>
          <InfoTip label="About jump hosts">
            A jump host / bastion, like ssh -J. The host is resolved by the jump server, so a private address
            like 10.0.0.5 works.
          </InfoTip></span>
          <select value={s.jumpVia ?? ""} onChange={(e) => setS({ ...s, jumpVia: e.target.value || null })}>
            <option value="">Direct connection</option>
            {jumpChoices.map((j) => <option key={j.id} value={j.id}>{j.name} ({j.user}@{j.host})</option>)}
          </select>
        </label>
        </>}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" type="submit">Save</button>
        </div>
      </form>
    </Modal>
  );
}

/** Asks for the password or key passphrase. Saved only if "Remember" is ticked (OS keychain). */
export function ConnectDialog({ server, error, canRemember, onConnect, onClose }: {
  server: ServerProfile;
  error?: string;
  canRemember: boolean;
  onConnect: (secret: string, remember: boolean) => void;
  onClose: () => void;
}) {
  const [secret, setSecret] = useState("");
  const [remember, setRemember] = useState(false);
  const usesKey = !!server.keyPath;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onConnect(secret, remember);
  };
  return (
    <Modal title={`Connect to ${server.name}`} onClose={onClose}>
      <form onSubmit={submit} className="form">
        <p className="sub">{server.user}@{server.host}:{server.port}{usesKey && <> · key {server.keyPath}</>}</p>
        {error && <div className="banner error">{error}</div>}
        <label>{usesKey ? "Key passphrase (empty if none)" : "Password"}
          <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoFocus />
        </label>
        {canRemember && (
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            Remember in the system keychain
          </label>
        )}
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" type="submit">Connect</button>
        </div>
      </form>
    </Modal>
  );
}

/** Lists hosts from ~/.ssh/config; the user picks which to add. */
export function ImportDialog({ existing, onImport, onClose }: {
  existing: ServerProfile[];
  onImport: (servers: ServerProfile[]) => void;
  onClose: () => void;
}) {
  const [hosts, setHosts] = useState<ImportedHost[] | null>(null);
  const [err, setErr] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const known = (h: ImportedHost) => existing.some((s) => s.host === h.host && s.port === h.port && s.user === (h.user ?? s.user));
  useEffect(() => {
    api.importSshConfig().then((h) => {
      setHosts(h);
      setPicked(new Set(h.filter((x) => !known(x)).map((x) => x.name)));
    }, (e) => setErr(errorText(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggle = (n: string) => setPicked((p) => {
    const q = new Set(p);
    if (q.has(n)) q.delete(n); else q.add(n);
    return q;
  });
  const doImport = () => onImport((hosts ?? []).filter((h) => picked.has(h.name)).map((h) => ({
    id: crypto.randomUUID(), name: h.name, host: h.host, port: h.port,
    user: h.user ?? "root", keyPath: h.identityFile, group: "imported",
  })));
  return (
    <Modal title="Import from ~/.ssh/config" onClose={onClose}>
      {err && <div className="banner error">{err}</div>}
      {hosts && !hosts.length && <p className="sub">No hosts found in ~/.ssh/config.</p>}
      {hosts && hosts.length > 0 && (
        <ul className="import-list">
          {hosts.map((h) => (
            <li key={h.name}>
              <label className="check">
                <input type="checkbox" checked={picked.has(h.name)} onChange={() => toggle(h.name)} />
                <b>{h.name}</b>
                <span className="sub">{h.user ?? "?"}@{h.host}:{h.port}{known(h) && " · already added"}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        <button onClick={onClose}>Cancel</button>
        <button className="primary" disabled={!picked.size} onClick={doImport}>Import {picked.size || ""}</button>
      </div>
    </Modal>
  );
}

/** Trust-on-first-use prompt, raised by the Rust side while connecting. */
export function HostKeyDialog() {
  const [queue, setQueue] = useState<HostKeyRequest[]>([]);
  useEffect(() => {
    const un = listen<HostKeyRequest>("hostkey-prompt", (e) => setQueue((q) => [...q, e.payload]));
    return () => void un.then((f) => f());
  }, []);
  const req = queue[0];
  if (!req) return null;
  const answer = (accept: boolean) => {
    api.answerHostKey(req.id, accept);
    setQueue((q) => q.slice(1));
  };
  return (
    <Modal title="Unknown host key">
      <p>First connection to <b>{req.info.host}:{req.info.port}</b>. Check that this fingerprint matches the server
        (<code>ssh-keygen -lf /etc/ssh/ssh_host_{req.info.algorithm.replace("ssh-", "")}_key.pub</code> on it):</p>
      <pre className="fingerprint">{req.info.algorithm}{"\n"}{req.info.fingerprint}</pre>
      <div className="actions">
        <button onClick={() => answer(false)}>Reject</button>
        <button className="primary" onClick={() => answer(true)}>Trust and remember</button>
      </div>
    </Modal>
  );
}
