import { Channel } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useState } from "react";
import { api, errorText, Listing, Progress, RemoteEntry } from "../api";
import { fileIcon, I } from "../icons";
import { ask } from "../ask";

const fmtSize = (b: number) => {
  const u = ["B", "K", "M", "G", "T"];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) (b /= 1024), i++;
  return `${b.toFixed(i && b < 10 ? 1 : 0)}${u[i]}`;
};
const isTouch = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
const fmtTime = (t: number | null) => (t ? new Date(t * 1000).toLocaleString() : "");
function Icon({ e }: { e: RemoteEntry }) {
  const [n, c] = fileIcon(e.name, e.kind);
  return <I n={n} className={`ficon ${c}`} />;
}

interface Transfer {
  id: number;
  label: string;
  done: number;
  total: number;
  error?: string;
  finished?: boolean;
}

function Editor({ serverId, path, onClose }: { serverId: string; path: string; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [orig, setOrig] = useState("");
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  // Where `path` pointed when opened; saving refuses if it now resolves elsewhere.
  const [realPath, setRealPath] = useState<string>();
  useEffect(() => {
    api
      .readText(serverId, path)
      .then((f) => (setText(f.content), setOrig(f.content), setRealPath(f.realPath)))
      .catch((e) => setErr(errorText(e)));
  }, [serverId, path]);
  const dirty = text !== null && text !== orig;
  const doSave = async () => {
    setSaving(true);
    setErr("");
    try {
      await api.writeText(serverId, path, text!, realPath);
      setOrig(text!);
    } catch (e) {
      setErr(errorText(e));
    }
    setSaving(false);
  };
  const close = async () => (!dirty || (await ask("Discard unsaved changes?", { ok: "Discard" }))) && onClose();
  return (
    <div className="modal-backdrop">
      <div className="modal editor">
        <header>
          <code>{path}</code>
          <span className="sub">{dirty ? "modified" : ""}</span>
        </header>
        {err && <div className="banner error">{err}</div>}
        {text === null && !err && <p className="sub">Loading…</p>}
        {text !== null && (
          <textarea
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "s") (e.preventDefault(), dirty && doSave());
            }}
          />
        )}
        <div className="actions">
          <button onClick={close}>Close</button>
          <button className="primary" disabled={!dirty || saving} onClick={doSave}>{saving ? "Saving…" : "Save (Ctrl+S)"}</button>
        </div>
      </div>
    </div>
  );
}

/** SFTP browser over the server's shared connection. */
export function FileManager({ serverId }: { serverId: string }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [showHidden, setShowHidden] = useState(false);

  const load = useCallback(
    async (path: string) => {
      setBusy(true);
      setErr("");
      try {
        const l = await api.listDir(serverId, path);
        setListing(l);
        setPathInput(l.path);
        setSelected(null);
      } catch (e) {
        setErr(errorText(e));
      }
      setBusy(false);
    },
    [serverId],
  );

  useEffect(() => {
    load("");
  }, [load]);

  const cwd = listing?.path ?? "";
  const parent = cwd === "/" ? null : cwd.replace(/\/[^/]+\/?$/, "") || "/";
  const sel = listing?.entries.find((e) => e.path === selected) ?? null;
  const entries = (listing?.entries ?? []).filter((e) => showHidden || !e.name.startsWith("."));

  const run = async (f: () => Promise<unknown>) => {
    setErr("");
    try {
      await f();
      await load(cwd);
    } catch (e) {
      setErr(errorText(e));
    }
  };

  const track = (label: string) => {
    const id = Date.now() + Math.random();
    setTransfers((t) => [...t, { id, label, done: 0, total: 0 }]);
    const ch = new Channel<Progress>();
    ch.onmessage = (p) => setTransfers((t) => t.map((x) => (x.id === id ? { ...x, ...p } : x)));
    const finish = (error?: string) =>
      setTransfers((t) => t.map((x) => (x.id === id ? { ...x, finished: true, error } : x)));
    return { ch, finish };
  };

  const openEntry = async (e: RemoteEntry) => {
    if (e.kind === "dir" || (e.kind === "symlink" && (await api.dirCheck(serverId, e.path)))) load(e.path);
    else setEditing(e.path);
  };

  const download = async (e: RemoteEntry) => {
    const local = await save({ defaultPath: e.name, title: "Save file as" });
    if (!local) return;
    const { ch, finish } = track(`↓ ${e.name}`);
    api.download(serverId, e.path, local, ch).then(() => finish(), (x) => finish(errorText(x)));
  };

  const upload = async () => {
    const picked = await open({ multiple: true, title: "Upload to " + cwd });
    const files = Array.isArray(picked) ? picked : picked ? [picked] : [];
    for (const local of files) {
      const name = local.split(/[\\/]/).pop()!;
      const { ch, finish } = track(`↑ ${name}`);
      api.upload(serverId, local, cwd, ch).then(
        () => (finish(), load(cwd)),
        (x) => finish(errorText(x)),
      );
    }
  };

  return (
    <div className="files">
      <div className="files-bar">
        <button disabled={!parent || busy} onClick={() => parent && load(parent)} title="Parent folder"><I n="levelUp" /></button>
        <button disabled={busy} onClick={() => load(cwd)} title="Refresh"><I n="refresh" /></button>
        <form className="grow" onSubmit={(e) => (e.preventDefault(), load(pathInput))}>
          <input className="path" value={pathInput} onChange={(e) => setPathInput(e.target.value)} spellCheck={false} />
        </form>
        <label className="toggle"><input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> hidden</label>
        <button onClick={upload}><I n="upload" /> Upload</button>
        <button onClick={() => {
          const n = prompt("New folder name");
          if (n) run(() => api.mkdir(serverId, cwd, n));
        }}><I n="folder" /> New folder</button>
      </div>

      {err && <div className="banner error">{err}</div>}

      <div className="files-table">
        <table>
          <thead>
            <tr><th>Name</th><th className="num">Size</th><th>Modified</th><th>Mode</th><th>Owner</th></tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr
                key={e.path}
                className={e.path === selected ? "sel" : ""}
                // Touch screens have no double-click: one tap opens folders, selects files.
                onClick={() => (isTouch && e.kind === "dir" ? openEntry(e) : setSelected(e.path))}
                onDoubleClick={() => openEntry(e)}
              >
                <td className="name"><Icon e={e} />{e.name}</td>
                <td className="num">{e.kind === "dir" ? "" : fmtSize(e.size)}</td>
                <td>{fmtTime(e.modified)}</td>
                <td><code>{e.mode}</code></td>
                <td>{e.owner}</td>
              </tr>
            ))}
            {listing && !entries.length && <tr><td colSpan={5} className="sub">Empty folder</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="files-foot">
        {sel ? (
          <>
            <span className="sub">{sel.name}</span>
            {sel.kind !== "dir" && <button onClick={() => download(sel)}><I n="import" /> Download</button>}
            {sel.kind === "file" && <button onClick={() => setEditing(sel.path)}><I n="pencil" /> Edit</button>}
            <button onClick={() => {
              const n = prompt("Rename to", sel.name);
              if (n && n !== sel.name) run(() => api.rename(serverId, sel.path, n));
            }}><I n="pencil" /> Rename</button>
            <button className="danger" onClick={async () =>
              (await ask(`Delete ${sel.name}?${sel.kind === "dir" ? " (only empty folders can be deleted)" : ""}`, { ok: "Delete" })) &&
              run(() => api.remove(serverId, sel.path))
            }><I n="trash" /> Delete</button>
          </>
        ) : (
          <span className="sub">{entries.length} items · {isTouch ? "tap a folder to open" : "double-click to open"}</span>
        )}
      </div>

      {transfers.length > 0 && (
        <div className="transfers">
          {transfers.map((t) => (
            <div key={t.id} className="transfer">
              <span>{t.label}</span>
              <div className="bar"><div className={`fill ${t.error ? "crit" : "ok"}`} style={{ width: `${t.total ? (t.done / t.total) * 100 : t.finished ? 100 : 0}%` }} /></div>
              <span className="sub">{t.error ?? (t.finished ? "done" : `${fmtSize(t.done)} / ${fmtSize(t.total)}`)}</span>
            </div>
          ))}
          <button className="link" onClick={() => setTransfers((t) => t.filter((x) => !x.finished))}>Clear finished</button>
        </div>
      )}

      {editing && <Editor serverId={serverId} path={editing} onClose={() => (setEditing(null), load(cwd))} />}
    </div>
  );
}
