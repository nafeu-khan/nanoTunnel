import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Modal } from "./components/Dialogs";

export type PromptOpts = {
  title?: string;
  /** Initial text (e.g. the current name for a rename). */
  value?: string;
  ok?: string;
  placeholder?: string;
  /** Hide the typed text (sudo password etc.). */
  password?: boolean;
  /** Return an error message to keep the dialog open, or null when the value is fine. */
  validate?: (v: string) => string | null;
};

/**
 * In-app text input. Use this instead of window.prompt(): inside the Tauri webview
 * prompt()/alert() are not real dialogs. Resolves to the text, or null on Cancel/Escape.
 */
export function promptText(message: string, opts: PromptOpts = {}): Promise<string | null> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let done = false;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      resolve(v);
      setTimeout(() => { root.unmount(); host.remove(); });
    };
    root.render(<PromptDialog message={message} opts={opts} onDone={finish} />);
  });
}

/** In-app message box (replaces window.alert()). */
export function showMessage(message: string, title = "nanoTunnel"): Promise<void> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const close = () => { resolve(); setTimeout(() => { root.unmount(); host.remove(); }); };
    root.render(
      <Modal title={title} onClose={close}>
        <p className="prompt-msg">{message}</p>
        <div className="actions"><button className="primary" autoFocus onClick={close}>OK</button></div>
      </Modal>,
    );
  });
}

function PromptDialog({ message, opts, onDone }: { message: string; opts: PromptOpts; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(opts.value ?? "");
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const submit = () => {
    const e = opts.validate?.(v) ?? null;
    if (e) return setErr(e);
    onDone(v);
  };
  return (
    <Modal title={opts.title ?? "nanoTunnel"} onClose={() => onDone(null)}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <label>{message}
          <input
            ref={input}
            type={opts.password ? "password" : "text"}
            value={v}
            placeholder={opts.placeholder}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => { setV(e.target.value); setErr(null); }}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onDone(null); } }}
          />
        </label>
        {err && <div className="banner error">{err}</div>}
        <div className="actions">
          <button type="button" onClick={() => onDone(null)}>Cancel</button>
          <button type="submit" className="primary">{opts.ok ?? "OK"}</button>
        </div>
      </form>
    </Modal>
  );
}
