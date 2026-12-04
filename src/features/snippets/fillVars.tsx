import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Modal } from "../../components/Dialogs";
import { fillVars, parseVars, SnippetVar } from "./vars";
import "./snippets.css";

/**
 * Asks for the snippet's variables (`{service}`, `{path:/var/log}`) and returns the
 * finished command, or null on Cancel. Without variables it returns the command as is.
 */
export function fillSnippet(command: string, title = "Fill in the snippet"): Promise<string | null> {
  const vars = parseVars(command);
  if (!vars.length) return Promise.resolve(fillVars(command, {}));
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const finish = (v: string | null) => {
      resolve(v);
      setTimeout(() => { root.unmount(); host.remove(); });
    };
    root.render(<VarsForm command={command} vars={vars} title={title} onDone={finish} />);
  });
}

function VarsForm({ command, vars, title, onDone }: {
  command: string; vars: SnippetVar[]; title: string; onDone: (v: string | null) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(vars.map((v) => [v.name, v.def])));
  const missing = vars.filter((v) => !values[v.name]?.trim()).map((v) => v.name);
  const preview = fillVars(command, values);
  return (
    <Modal title={title} onClose={() => onDone(null)} className="snp-vars">
      <form className="form" onSubmit={(e) => { e.preventDefault(); if (!missing.length) onDone(preview); }}>
        {vars.map((v, i) => (
          <label key={v.name}>{v.name}
            <input autoFocus={i === 0} value={values[v.name] ?? ""} placeholder={v.def || undefined} spellCheck={false} autoComplete="off"
              onChange={(e) => setValues({ ...values, [v.name]: e.target.value })}
              onKeyDown={(e) => e.key === "Escape" && onDone(null)} />
          </label>
        ))}
        <pre className="snp-preview">{preview}</pre>
        <div className="actions">
          <button type="button" onClick={() => onDone(null)}>Cancel</button>
          <button type="submit" className="primary" disabled={!!missing.length}
            title={missing.length ? `Fill in: ${missing.join(", ")}` : undefined}>OK</button>
        </div>
      </form>
    </Modal>
  );
}
