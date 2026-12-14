// Server form parts for the non-SSH protocols (Telnet, serial, FTP/FTPS). Used by ServerForm in Dialogs.tsx.
import { useEffect, useState } from "react";
import { api, errorText, Protocol, protocolOf, SerialConfig, ServerProfile } from "../api";
import { isAndroid } from "../androidFiles";
import { InfoTip } from "./InfoTip";

export const PROTOCOLS: { id: Protocol; label: string }[] = [
  { id: "ssh", label: "SSH" },
  { id: "telnet", label: "Telnet" },
  { id: "serial", label: "Serial (console cable)" },
  { id: "ftp", label: "FTP" },
  { id: "ftps", label: "FTPS (FTP over TLS)" },
  { id: "rdp", label: "RDP (Remote Desktop)" },
];

export const DEFAULT_SERIAL: SerialConfig = { path: "", baud: 115200, dataBits: 8, parity: "none", stopBits: 1, flow: "none" };
const BAUDS = [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

export function defaultPort(p: Protocol, implicitTls?: boolean): number {
  return p === "rdp" ? 3389 : p === "telnet" ? 23 : p === "ftp" ? 21 : p === "ftps" ? (implicitTls ? 990 : 21) : p === "serial" ? 0 : 22;
}

/** The profile after picking another protocol: default port, fitting sub-settings. */
export function switchProtocol(s: ServerProfile, p: Protocol, initial?: ServerProfile): ServerProfile {
  const sameAsSaved = initial && protocolOf(initial) === p;
  const ftp = p === "ftp" || p === "ftps";
  return {
    ...s,
    protocol: p === "ssh" ? undefined : p,
    port: sameAsSaved ? initial!.port : defaultPort(p, s.ftp?.implicitTls),
    // Telnet auto-login is off unless a user is filled in, so start empty there.
    user: sameAsSaved ? initial!.user : p === "telnet" || p === "serial" ? "" : p === "rdp" ? (s.user === "root" ? "" : s.user) : s.user || (p === "ssh" ? "root" : ""),
    serial: p === "serial" ? (s.serial ?? { ...DEFAULT_SERIAL }) : s.serial,
    ftp: ftp ? (s.ftp ?? { passive: true }) : s.ftp,
  };
}

const Unencrypted = ({ what }: { what: string }) => (
  <div className="banner warn">
    <b>Unencrypted</b> · {what} sends everything in plain text
    <InfoTip label={`About ${what} security`}>
      The password and everything you type cross the network in plain text. Use {what} only on trusted
      networks or for devices that offer nothing else.
    </InfoTip>
  </div>
);

/** Telnet: the optional auto-login password (kept in the OS keychain, never in servers.json). */
export function TelnetFields({ s, pw, setPw }: { s: ServerProfile; pw: string; setPw: (v: string) => void }) {
  return (
    <>
      <Unencrypted what="Telnet" />
      {s.user && (
        <label><span>Password <span className="hint">(optional)</span>
          <InfoTip label="About the Telnet password">Saved in the system keychain and typed at the "Password:" prompt.</InfoTip></span>
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="leave empty to keep a saved one" autoComplete="new-password" />
        </label>
      )}
      <p className="hint">Empty user = log in by hand
        <InfoTip label="About Telnet auto-login">
          With a user, nanoTunnel types it at the "login:" / "Username:" prompt, then the password at "Password:".
          Leave the user empty to log in by hand.
        </InfoTip>
      </p>
    </>
  );
}

export function FtpFields({ s, setS }: { s: ServerProfile; setS: (s: ServerProfile) => void }) {
  const ftp = s.ftp ?? { passive: true };
  const ftps = protocolOf(s) === "ftps";
  return (
    <>
      {!ftps && <Unencrypted what="FTP" />}
      <label className="check">
        <input type="checkbox" checked={ftp.passive} onChange={(e) => setS({ ...s, ftp: { ...ftp, passive: e.target.checked } })} />
        Passive mode
        <InfoTip label="About passive mode">Works through NAT and most firewalls. Keep it on unless the server needs active mode.</InfoTip>
      </label>
      {ftps && (
        <label className="check">
          <input type="checkbox" checked={!!ftp.implicitTls}
            onChange={(e) => setS({ ...s, ftp: { ...ftp, implicitTls: e.target.checked }, port: e.target.checked ? 990 : s.port === 990 ? 21 : s.port })} />
          Implicit TLS (port 990)
          <InfoTip label="About implicit TLS">On: TLS from the start, usually port 990. Off: explicit AUTH TLS on port 21.</InfoTip>
        </label>
      )}
      <p className="hint">Password asked on connect
        <InfoTip label="About the FTP password">It is asked when you connect and can be remembered in the system keychain, like SSH.</InfoTip>
      </p>
    </>
  );
}

export function SerialFields({ s, setS }: { s: ServerProfile; setS: (s: ServerProfile) => void }) {
  const c = s.serial ?? DEFAULT_SERIAL;
  const set = (p: Partial<SerialConfig>) => setS({ ...s, serial: { ...c, ...p } });
  const [ports, setPorts] = useState<{ path: string; label: string }[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [customBaud, setCustomBaud] = useState(!BAUDS.includes(c.baud));
  const refresh = () => {
    setErr(null);
    api.serialPorts().then(setPorts, (e) => (setPorts([]), setErr(errorText(e))));
  };
  useEffect(() => void (!isAndroid && refresh()), []);
  if (isAndroid) return <div className="banner warn">Serial ports are not available on Android.</div>;
  return (
    <>
      <div className="row">
        <label className="grow">Port
          <input required list="nt-serial-ports" value={c.path} onChange={(e) => set({ path: e.target.value })}
            placeholder={navigator.userAgent.includes("Windows") ? "COM3" : "/dev/ttyUSB0"} autoFocus />
          <datalist id="nt-serial-ports">
            {ports?.map((p) => <option key={p.path} value={p.path}>{p.label}</option>)}
          </datalist>
        </label>
        <button type="button" onClick={refresh} title="Look for serial ports again" style={{ alignSelf: "flex-end" }}>Refresh</button>
      </div>
      {ports && !ports.length && !err && <p className="hint">No serial ports found
        <InfoTip label="No serial ports">Plug the cable in and press Refresh, or type the device path.</InfoTip></p>}
      {ports && ports.length > 0 && <p className="hint">Found: {ports.map((p) => (p.label ? `${p.path} (${p.label})` : p.path)).join(", ")}</p>}
      {err && <p className="hint">Could not list ports: {err}</p>}
      <div className="row">
        <label className="grow">Baud
          {customBaud ? (
            <input required type="number" min={50} max={4000000} value={c.baud} onChange={(e) => set({ baud: Number(e.target.value) })} />
          ) : (
            <select value={c.baud} onChange={(e) => (e.target.value === "custom" ? setCustomBaud(true) : set({ baud: Number(e.target.value) }))}>
              {BAUDS.map((b) => <option key={b} value={b}>{b}</option>)}
              <option value="custom">Custom…</option>
            </select>
          )}
        </label>
        <label>Data bits
          <select value={c.dataBits} onChange={(e) => set({ dataBits: Number(e.target.value) as SerialConfig["dataBits"] })}>
            {[8, 7, 6, 5].map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
        </label>
        <label>Parity
          <select value={c.parity} onChange={(e) => set({ parity: e.target.value as SerialConfig["parity"] })}>
            <option value="none">None</option><option value="even">Even</option><option value="odd">Odd</option>
          </select>
        </label>
        <label>Stop bits
          <select value={c.stopBits} onChange={(e) => set({ stopBits: Number(e.target.value) as SerialConfig["stopBits"] })}>
            <option value={1}>1</option><option value={2}>2</option>
          </select>
        </label>
      </div>
      <label>Flow control
        <select value={c.flow} onChange={(e) => set({ flow: e.target.value as SerialConfig["flow"] })}>
          <option value="none">None</option>
          <option value="software">Software (XON/XOFF)</option>
          <option value="hardware">Hardware (RTS/CTS)</option>
        </select>
      </label>
      <p className="hint">Usually 115200 or 9600, 8N1, no flow control
        <InfoTip label="About serial settings">
          Most consoles use 115200 or 9600, 8N1, no flow control. On Linux your user needs access to the port
          (usually the dialout or uucp group).
        </InfoTip>
      </p>
    </>
  );
}
