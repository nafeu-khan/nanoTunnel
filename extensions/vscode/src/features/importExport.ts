// Import / Export menu (command nanotunnel.importExport.menu):
// - import ~/.ssh/config Host blocks, the desktop app's encrypted .ntbackup (NTBK1, see
//   ntbackup.ts) and its plain JSON/CSV lists;
// - export an encrypted .ntbackup the desktop app can open, or a plain list without secrets.
// Duplicates are host+port+user, as in the desktop app.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { describeServer, errMsg } from "../core/args";
import type { Core, ServerProfile } from "../core/types";
import { BackupError, MIN_PASSPHRASE, open as openBackup, readHeader, seal } from "./ntbackup";
import {
  MAX_FILE,
  buildBackupJson,
  exportCsv,
  exportJson,
  fromDesktop,
  mergeServers,
  newId,
  parseBackupJson,
  parseServers,
  sameEndpoint,
  type MergeMode,
} from "./serverIo";
import { expandPath, exportSshConfig, parseSshConfig } from "./sshConfig";

const MAX_BACKUP = 64 * 1024 * 1024;

function readTextFile(file: string): string {
  const st = fs.statSync(file);
  if (st.size > MAX_FILE) throw new Error("the file is too large for a server list");
  const buf = fs.readFileSync(file);
  const text = buf.toString("utf8");
  if (Buffer.from(text, "utf8").length !== buf.length) throw new Error("the file is not UTF-8 text");
  return text;
}

/** Temp file + rename; owner-only on Unix when `private`. */
function writeFileAtomic(file: string, data: Buffer | string, priv: boolean): void {
  const tmp = `${file}.part`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, data, { mode: priv ? 0o600 : 0o644, flag: "wx" });
  fs.renameSync(tmp, file);
}

// ------------------------------------------------------------------ import helpers

/**
 * Lets the user tick which parsed servers to add (duplicates of existing servers unticked),
 * then adds them. `candidates` have fresh ids; their jumpVia points at other candidates.
 */
async function pickAndAdd(core: Core, candidates: ServerProfile[], source: string): Promise<void> {
  const current = (await core.vault.read()).servers;
  const dupOf = new Map<string, ServerProfile>();
  for (const c of candidates) {
    const d = current.find((s) => sameEndpoint(s, c));
    if (d) dupOf.set(c.id, d);
  }
  const items = candidates.map((s) => {
    const dup = dupOf.get(s.id);
    return {
      label: s.name,
      description: describeServer(s),
      detail: dup ? `$(warning) Already saved as "${dup.name}" (same host, port and user)` : [s.group, s.auth === "key" ? `key ${s.keyRef?.path ?? ""}` : s.auth].filter(Boolean).join(" · "),
      picked: !dup,
      server: s,
    };
  });
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: `Import from ${source}`,
    placeHolder: `${candidates.length} server(s) found, ${dupOf.size} already saved. Tick the ones to import.`,
    matchOnDescription: true,
  });
  if (!picked?.length) return;
  const chosen = new Set(picked.map((p) => p.server.id));
  // jumpVia: a chosen candidate, else the existing duplicate of the candidate, else dropped.
  const resolveJump = (j: string | undefined) => (j === undefined ? undefined : chosen.has(j) ? j : dupOf.get(j)?.id);
  const add = picked.map(({ server: s }) => {
    const out: ServerProfile = { ...s };
    const j = resolveJump(s.jumpVia);
    if (j) out.jumpVia = j;
    else delete out.jumpVia;
    return out;
  });
  await core.vault.update((d) => {
    d.servers.push(...add);
  });
  core.log.info(`import: added ${add.length} server(s) from ${source}`);
  void vscode.window.showInformationMessage(`nanoTunnel: imported ${add.length} server(s).`);
}

function sshConfigCandidates(text: string, sshDir: string): { servers: ServerProfile[]; warnings: string[] } {
  const home = os.homedir();
  const localUser = os.userInfo().username;
  const readInclude = (pattern: string): string[] => {
    const p = expandPath(pattern, home, "", "", localUser);
    const abs = path.isAbsolute(p) ? p : path.join(sshDir, p);
    const dir = path.dirname(abs);
    const base = path.basename(abs);
    let files = [abs];
    if (/[*?]/.test(base)) {
      const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
      try {
        files = fs.readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => path.join(dir, f));
      } catch {
        files = [];
      }
    }
    const out: string[] = [];
    for (const f of files) {
      try {
        if (fs.statSync(f).isFile()) out.push(readTextFile(f));
      } catch {
        /* missing include: ssh ignores it too */
      }
    }
    return out;
  };
  const hosts = parseSshConfig(text, { readInclude });
  const warnings: string[] = [];
  const byAlias = new Map<string, ServerProfile>();
  const servers = hosts.map((h) => {
    const user = h.user ?? localUser;
    const s: ServerProfile = { id: newId(), name: h.alias, host: h.hostName, port: h.port, user, auth: "password" };
    if (h.identityFile) {
      s.auth = "key";
      s.keyRef = { path: expandPath(h.identityFile, home, h.hostName, user, localUser) };
    } else if (process.env.SSH_AUTH_SOCK) s.auth = "agent";
    byAlias.set(h.alias.toLowerCase(), s);
    return s;
  });
  hosts.forEach((h, i) => {
    if (!h.proxyJump) return;
    const j = byAlias.get(h.proxyJump.toLowerCase());
    if (j && j !== servers[i]) servers[i].jumpVia = j.id;
    else warnings.push(`${h.alias}: ProxyJump "${h.proxyJump}" is not a single imported host; set the jump host by hand`);
  });
  return { servers, warnings };
}

async function importSshConfig(core: Core): Promise<void> {
  let file = path.join(os.homedir(), ".ssh", "config");
  if (!fs.existsSync(file)) {
    const pick = await vscode.window.showOpenDialog({ title: "Pick an OpenSSH config file", canSelectMany: false });
    if (!pick?.[0]) return;
    file = pick[0].fsPath;
  }
  const { servers, warnings } = sshConfigCandidates(readTextFile(file), path.dirname(file));
  for (const w of warnings) core.log.warn(`import ssh config: ${w}`);
  if (!servers.length) {
    void vscode.window.showInformationMessage("nanoTunnel: no concrete Host entries found (wildcard patterns are skipped).");
    return;
  }
  await pickAndAdd(core, servers, path.basename(file));
  if (warnings.length) void vscode.window.showWarningMessage(`nanoTunnel: ${warnings.length} ProxyJump setting(s) could not be mapped; see the nanoTunnel output.`);
}

async function importPlain(core: Core): Promise<void> {
  const pick = await vscode.window.showOpenDialog({
    title: "Import servers (nanoTunnel JSON or CSV)",
    canSelectMany: false,
    filters: { "Server lists": ["json", "csv"], "All files": ["*"] },
  });
  if (!pick?.[0]) return;
  const parsed = parseServers(readTextFile(pick[0].fsPath));
  if (parsed.skipped) void vscode.window.showInformationMessage(`nanoTunnel: ${parsed.skipped} non-SSH server(s) (serial, telnet, FTP) are skipped.`);
  await pickAndAdd(core, parsed.servers, path.basename(pick[0].fsPath));
}

async function askPassphrase(title: string, prompt: string): Promise<string | undefined> {
  return vscode.window.showInputBox({ title, prompt, password: true, ignoreFocusOut: true });
}

async function importBackup(core: Core): Promise<void> {
  const pick = await vscode.window.showOpenDialog({
    title: "Import a nanoTunnel backup",
    canSelectMany: false,
    filters: { "nanoTunnel backup": ["ntbackup"], "All files": ["*"] },
  });
  if (!pick?.[0]) return;
  const file = pick[0].fsPath;
  if (fs.statSync(file).size > MAX_BACKUP) throw new Error("the file is too large for a nanoTunnel backup");
  const data = fs.readFileSync(file);
  readHeader(data); // "not a backup" / "newer format" before asking for the passphrase
  let plain: Buffer | undefined;
  for (let attempt = 0; !plain; attempt++) {
    const pass = await askPassphrase("nanoTunnel backup passphrase", attempt ? "Wrong passphrase (or a damaged file). Try again." : `Passphrase of ${path.basename(file)}`);
    if (pass === undefined) return;
    try {
      plain = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "nanoTunnel: decrypting the backup…" }, () => openBackup(data, pass));
    } catch (e) {
      if (!(e instanceof BackupError && e.kind === "decrypt") || attempt >= 4) throw e;
    }
  }
  const contents = parseBackupJson(plain);
  plain.fill(0);
  const incoming = contents.servers.map(fromDesktop).filter((s): s is ServerProfile => !!s);
  const skipped = contents.servers.length - incoming.length;
  const current = (await core.vault.read()).servers;
  const existing = incoming.filter((s) => current.some((c) => c.id === s.id || sameEndpoint(c, s))).length;
  const nSecrets = Object.keys(contents.secrets).filter((id) => incoming.some((s) => s.id === id)).length;
  const created = contents.created ? new Date(contents.created * 1000).toLocaleString() : "unknown date";
  const merge = "Merge (keep existing)";
  const update = "Merge, update existing";
  const replace = "Replace all servers";
  const choice = await vscode.window.showInformationMessage(
    `Backup of ${created}: ${incoming.length} server(s), ${incoming.length - existing} new, ${existing} already saved.`,
    {
      modal: true,
      detail:
        `${nSecrets} saved password(s)/passphrase(s) are included and go into the encrypted vault for the servers taken from the backup.` +
        (skipped ? `\n${skipped} non-SSH server(s) (serial, telnet, FTP) are skipped.` : "") +
        `\n\nNew: ${incoming.filter((s) => !current.some((c) => c.id === s.id || sameEndpoint(c, s))).map((s) => s.name).slice(0, 20).join(", ") || "none"}`,
    },
    merge,
    update,
    replace,
  );
  if (!choice) return;
  const mode: MergeMode = choice === merge ? "skip" : choice === update ? "overwrite" : "replace";
  if (mode === "replace") {
    const ok = await vscode.window.showWarningMessage(
      `Replace all ${current.length} saved server(s) with the ${incoming.length} in the backup?`,
      { modal: true, detail: "Servers not in the backup are removed, with their saved passwords. Host key pins and vault keys are kept." },
      "Replace",
    );
    if (ok !== "Replace") return;
  }
  let added = 0;
  let secrets = 0;
  await core.vault.update((d) => {
    const r = mergeServers(d.servers, incoming, mode);
    d.servers = r.servers;
    for (const id of r.removed) delete d.secrets[id];
    for (const [from, to] of r.taken) {
      const v = contents.secrets[from];
      const s = d.servers.find((x) => x.id === to);
      if (v === undefined || !s) continue;
      d.secrets[to] = s.auth === "password" ? { password: v } : { passphrase: v };
      secrets++;
    }
    added = r.taken.size;
  });
  core.log.info(`import: backup ${mode}: ${added} server(s) taken, ${secrets} secret(s) stored in the vault`);
  void vscode.window.showInformationMessage(`nanoTunnel: imported ${added} server(s) and ${secrets} saved password(s) from the backup.`);
}

// ------------------------------------------------------------------ export

function stamp(): string {
  return new Date().toISOString().slice(0, 10);
}

async function exportBackup(core: Core): Promise<void> {
  const d0 = await core.vault.read();
  if (!d0.servers.length) {
    void vscode.window.showInformationMessage("nanoTunnel: no servers to export.");
    return;
  }
  const withSecrets = "Include saved passwords";
  const without = "Servers only";
  const inc = await vscode.window.showWarningMessage(
    `Export ${d0.servers.length} server(s) to an encrypted nanoTunnel backup?`,
    {
      modal: true,
      detail:
        "The file is encrypted with a passphrase (Argon2id + AES-256-GCM) and can be opened by the nanoTunnel desktop app and this extension. " +
        "You can include the saved passwords and key passphrases. Private keys stored in the vault are not part of the backup format.",
    },
    withSecrets,
    without,
  );
  if (!inc) return;
  const pass = await askPassphrase("Backup passphrase", `At least ${MIN_PASSPHRASE} characters. Without it the backup cannot be opened.`);
  if (pass === undefined) return;
  if ([...pass].length < MIN_PASSPHRASE) throw new Error(`the passphrase must be at least ${MIN_PASSPHRASE} characters`);
  const again = await askPassphrase("Backup passphrase", "Type the passphrase again");
  if (again === undefined) return;
  if (again !== pass) throw new Error("the passphrases do not match");
  const target = await vscode.window.showSaveDialog({
    title: "Save nanoTunnel backup",
    defaultUri: vscode.Uri.file(path.join(os.homedir(), `nanotunnel-${stamp()}.ntbackup`)),
    filters: { "nanoTunnel backup": ["ntbackup"] },
  });
  if (!target) return;
  // Read again: secrets are not kept across prompts.
  const d = await core.vault.read();
  const secrets: Record<string, string> = {};
  if (inc === withSecrets) {
    for (const s of d.servers) {
      const v = s.auth === "password" ? d.secrets[s.id]?.password : d.secrets[s.id]?.passphrase;
      if (v) secrets[s.id] = v;
    }
  }
  const plain = buildBackupJson(d.servers, secrets);
  const file = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "nanoTunnel: encrypting the backup…" }, () => seal(plain, pass));
  plain.fill(0);
  writeFileAtomic(target.fsPath, file, true);
  const vaultKeyed = d.servers.filter((s) => s.auth === "key" && s.keyRef?.vaultKeyId).length;
  core.log.info(`export: backup with ${d.servers.length} server(s), ${Object.keys(secrets).length} secret(s)`);
  void vscode.window.showInformationMessage(
    `nanoTunnel: exported ${d.servers.length} server(s)${inc === withSecrets ? ` and ${Object.keys(secrets).length} saved password(s)` : ""}.` +
      (vaultKeyed ? ` ${vaultKeyed} server(s) use a key stored in the vault; the backup records them without a key, so re-attach it after restoring.` : ""),
  );
}

async function exportPlain(core: Core): Promise<void> {
  const d = await core.vault.read();
  if (!d.servers.length) {
    void vscode.window.showInformationMessage("nanoTunnel: no servers to export.");
    return;
  }
  const fmt = await vscode.window.showQuickPick(
    [
      { label: "JSON", description: "nanoTunnel plain list (desktop app compatible)", ext: "json" },
      { label: "CSV", description: "name,host,port,user,keyPath,group", ext: "csv" },
      { label: "OpenSSH config", description: "Host blocks for ~/.ssh/config", ext: "conf" },
    ],
    { title: "Export server list (no passwords or keys)" },
  );
  if (!fmt) return;
  const target = await vscode.window.showSaveDialog({
    title: "Export server list",
    defaultUri: vscode.Uri.file(path.join(os.homedir(), fmt.ext === "conf" ? "nanotunnel-ssh-config" : `nanotunnel-servers.${fmt.ext}`)),
  });
  if (!target) return;
  const text = fmt.ext === "json" ? exportJson(d.servers) : fmt.ext === "csv" ? exportCsv(d.servers) : exportSshConfig(d.servers);
  writeFileAtomic(target.fsPath, text, false);
  void vscode.window.showInformationMessage(`nanoTunnel: exported ${d.servers.length} server(s) (no secrets).`);
}

export function register(core: Core): void {
  const actions: { label: string; description: string; run: () => Promise<void> }[] = [
    { label: "$(file-symlink-file) Import from ~/.ssh/config", description: "Host blocks; wildcards skipped", run: () => importSshConfig(core) },
    { label: "$(lock) Import nanoTunnel backup (.ntbackup)", description: "Encrypted backup from the desktop app or this extension", run: () => importBackup(core) },
    { label: "$(json) Import JSON / CSV", description: "nanoTunnel plain list, or name,host,port,user", run: () => importPlain(core) },
    { label: "$(shield) Export encrypted backup (.ntbackup)", description: "Opens in the nanoTunnel desktop app", run: () => exportBackup(core) },
    { label: "$(export) Export server list", description: "JSON, CSV or ssh config; no secrets", run: () => exportPlain(core) },
  ];
  core.context.subscriptions.push(
    vscode.commands.registerCommand("nanotunnel.importExport.menu", async () => {
      const pick = await vscode.window.showQuickPick(actions, { title: "nanoTunnel: Import / Export" });
      if (!pick) return;
      try {
        await pick.run();
      } catch (e) {
        core.log.error("import/export", e);
        void vscode.window.showErrorMessage(`nanoTunnel: ${errMsg(e)}`);
      }
    }),
  );
}

export const _test = { sshConfigCandidates };
