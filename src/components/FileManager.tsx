import { Channel } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { KeyboardEvent, MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import { BulkReport, errorText, Listing, Progress, RemoteEntry } from "../api";
import { copyText } from "../clipboard";
import { fileIcon, I } from "../icons";
import { ask } from "../ask";
import { androidSaveTarget, isAndroid } from "../androidFiles";
import { fileBackend } from "../fileBackend";
import { promptText, showMessage } from "../promptText";
import { useFileDrop } from "../useFileDrop";
import { InfoTip } from "./InfoTip";
import { CodeEditor, detectLang } from "./CodeEditor";
import { api } from "../api";
import { archiveInfo } from "../archive";

const fmtSize = (b: number) => {
  const u = ["B", "K", "M", "G", "T"];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) (b /= 1024), i++;
  return `${b.toFixed(i && b < 10 ? 1 : 0)}${u[i]}`;
};
const isTouch = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
/** `rwxr-xr-x` → `755` (prefill for the permissions prompt). */
const modeOctal = (m: string) =>
  /^[rwxsStT-]{9}$/.test(m)
    ? [0, 3, 6].map((i) => (m[i] === "r" ? 4 : 0) + (m[i + 1] === "w" ? 2 : 0) + (/[xst]/.test(m[i + 2]) ? 1 : 0)).join("")
    : "644";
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
  /** What done/total count: bytes (transfers) or entries (deletes); "busy": no progress (extract). */
  unit?: "bytes" | "entries" | "busy";
}

function Editor({ serverId, path, onClose }: { serverId: string; path: string; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [orig, setOrig] = useState("");
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  // Where `path` pointed when opened; saving refuses if it now resolves elsewhere.
  const [realPath, setRealPath] = useState<string>();
  useEffect(() => {
    fileBackend(serverId)
      .readText(path)
      .then((f) => (setText(f.content), setOrig(f.content), setRealPath(f.realPath)))
      .catch((e) => setErr(errorText(e)));
  }, [serverId, path]);
  const dirty = text !== null && text !== orig;
  const doSave = async () => {
    setSaving(true);
    setErr("");
    try {
      await fileBackend(serverId).writeText(path, text!, realPath);
      setOrig(text!);
    } catch (e) {
      setErr(errorText(e));
    }
    setSaving(false);
  };
  const close = async () => (!dirty || (await ask("Discard unsaved changes?", { ok: "Discard" }))) && onClose();
  const lang = detectLang(path);
  return (
    <div className="modal-backdrop">
      <div className="modal editor">
        <header>
          <code>{path}</code>
          <span className="sub">{[dirty && "modified", lang?.name].filter(Boolean).join(" · ")}</span>
        </header>
        {err && <div className="banner error">{err}</div>}
        {text === null && !err && <p className="sub">Loading…</p>}
        {text !== null && (
          <CodeEditor key={path} value={text} lang={lang} onChange={setText} onSave={() => dirty && !saving && doSave()} />
        )}
        <div className="actions">
          <button onClick={close}>Close</button>
          <button className="primary" disabled={!dirty || saving} onClick={doSave}>{saving ? "Saving…" : "Save (Ctrl+S)"}</button>
        </div>
      </div>
    </div>
  );
}

/** Short "a, b and 3 more" style list for confirmations: up to 10 names, one per line. */
function nameList(items: RemoteEntry[]): string {
  const lines = items.slice(0, 10).map((e) => (e.kind === "dir" ? `• ${e.name}/  (folder, including everything inside)` : `• ${e.name}`));
  if (items.length > 10) lines.push(`…and ${items.length - 10} more`);
  return lines.join("\n");
}
const count = (n: number, what = "item") => `${n} ${what}${n === 1 ? "" : "s"}`;
/** First few per-item errors of a bulk action, for the error banner. */
function failures(verb: string, r: BulkReport): string {
  if (!r.failed) return "";
  const shown = r.errors.slice(0, 5).map((x) => `${x.path}: ${x.error}`);
  const more = r.failed - shown.length;
  return `Could not ${verb} ${count(r.failed)}: ${shown.join(" · ")}${more > 0 ? ` · and ${more} more` : ""}`;
}

/** SFTP browser over the server's shared connection. */
export function FileManager({ serverId }: { serverId: string }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  // Selected entries by path. Click = one, Ctrl/Cmd+click = toggle, Shift+click = range
  // from `anchor`; checkboxes and long-press (touch) toggle.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [showHidden, setShowHidden] = useState(false);
  // SFTP for SSH profiles, FTP/FTPS for ftp/ftps profiles (src/fileBackend.ts).
  const fb = fileBackend(serverId);

  const load = useCallback(
    async (path: string) => {
      setBusy(true);
      setErr("");
      try {
        const l = await fileBackend(serverId).listDir(path);
        setListing(l);
        setPathInput(l.path);
        // Paths are absolute: another folder keeps nothing, a refresh keeps what still exists.
        const now = new Set(l.entries.map((e) => e.path));
        setSelected((s) => new Set([...s].filter((p) => now.has(p))));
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
  const entries = (listing?.entries ?? []).filter((e) => showHidden || !e.name.startsWith("."));
  // Only what is shown counts (hidden files deselect when "hidden" is switched off).
  const selItems = entries.filter((e) => selected.has(e.path));
  const sel = selItems.length === 1 ? selItems[0] : null;
  const allSelected = entries.length > 0 && selItems.length === entries.length;

  const headCheck = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (headCheck.current) headCheck.current.indeterminate = selItems.length > 0 && !allSelected;
  });

  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(""), 2500);
    return () => clearTimeout(t);
  }, [note]);

  // Drop local files onto the view to upload them into the folder shown.
  const root = useRef<HTMLDivElement>(null);
  const dropOver = useFileDrop(root, !!listing, (paths) => uploadPaths(paths));

  const run = async (f: () => Promise<unknown>) => {
    setErr("");
    try {
      await f();
      await load(cwd);
    } catch (e) {
      setErr(errorText(e));
    }
  };

  const track = (label: string, unit: Transfer["unit"] = "bytes") => {
    const id = Date.now() + Math.random();
    setTransfers((t) => [...t, { id, label, done: 0, total: 0, unit }]);
    const ch = new Channel<Progress>();
    ch.onmessage = (p) => setTransfers((t) => t.map((x) => (x.id === id ? { ...x, ...p } : x)));
    const finish = (error?: string) =>
      setTransfers((t) => t.map((x) => (x.id === id ? { ...x, finished: true, error } : x)));
    return { ch, finish, id };
  };

  // ── selection ──
  const selectOnly = (e: RemoteEntry) => ((anchor.current = e.path), setSelected(new Set([e.path])));
  const toggle = (e: RemoteEntry) => {
    anchor.current = e.path;
    setSelected((s) => {
      const n = new Set(s);
      n.has(e.path) ? n.delete(e.path) : n.add(e.path);
      return n;
    });
  };
  /** Shift+click: anchor..e; with Ctrl/Cmd added to the selection, else replacing it. */
  const selectRange = (e: RemoteEntry, add: boolean) => {
    const a = entries.findIndex((x) => x.path === anchor.current);
    if (a < 0) return selectOnly(e);
    const b = entries.findIndex((x) => x.path === e.path);
    const range = entries.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.path);
    setSelected((s) => new Set([...(add ? s : []), ...range]));
  };
  const selectAll = () => setSelected(new Set(entries.map((e) => e.path)));
  const clearSel = () => setSelected(new Set());

  // Long-press on touch screens toggles; afterwards taps toggle while anything is selected.
  const press = useRef<{ timer?: number; fired?: boolean }>({});
  const pressStart = (e: RemoteEntry) => {
    press.current.fired = false;
    clearTimeout(press.current.timer);
    press.current.timer = window.setTimeout(() => {
      press.current.fired = true;
      navigator.vibrate?.(15);
      toggle(e);
    }, 500);
  };
  const pressEnd = () => clearTimeout(press.current.timer);

  const rowClick = (ev: MouseEvent, e: RemoteEntry) => {
    if (press.current.fired) return void (press.current.fired = false);
    if (ev.shiftKey) return selectRange(e, ev.ctrlKey || ev.metaKey);
    if (ev.ctrlKey || ev.metaKey) return toggle(e);
    if (isTouch) {
      // Touch screens have no double-click: one tap opens folders, selects files;
      // while a selection exists, taps add/remove instead.
      if (selItems.length) return toggle(e);
      if (e.kind === "dir") return void openEntry(e);
    }
    selectOnly(e);
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    const t = ev.target as HTMLElement;
    if (editing || t.closest("input:not([type=checkbox]), textarea, select, [contenteditable]")) return;
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a") {
      ev.preventDefault();
      selectAll();
    } else if (ev.key === "Escape" && selItems.length) {
      clearSel();
    } else if (ev.key === "Delete" && selItems.length) {
      ev.preventDefault();
      deleteItems(selItems);
    }
  };

  const openEntry = async (e: RemoteEntry) => {
    if (e.kind === "dir" || (e.kind === "symlink" && (await fb.dirCheck(e.path)))) load(e.path);
    else setEditing(e.path);
  };

  // ── single-item actions ──
  const download = async (e: RemoteEntry) => {
    if (isAndroid) {
      // No file paths on Android: system picker (content:// URI) or the Downloads folder.
      const t = await androidSaveTarget(e.name);
      if (!t) return;
      const { ch, finish } = track(`↓ ${e.name}`);
      return void fb.downloadAndroid(e.path, t.target, ch).then(() => finish(), (x) => finish(errorText(x)));
    }
    const local = await save({ defaultPath: e.name, title: "Save file as" });
    if (!local) return;
    const { ch, finish } = track(`↓ ${e.name}`);
    fb.download(e.path, local, ch).then(() => finish(), (x) => finish(errorText(x)));
  };

  const upload = async (directory = false) => {
    const picked = await open({ multiple: true, directory, title: "Upload to " + cwd });
    uploadPaths(Array.isArray(picked) ? picked : picked ? [picked] : []);
  };
  /** Same path for the Upload buttons and for files and folders dropped onto the view. */
  const uploadPaths = async (locals: string[]) => {
    if (!locals.length) return;
    const dir = cwd;
    if (isAndroid) {
      // Picker URIs, files only: one upload each, as before.
      for (const local of locals) {
        const name = local.split(/[\\/]/).pop()!;
        const { ch, finish } = track(`↑ ${name}`);
        fb.upload(local, dir, ch).then(
          () => (finish(), load(dir)),
          (x) => finish(errorText(x)),
        );
      }
      return;
    }
    const { ch, finish } = track(`↑ ${locals.length === 1 ? locals[0].split(/[\\/]/).pop() : count(locals.length)}`);
    try {
      const r = await fb.uploadMany(locals, dir, ch);
      finish(r.failed ? `${r.failed} failed` : undefined);
      await load(dir);
      const skipped = r.skipped.length ? `Skipped ${count(r.skipped.length)} (links or special files): ${r.skipped.slice(0, 5).join(", ")}${r.skipped.length > 5 ? " …" : ""}` : "";
      if (r.failed || skipped) setErr([failures("upload", r), skipped].filter(Boolean).join(" — "));
    } catch (x) {
      finish(errorText(x));
      setErr(errorText(x));
    }
  };

  // ── bulk actions (also used for a single item) ──
  const label = (items: RemoteEntry[]) => (items.length === 1 ? items[0].name : count(items.length));

  /** Recursive delete: files, links (never followed) and folders with everything inside. */
  const deleteItems = async (items: RemoteEntry[]) => {
    if (!items.length) return;
    const dirs = items.some((e) => e.kind === "dir");
    const msg =
      `Delete ${items.length === 1 ? items[0].name : count(items.length)}?\n\n${nameList(items)}\n\n` +
      (dirs ? "Folders are deleted including everything inside. " : "") +
      "This cannot be undone.";
    if (!(await ask(msg, { title: "Delete", ok: "Delete" }))) return;
    const { ch, finish } = track(`Delete ${label(items)}`, "entries");
    try {
      const r = await fb.removeMany(items.map((e) => e.path), ch);
      finish(r.failed ? `${r.failed} failed` : undefined);
      await load(cwd);
      if (r.failed) setErr(failures("delete", r));
    } catch (x) {
      finish(errorText(x));
      setErr(errorText(x));
    }
  };

  /** Desktop: pick a local folder, folders download recursively. Android: one save picker per file. */
  const downloadItems = async (items: RemoteEntry[]) => {
    if (!items.length) return;
    if (isAndroid) {
      const files = items.filter((e) => e.kind !== "dir");
      if (files.length < items.length)
        await showMessage(`Folders can't be downloaded on Android; ${files.length ? `downloading the ${count(files.length, "file")} only` : "nothing to download"}.`, "Download");
      for (const e of files) await download(e);
      return;
    }
    const dir = await open({ directory: true, title: `Download ${label(items)} into folder` });
    if (!dir || Array.isArray(dir)) return;
    const { ch, finish } = track(`↓ ${label(items)}`);
    try {
      const r = await fb.downloadMany(items.map((e) => e.path), dir, ch);
      finish(r.failed ? `${r.failed} failed` : undefined);
      const skipped = r.skipped.length ? `Skipped ${count(r.skipped.length)} (links to folders or special files): ${r.skipped.slice(0, 5).join(", ")}${r.skipped.length > 5 ? " …" : ""}` : "";
      if (r.failed || skipped) setErr([failures("download", r), skipped].filter(Boolean).join(" — "));
    } catch (x) {
      finish(errorText(x));
    }
  };

  const moveItems = async (items: RemoteEntry[]) => {
    if (!items.length) return;
    const dest = await promptText(`Move ${label(items)} to folder`, {
      title: "Move to",
      value: cwd,
      ok: "Move",
      validate: (v) => (v.trim() ? null : "Enter a folder"),
    });
    if (!dest?.trim() || dest.trim() === cwd) return;
    try {
      const r = await fb.moveMany(items.map((e) => e.path), dest.trim());
      await load(cwd);
      if (r.failed) setErr(failures("move", r));
      else setNote(`Moved ${count(r.done)}`);
    } catch (x) {
      setErr(errorText(x));
    }
  };

  /** Extract on the server (one process, the server's own unzip/tar/7z/unrar). SSH only. */
  const extractItem = async (e: RemoteEntry) => {
    const info = archiveInfo(e.name);
    if (!info) return;
    const dest = await promptText(info.single ? `Decompress ${e.name} to` : `Extract ${e.name} into folder`, {
      title: "Extract",
      value: `${cwd === "/" ? "" : cwd}/${info.stem}`,
      ok: "Extract",
      validate: (v) => (v.trim().startsWith("/") ? null : "Enter a full path starting with /"),
    });
    const d = dest?.trim().replace(/(.)\/+$/, "$1");
    if (!d) return;
    const go = async (overwrite: boolean) => {
      const { finish, id } = track(`Extract ${e.name}`, "busy");
      try {
        const r = await api.extract(serverId, e.path, d, overwrite);
        if (r.status === "exists") {
          setTransfers((t) => t.filter((x) => x.id !== id));
          const what = info.single ? "This file will be replaced." : "Files with the same names inside it will be replaced.";
          if (await ask(`${d} already exists. ${what}`, { title: "Extract", ok: "Replace" })) await go(true);
          return;
        }
        finish();
        await load(cwd);
      } catch (x) {
        finish(errorText(x));
        setErr(errorText(x));
      }
    };
    await go(false);
  };

  const copyPaths = async (items: RemoteEntry[]) => {
    try {
      await copyText(items.map((e) => e.path).join("\n"));
      setNote(items.length === 1 ? "Path copied" : `${count(items.length, "path")} copied`);
    } catch (x) {
      setErr(errorText(x));
    }
  };

  return (
    <div className={`files${dropOver ? " drop-over" : ""}`} ref={root} tabIndex={-1} onKeyDown={onKeyDown}>
      <div className="files-bar">
        <button disabled={!parent || busy} onClick={() => parent && load(parent)} title="Parent folder"><I n="levelUp" /></button>
        <button disabled={busy} onClick={() => load(cwd)} title="Refresh"><I n="refresh" /></button>
        <form className="grow" onSubmit={(e) => (e.preventDefault(), load(pathInput))}>
          <input className="path" value={pathInput} onChange={(e) => setPathInput(e.target.value)} spellCheck={false} />
        </form>
        <label className="toggle"><input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> hidden</label>
        <button onClick={() => upload()}><I n="upload" /> Upload</button>
        {!isAndroid && <button onClick={() => upload(true)}><I n="upload" /> Upload folder</button>}
        <button onClick={async () => {
          const n = await promptText("Name of the new folder", { title: "New folder", ok: "Create", validate: (v) => (v.trim() ? null : "Enter a name") });
          if (n?.trim()) run(() => fb.mkdir(cwd, n.trim()));
        }}><I n="folder" /> New folder</button>
      </div>

      {err && <div className="banner error">{err}</div>}

      <div className="files-table">
        <table>
          <thead>
            <tr>
              <th className="chk">
                <input ref={headCheck} type="checkbox" title="Select all (Ctrl+A)" aria-label="Select all" disabled={!entries.length}
                  checked={allSelected} onChange={() => (allSelected ? clearSel() : selectAll())} />
              </th>
              <th>Name</th><th className="num">Size</th><th>Modified</th><th>Mode</th><th>Owner</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr
                key={e.path}
                className={selected.has(e.path) ? "sel" : ""}
                onClick={(ev) => rowClick(ev, e)}
                onDoubleClick={(ev) => !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && openEntry(e)}
                onTouchStart={() => pressStart(e)}
                onTouchEnd={pressEnd}
                onTouchMove={pressEnd}
                onTouchCancel={pressEnd}
                onContextMenu={(ev) => isTouch && ev.preventDefault()}
              >
                <td className="chk" onClick={(ev) => ev.stopPropagation()} onTouchStart={(ev) => ev.stopPropagation()} onDoubleClick={(ev) => ev.stopPropagation()}>
                  <input type="checkbox" aria-label={`Select ${e.name}`} checked={selected.has(e.path)}
                    onChange={() => {}} onClick={(ev) => (ev.shiftKey ? selectRange(e, true) : toggle(e))} />
                </td>
                <td className="name"><Icon e={e} />{e.name}</td>
                <td className="num">{e.kind === "dir" ? "" : fmtSize(e.size)}</td>
                <td>{fmtTime(e.modified)}</td>
                <td><code>{e.mode}</code></td>
                <td>{e.owner}</td>
              </tr>
            ))}
            {listing && !entries.length && <tr><td colSpan={6} className="sub">Empty folder</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="files-foot">
        {selItems.length > 1 ? (
          <>
            <span className="sub"><b>{selItems.length} selected</b>{note && ` · ${note}`}</span>
            <button className="danger" onClick={() => deleteItems(selItems)} title="Delete (Del)"><I n="trash" /> Delete</button>
            <button onClick={() => downloadItems(selItems)}><I n="import" /> Download</button>
            <button onClick={() => moveItems(selItems)}><I n="folderOpen" /> Move to…</button>
            <button onClick={() => copyPaths(selItems)}><I n="link" /> Copy paths</button>
            <button onClick={clearSel} title="Clear selection (Esc)"><I n="close" /> Clear</button>
          </>
        ) : sel ? (
          <>
            <span className="sub">{sel.name}{note && ` · ${note}`}</span>
            {sel.kind === "dir"
              ? !isAndroid && <button onClick={() => downloadItems([sel])}><I n="import" /> Download</button>
              : <button onClick={() => download(sel)}><I n="import" /> Download</button>}
            {sel.kind === "file" && <button onClick={() => setEditing(sel.path)}><I n="pencil" /> Edit</button>}
            {sel.kind === "file" && fb.kind === "sftp" && archiveInfo(sel.name) && <button onClick={() => extractItem(sel)}><I n="fileArchive" /> Extract</button>}
            <button onClick={async () => {
              const n = await promptText(`Rename ${sel.name} to`, { title: "Rename", value: sel.name, ok: "Rename", validate: (v) => (v.trim() ? null : "Enter a name") });
              if (n?.trim() && n.trim() !== sel.name) run(() => fb.rename(sel.path, n.trim()));
            }}><I n="pencil" /> Rename</button>
            {fb.chmod && (
              <button title="Change permissions (SITE CHMOD)" onClick={async () => {
                const m = await promptText(`Permissions of ${sel.name} (octal, e.g. 644)`, {
                  title: "Permissions", value: modeOctal(sel.mode), ok: "Apply",
                  validate: (v) => (/^[0-7]{3,4}$/.test(v.trim()) ? null : "Use octal digits like 644 or 0755"),
                });
                if (m?.trim()) run(() => fb.chmod!(sel.path, m.trim()));
              }}><I n="lock" /> Permissions</button>
            )}
            <button onClick={() => moveItems([sel])}><I n="folderOpen" /> Move to…</button>
            <button onClick={() => copyPaths([sel])}><I n="link" /> Copy path</button>
            <button className="danger" onClick={() => deleteItems([sel])}><I n="trash" /> Delete</button>
          </>
        ) : (
          <span className="sub">
            {note || <>{entries.length} item{entries.length === 1 ? "" : "s"}
              <InfoTip label="How to use the file list">
                {isTouch ? "Tap a folder to open it, long-press to select." : "Double-click to open, Ctrl/Shift+click to select several."}
              </InfoTip></>}
          </span>
        )}
      </div>

      {transfers.length > 0 && (
        <div className="transfers">
          {transfers.map((t) => (
            <div key={t.id} className="transfer">
              <span>{t.label}</span>
              <div className="bar"><div className={`fill ${t.error ? "crit" : "ok"}`} style={{ width: `${t.total ? (t.done / t.total) * 100 : t.finished ? 100 : 0}%` }} /></div>
              <span className="sub">
                {t.error ??
                  (t.finished
                    ? "done"
                    : t.unit === "busy"
                      ? "working…"
                      : t.unit === "entries"
                      ? t.total ? `${t.done} / ${t.total}` : "scanning…"
                      : `${fmtSize(t.done)} / ${fmtSize(t.total)}`)}
              </span>
            </div>
          ))}
          <button className="link" onClick={() => setTransfers((t) => t.filter((x) => !x.finished))}>Clear finished</button>
        </div>
      )}

      {editing && <Editor serverId={serverId} path={editing} onClose={() => (setEditing(null), load(cwd))} />}
    </div>
  );
}
