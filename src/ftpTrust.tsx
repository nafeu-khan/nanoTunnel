import { createRoot } from "react-dom/client";
import { Modal } from "./components/Dialogs";

export interface CertInfo {
  host: string;
  port: number;
  fingerprint: string;
  reason: string;
  /** A different certificate was trusted for this server before. */
  changed: boolean;
}

/**
 * Asks whether to trust an FTPS certificate that failed validation (self-signed, expired,
 * wrong name …). Resolves "once" (until the app quits), "always" (saved like known_hosts)
 * or null (don't connect).
 */
export function askCertTrust(c: CertInfo): Promise<"once" | "always" | null> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const done = (v: "once" | "always" | null) => {
      resolve(v);
      setTimeout(() => { root.unmount(); host.remove(); });
    };
    root.render(
      <Modal title="Untrusted FTPS certificate" onClose={() => done(null)}>
        {c.changed && (
          <div className="banner error">
            This server now shows a different certificate than the one you trusted before. This may be a
            man-in-the-middle attack; trust it only if you know why it changed.
          </div>
        )}
        <p className="prompt-msg">
          The certificate of <b>{c.host}:{c.port}</b> could not be verified: {c.reason}.
          {"\n\n"}Compare its SHA-256 fingerprint with the one on the server before trusting it:
        </p>
        <p><code style={{ wordBreak: "break-all" }}>{c.fingerprint}</code></p>
        <div className="actions">
          <button autoFocus onClick={() => done(null)}>Cancel</button>
          <button onClick={() => done("once")}>Trust once</button>
          <button className="primary" onClick={() => done("always")}>Always trust</button>
        </div>
      </Modal>,
    );
  });
}
