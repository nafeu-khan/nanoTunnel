// Sidebar "Import / Export" menu for the server list. Plain files (JSON, CSV,
// ~/.ssh/config snippet) go through src-tauri/src/serverio.rs; the encrypted
// .ntbackup flows are shared with Settings (BackupSection.tsx). No passwords are
// ever in the plain files: they stay in the OS keychain.
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, errorText, ServerProfile } from "../api";
import { ask } from "../ask";
import { I } from "../icons";
import { showMessage } from "../promptText";
import { useStore } from "../store";
import { backupServers, restoreBackup, runBackupFlow } from "./BackupSection";
import { Modal } from "./Dialogs";
import "./importExport.css";

interface FilePreview {
  /** Parsed servers, each with a new id. */
  servers: ServerProfile[];
  /** Per server: id of an existing server with the same host+port+user, or null. */
  duplicateOf: (string | null)[];
}

const ioApi = {
  preview: (path: string) => invoke<FilePreview>("servers_file_preview", { path }),
  /** Returns how many servers were written. */
  exportTo: (path: string, format: "json" | "sshconfig") => invoke<number>("servers_export_file", { path, format }),
};

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Icon button in the sidebar that opens the Import / Export menu. */
export function ImportExportMenu({ onSshConfig }: { onSshConfig: () => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  const item = (icon: Parameters<typeof I>[0]["n"], label: string, f: () => void | Promise<void>) => (
    <button role="menuitem" onClick={() => (setOpen(false), void f())}><I n={icon} /> {label}</button>
  );
  return (
    <div className="io-menu" ref={box}>
      <button className={open ? "active" : undefined} onClick={() => setOpen(!open)} title="Import or export servers"
        aria-haspopup="menu" aria-expanded={open}><I n="import" /></button>
      {open && (
        <div className="io-pop" role="menu">
          <div className="io-head">Import</div>
          {item("fileText", "Import from ~/.ssh/config…", onSshConfig)}
          {item("lock", "Restore from nanoTunnel backup (.ntbackup)…", () => runBackupFlow(restoreBackup))}
          {item("file", "Import from file (JSON or CSV)…", importFromFile)}
          <div className="io-head">Export</div>
          {item("save", "Back up servers (encrypted .ntbackup)…", backupFromMenu)}
          {item("fileCode", "Export as plain list (JSON, no passwords)…", () => exportPlain("json"))}
          {item("fileText", "Export as ~/.ssh/config snippet…", () => exportPlain("sshconfig"))}
        </div>
      )}
    </div>
  );
}

/** Settings has a checkbox for this; from the menu, ask. */
async function backupFromMenu() {
  if (!useStore.getState().servers.length) return void showMessage("There are no servers to back up yet.", "Back up servers");
  const withSecrets = await ask(
    "Include saved passwords in the backup?\n\nThey are encrypted with the backup's passphrase like the rest of the file. " +
      "Choose Cancel to back up only the server list.",
    { title: "Back up servers", ok: "Include passwords", danger: false },
  );
  await runBackupFlow(() => backupServers(withSecrets));
}

async function exportPlain(format: "json" | "sshconfig") {
  try {
    if (!useStore.getState().servers.length) return void (await showMessage("There are no servers to export yet.", "Export"));
    const date = new Date().toISOString().slice(0, 10);
    const path = await save(format === "json"
      ? { title: "Export server list", defaultPath: `nanotunnel-servers-${date}.json`, filters: [{ name: "JSON", extensions: ["json"] }] }
      : { title: "Export as ssh config", defaultPath: `nanotunnel-ssh-config-${date}.conf`, filters: [{ name: "ssh config", extensions: ["conf", "txt"] }] });
    if (!path) return;
    const n = await ioApi.exportTo(path, format);
    await showMessage(
      `Saved ${plural(n, "server")} to\n${path}\n\nNo passwords are in this file.` +
        (format === "sshconfig" ? " Copy the Host blocks you want into ~/.ssh/config." : ""),
      "Export",
    );
  } catch (e) {
    await showMessage(errorText(e), "Export");
  }
}

async function importFromFile() {
  try {
    const picked = await open({
      title: "Import servers from a file", multiple: false, directory: false,
      filters: [{ name: "Server list (JSON or CSV)", extensions: ["json", "csv"] }, { name: "All files", extensions: ["*"] }],
    });
    if (typeof picked !== "string") return;
    const p = await ioApi.preview(picked);
    const mode = await chooseFileImport(p);
    if (!mode) return;
    // Skipped duplicates: servers that jump through them use the existing copy instead.
    const replaced = new Map<string, string>();
    p.servers.forEach((s, i) => mode === "skip" && p.duplicateOf[i] && replaced.set(s.id, p.duplicateOf[i]!));
    const add = p.servers
      .filter((_, i) => mode === "all" || !p.duplicateOf[i])
      .map((s) => (s.jumpVia && replaced.has(s.jumpVia) ? { ...s, jumpVia: replaced.get(s.jumpVia)! } : s));
    if (!add.length) return;
    const st = useStore.getState();
    const servers = [...st.servers, ...add];
    await api.saveServers(servers);
    useStore.setState({ servers, selected: add[0].id });
    await showMessage(
      `Added ${plural(add.length, "server")}. The file holds no passwords: you are asked when you connect.`,
      "Import",
    );
  } catch (e) {
    await showMessage(errorText(e), "Import");
  }
}

type FileImportMode = "skip" | "all";

function chooseFileImport(p: FilePreview): Promise<FileImportMode | null> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const finish = (v: FileImportMode | null) => {
      resolve(v);
      setTimeout(() => { root.unmount(); host.remove(); });
    };
    root.render(<FileImportChoice p={p} onDone={finish} />);
  });
}

function FileImportChoice({ p, onDone }: { p: FilePreview; onDone: (v: FileImportMode | null) => void }) {
  const dup = p.duplicateOf.filter(Boolean).length;
  const fresh = p.servers.length - dup;
  const [mode, setMode] = useState<FileImportMode>("skip");
  const count = mode === "skip" ? fresh : p.servers.length;
  return (
    <Modal title="Import servers" className="io-choice" onClose={() => onDone(null)}>
      <p>{plural(p.servers.length, "server")}: {fresh} new, {dup} already exist (same host+port+user).</p>
      <ul className="import-list">
        {p.servers.map((s, i) => (
          <li key={s.id}>
            <b>{s.name}</b> <span className="sub">{s.user}@{s.host}:{s.port}{s.group ? ` · ${s.group}` : ""}{p.duplicateOf[i] && " · already exists"}</span>
          </li>
        ))}
      </ul>
      {dup > 0 && (
        <>
          <label className="check">
            <input type="radio" name="io-mode" checked={mode === "skip"} onChange={() => setMode("skip")} /> Skip the {dup} that already exist
          </label>
          <label className="check">
            <input type="radio" name="io-mode" checked={mode === "all"} onChange={() => setMode("all")} /> Import all (adds {dup} duplicate{dup === 1 ? "" : "s"})
          </label>
        </>
      )}
      <p className="sub">Each imported server gets a new id. Passwords are never in these files.</p>
      <div className="actions">
        <button onClick={() => onDone(null)}>Cancel</button>
        <button className="primary" disabled={!count} onClick={() => onDone(mode)}>Import {count || ""}</button>
      </div>
    </Modal>
  );
}
