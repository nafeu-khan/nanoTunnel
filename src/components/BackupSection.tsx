import { open, save } from "@tauri-apps/plugin-dialog";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { isAndroid } from "../androidFiles";
import { api, errorText } from "../api";
import { copyText } from "../clipboard";
import { ask } from "../ask";
import { I } from "../icons";
import { promptText, showMessage } from "../promptText";
import { useStore } from "../store";
import { Modal } from "./Dialogs";
import { InfoTip } from "./InfoTip";
import { openKeyManager } from "./KeyManager";
import { backupApi, BackupPreview, ImportMode } from "./keysBackupApi";
import "./keys.css";

const FILTERS = [{ name: "nanoTunnel backup", extensions: ["ntbackup"] }];
const MIN_PASS = 8;

/** Runs one of the backup flows below and shows its error, if any, in a message box. */
export async function runBackupFlow(f: () => Promise<void>): Promise<void> {
  try {
    await f();
  } catch (e) {
    await showMessage(errorText(e), "Backup");
  }
}

/**
 * "Back up servers…": pick a file, ask for the passphrase twice, write the encrypted
 * `.ntbackup`. Shared by Settings and the sidebar's Import / Export menu. Throws on error.
 */
export async function backupServers(withSecrets: boolean): Promise<void> {
    const path = await save({ title: "Save backup", defaultPath: `nanotunnel-servers-${new Date().toISOString().slice(0, 10)}.ntbackup`, filters: FILTERS });
    if (!path) return;
    const pass = await promptText(`Passphrase for the backup (at least ${MIN_PASS} characters). It can't be recovered: without it the file can't be opened.`, {
      title: "Encrypt backup", password: true, ok: "Next",
      validate: (v) => (v.length < MIN_PASS ? `Use at least ${MIN_PASS} characters.` : null),
    });
    if (pass === null) return;
    const again = await promptText("Type the passphrase again.", {
      title: "Encrypt backup", password: true, ok: "Save backup",
      validate: (v) => (v !== pass ? "The passphrases don't match." : null),
    });
    if (again === null) return;
    const r = await backupApi.exportTo(path, pass, withSecrets);
    await showMessage(
      `Saved ${r.servers} server${r.servers === 1 ? "" : "s"}` +
        (withSecrets ? ` and ${r.secrets} saved password${r.secrets === 1 ? "" : "s"}` : "") + ` to\n${path}`,
      "Backup saved",
    );
}

/**
 * "Restore backup…": pick a `.ntbackup`, preview it, choose merge or replace, import.
 * Shared by Settings and the sidebar's Import / Export menu. Throws on error.
 */
export async function restoreBackup(): Promise<void> {
    const picked = await open({ title: "Open backup", multiple: false, directory: false, filters: FILTERS });
    if (typeof picked !== "string") return;
    const pass = await promptText("Passphrase of the backup", { title: "Open backup", password: true, ok: "Open" });
    if (pass === null) return;
    const preview = await backupApi.preview(picked, pass);
    const choice = await chooseImport(preview);
    if (!choice) return;
    const st = useStore.getState();
    const backupHasPasswords = choice.secrets && preview.secrets > 0 ? " Saved passwords from the backup are written to the keychain." : "";
    const confirmText =
      choice.mode === "replace"
        ? `Replace all ${st.servers.length} servers with the ${preview.total} from the backup? Servers that are not in the backup are removed, with their saved passwords.${backupHasPasswords}`
        : choice.mode === "overwrite"
          ? `Add ${preview.new} new server${preview.new === 1 ? "" : "s"} and overwrite ${preview.existing} existing one${preview.existing === 1 ? "" : "s"} with the backup's copy?${backupHasPasswords}`
          : `Add ${preview.new} new server${preview.new === 1 ? "" : "s"}? Existing servers stay as they are.${backupHasPasswords}`;
    if (!(await ask(confirmText, { title: "Import backup", ok: "Import", danger: choice.mode !== "skip" }))) return;
    if (choice.mode === "replace") {
      // Servers that are going away: close their connections first.
      for (const s of st.servers)
        if (!preview.ids.includes(s.id) && st.live[s.id]?.state === "connected") await st.disconnect(s.id);
    }
    const r = await backupApi.importFrom(picked, pass, choice.mode, choice.secrets);
    const selected = useStore.getState().selected;
    useStore.setState({ servers: r.servers, selected: r.servers.some((s) => s.id === selected) ? selected : (r.servers[0]?.id ?? null) });
    await showMessage(
      `The list now has ${r.servers.length} server${r.servers.length === 1 ? "" : "s"}.` +
        (r.secretsSaved ? ` ${r.secretsSaved} saved password${r.secretsSaved === 1 ? "" : "s"} restored.` : "") +
        (r.secretsFailed ? ` ${r.secretsFailed} password${r.secretsFailed === 1 ? "" : "s"} could not be saved in the keychain.` : ""),
      "Backup imported",
    );
}

/** Settings section: SSH key manager, and the encrypted backup of the server list. */
export function KeysBackupSection({ onCloseSettings }: { onCloseSettings: () => void }) {
  const [withSecrets, setWithSecrets] = useState(false);
  const [busy, setBusy] = useState(false);

  const guard = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await runBackupFlow(f);
    } finally {
      setBusy(false);
    }
  };
  const doExport = () => guard(() => backupServers(withSecrets));
  const doImport = () => guard(restoreBackup);

  return (
    <>
    <section>
      <h3>
        SSH keys &amp; backup
        <InfoTip label="About backups">
          One <code>.ntbackup</code> file, encrypted with your passphrase (Argon2id + AES-256-GCM). Saved passwords are only included when the box is ticked.
        </InfoTip>
      </h3>
      <div className="backup-row">
        <button onClick={() => (onCloseSettings(), openKeyManager())}><I n="key" /> SSH keys…</button>
        <button disabled={busy} onClick={() => void doExport()}><I n="save" /> Back up servers…</button>
        <button disabled={busy} onClick={() => void doImport()}><I n="import" /> Restore backup…</button>
      </div>
      <label className="check">
        <input type="checkbox" checked={withSecrets} onChange={(e) => setWithSecrets(e.target.checked)} />
        Include saved passwords in the backup
      </label>
    </section>
    {!isAndroid && <VsCodeSyncSection />}
    </>
  );
}

/** Settings section: link the server list with the VS Code extension (docs/SYNC.md). */
function VsCodeSyncSection() {
  const [linked, setLinked] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  // The link code lives in the OS keychain: without one, Link can only fail.
  const [keychain, setKeychain] = useState(true);
  const refresh = () => api.syncStatus().then((s) => setLinked(s.linked), () => setLinked(false));
  useEffect(() => {
    void refresh();
    api.secretsAvailable().then(setKeychain, () => setKeychain(false));
  }, []);

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      await showMessage(errorText(e), "VS Code sync");
    } finally {
      setBusy(false);
      void refresh();
    }
  };
  const link = () => run(async () => {
    const st = await api.syncStatus();
    if (!st.fileExists) {
      const code = await api.syncLinkNew();
      await useStore.getState().sync();
      await showCode(code, "Enter this code in VS Code (nanoTunnel: Link with Desktop App…) to start syncing.");
      return;
    }
    const code = await promptText("Link code shown in VS Code", {
      title: "VS Code sync", ok: "Link", placeholder: "ABCD-EFGH-…",
      validate: (v) => (v.toUpperCase().replace(/[^A-Z2-7]/g, "").length === 32 ? null : "A link code has 32 letters and digits."),
    });
    if (code === null) return;
    await api.syncLinkExisting(code);
    await useStore.getState().sync();
  });
  const show = () => run(async () => showCode(await api.syncShowCode(), "Enter this code in VS Code to link it."));
  const unlink = () => run(async () => {
    if (!(await ask("Stop syncing the server list with VS Code on this computer? Servers already copied stay.", { title: "VS Code sync", ok: "Unlink" }))) return;
    await api.syncUnlink();
  });

  return (
    <section>
      <h3>
        VS Code sync
        <InfoTip label="About VS Code sync">
          Keeps SSH servers, saved passwords and tunnels the same in this app and the nanoTunnel VS Code extension on this
          computer, both ways. The shared file in <code>~/.nanotunnel/sync</code> is encrypted with the link code, which is kept
          only in each side's keychain. Unlink stops syncing here only; servers stay.
        </InfoTip>
      </h3>
      <div className="backup-row">
        <span className="sub">{!keychain ? "Needs the system keychain (none found)" : linked === null ? "…" : linked ? "Linked" : "Not linked"}</span>
        {keychain && linked === false && <button disabled={busy} onClick={() => void link()}><I n="link" /> Link…</button>}
        {linked && <button disabled={busy} onClick={() => void show()}>Show code</button>}
        {linked && <button disabled={busy} onClick={() => void unlink()}>Unlink</button>}
      </div>
    </section>
  );
}

/** The link code with a Copy button. */
function showCode(code: string, hint: string): Promise<void> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const finish = () => {
      resolve();
      setTimeout(() => { root.unmount(); host.remove(); });
    };
    root.render(<CodeDialog code={code} hint={hint} onDone={finish} />);
  });
}

function CodeDialog({ code, hint, onDone }: { code: string; hint: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal title="VS Code link code" onClose={onDone}>
      <p className="sub">{hint}</p>
      <p><code style={{ fontSize: "1.1em", userSelect: "all" }}>{code}</code></p>
      <div className="actions">
        <button onClick={() => void copyText(code).then(() => setCopied(true))}>{copied ? <><I n="check" /> Copied</> : "Copy"}</button>
        <button className="primary" onClick={onDone}>Done</button>
      </div>
    </Modal>
  );
}

/** Merge or replace, and whether to restore saved passwords. Null on Cancel. */
function chooseImport(p: BackupPreview): Promise<{ mode: ImportMode; secrets: boolean } | null> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const finish = (v: { mode: ImportMode; secrets: boolean } | null) => {
      resolve(v);
      setTimeout(() => { root.unmount(); host.remove(); });
    };
    root.render(<ImportChoice p={p} onDone={finish} />);
  });
}

function ImportChoice({ p, onDone }: { p: BackupPreview; onDone: (v: { mode: ImportMode; secrets: boolean } | null) => void }) {
  const [mode, setMode] = useState<ImportMode>("skip");
  const [secrets, setSecrets] = useState(p.secrets > 0);
  const when = p.created ? new Date(p.created * 1000).toLocaleString() : "unknown date";
  const opt = (m: ImportMode, label: string) => (
    <label className="check">
      <input type="radio" name="import-mode" checked={mode === m} onChange={() => setMode(m)} /> {label}
    </label>
  );
  return (
    <Modal title="Import backup" className="import-choice" onClose={() => onDone(null)}>
      <p>
        {p.total} server{p.total === 1 ? "" : "s"}: {p.new} new, {p.existing} existing
        {p.secrets > 0 && <>; {p.secrets} saved password{p.secrets === 1 ? "" : "s"}</>}.
      </p>
      <p className="sub">Backup from {when}.{p.newNames.length > 0 && <> New: {p.newNames.slice(0, 8).join(", ")}{p.newNames.length > 8 && ", …"}</>}</p>
      {opt("skip", "Add new servers, keep existing ones as they are")}
      {opt("overwrite", "Add new servers, overwrite existing ones (same id)")}
      {opt("replace", "Replace the whole list with the backup")}
      {p.secrets > 0 && (
        <label className="check" style={{ marginTop: 8 }}>
          <input type="checkbox" checked={secrets} onChange={(e) => setSecrets(e.target.checked)} /> Restore saved passwords into the keychain
        </label>
      )}
      <div className="actions">
        <button onClick={() => onDone(null)}>Cancel</button>
        <button className="primary" onClick={() => onDone({ mode, secrets })}>Next</button>
      </div>
    </Modal>
  );
}
