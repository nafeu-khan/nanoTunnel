// Server-list sync with the desktop app (docs/SYNC.md). Opt-in: "Link with Desktop App".
// Rounds run on activation, vault changes, changes in the sync folder and window focus;
// no timers or polling. The link code lives only in context.secrets and is never logged.
import * as fs from "node:fs";
import * as vscode from "vscode";
import { errMsg } from "../core/args";
import {
  codeOpensFile,
  createDocFile,
  defaultSyncDir,
  emptyState,
  ensureDir,
  formatCode,
  generateCode,
  normalizeCode,
  projectionHash,
  runRound,
  syncFile,
  type LocalData,
  type SyncState,
} from "../core/syncCore";
import type { Core } from "../core/types";

const CODE_KEY = "nanotunnel.syncCode";
const STATE_KEY = "nanotunnel.syncState";
const DEBOUNCE_MS = 500;

export function register(core: Core): void {
  const { context, vault, log } = core;
  const dir = defaultSyncDir();
  let watcher: fs.FSWatcher | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let again: "quick" | "force" | undefined;
  /** mtime+size of the sync file after our last round: unchanged file = nothing new from the app. */
  let lastStat = "";

  const getCode = async () => normalizeCode((await context.secrets.get(CODE_KEY)) ?? "");
  const getState = (): SyncState => context.globalState.get<SyncState>(STATE_KEY) ?? emptyState();
  const fileStat = () => {
    try {
      const st = fs.statSync(syncFile(dir));
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "";
    }
  };
  const snapshot = (d: LocalData): LocalData => JSON.parse(JSON.stringify({ servers: d.servers, secrets: d.secrets, keys: d.keys })) as LocalData;

  /** True when neither the vault nor the file changed since the last round (cheap: no KDF). */
  const nothingNew = async (code: string, state: SyncState): Promise<boolean> => {
    if (fileStat() !== lastStat) return false;
    const d = await vault.read();
    if (d.servers.length !== Object.keys(state.known).length) return false;
    return d.servers.every((s) => state.known[s.id] === projectionHash(code, s, d));
  };

  const round = async (force: boolean): Promise<void> => {
    const code = await getCode();
    if (!code || !vault.unlocked) return;
    const state = getState();
    if (!force && (await nothingNew(code, state))) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await runRound({
        dir,
        code,
        state,
        readLocal: async () => snapshot(await vault.read()),
        commitLocal: async (prev, next) => {
          let ok = false;
          await vault.update((d) => {
            if (JSON.stringify(snapshot(d)) !== JSON.stringify(prev)) return;
            d.servers = next.servers;
            d.secrets = next.secrets;
            d.keys = next.keys;
            ok = true;
          });
          return ok;
        },
      });
      if (r.status === "conflict") continue;
      if (r.status === "busy") return;
      if (r.status === "badCode") {
        await unlinkLocal();
        log.warn("sync: the shared file is sealed with another link code; this side was unlinked");
        void vscode.window.showWarningMessage("nanoTunnel: sync with the desktop app was unlinked (the sync file now uses another link code). Link again to resume.");
        return;
      }
      await context.globalState.update(STATE_KEY, r.state);
      lastStat = fileStat();
      if (r.docChanged || r.localChanged) log.info(`sync: pushed ${r.pushed}, applied ${r.applied}, removed ${r.removedLocal}`);
      return;
    }
  };

  const trigger = (force = false): void => {
    if (running) {
      again = force || again === "force" ? "force" : "quick";
      return;
    }
    running = (async () => {
      let f = force;
      for (;;) {
        try {
          await round(f);
        } catch (e) {
          log.error("sync round failed", e);
        }
        if (!again) break;
        f = again === "force";
        again = undefined;
      }
    })().finally(() => (running = undefined));
  };

  const startWatch = (): void => {
    if (watcher) return;
    try {
      ensureDir(dir);
      watcher = fs.watch(dir, (_ev, name) => {
        if (name && name !== "servers.ntsync") return;
        clearTimeout(debounce);
        debounce = setTimeout(() => trigger(), DEBOUNCE_MS);
      });
      watcher.on("error", () => stopWatch());
    } catch (e) {
      log.warn(`sync: cannot watch the sync folder (${errMsg(e)})`);
    }
  };
  const stopWatch = (): void => {
    clearTimeout(debounce);
    watcher?.close();
    watcher = undefined;
  };

  const unlinkLocal = async (): Promise<void> => {
    stopWatch();
    await context.secrets.delete(CODE_KEY);
    await context.globalState.update(STATE_KEY, undefined);
    lastStat = "";
  };

  const linkWith = async (code: string): Promise<void> => {
    await context.globalState.update(STATE_KEY, undefined);
    await context.secrets.store(CODE_KEY, code);
    lastStat = "";
    startWatch();
    log.info("sync: linked with the desktop app");
    if (!vault.unlocked) await vault.unlock();
    trigger(true);
  };

  const link = async (): Promise<void> => {
    const current = await getCode();
    if (current) {
      const pick = await vscode.window.showInformationMessage("nanoTunnel: this window is already linked with the desktop app.", "Copy Link Code", "Sync Now", "Unlink");
      if (pick === "Copy Link Code") await vscode.env.clipboard.writeText(formatCode(current));
      else if (pick === "Sync Now") trigger(true);
      else if (pick === "Unlink") await unlink();
      return;
    }
    if (!fs.existsSync(syncFile(dir))) {
      const code = generateCode();
      if (!(await createDocFile(dir, code))) return link(); // created meanwhile by the app
      await linkWith(code);
      const shown = formatCode(code);
      const pick = await vscode.window.showInformationMessage(
        `nanoTunnel: linked. In the desktop app, choose "Link with VS Code" and enter this code: ${shown}`,
        { modal: true, detail: "Keep the code private: it unlocks the shared server list (with saved passwords and keys)." },
        "Copy",
      );
      if (pick === "Copy") await vscode.env.clipboard.writeText(shown);
      return;
    }
    const input = await vscode.window.showInputBox({
      title: "Link with the nanoTunnel desktop app",
      prompt: "Enter the link code shown by the desktop app (XXXX-XXXX-…)",
      ignoreFocusOut: true,
      validateInput: (v) => (normalizeCode(v) ? undefined : "The code has 32 letters and digits (A–Z, 2–7)"),
    });
    const code = input && normalizeCode(input);
    if (!code) return;
    if (!(await codeOpensFile(dir, code))) {
      void vscode.window.showErrorMessage("nanoTunnel: this code does not open the sync file. Check the code shown by the desktop app.");
      return;
    }
    await linkWith(code);
    void vscode.window.showInformationMessage("nanoTunnel: linked with the desktop app. Servers will now sync both ways.");
  };

  const unlink = async (): Promise<void> => {
    if (!(await getCode())) {
      void vscode.window.showInformationMessage("nanoTunnel: not linked with the desktop app.");
      return;
    }
    await unlinkLocal();
    log.info("sync: unlinked");
    void vscode.window.showInformationMessage("nanoTunnel: unlinked. Servers already copied stay; the desktop app keeps its link.");
  };

  const syncNow = async (): Promise<void> => {
    if (!(await getCode())) return link();
    if (!vault.unlocked && !(await vault.unlock())) return;
    trigger(true);
    await running;
  };

  const cmd = (id: string, fn: () => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(id, async () => {
      try {
        await fn();
      } catch (e) {
        log.error(`${id} failed`, e);
        void vscode.window.showErrorMessage(`nanoTunnel: ${errMsg(e)}`);
      }
    });

  context.subscriptions.push(
    cmd("nanotunnel.sync.link", link),
    cmd("nanotunnel.sync.unlink", unlink),
    cmd("nanotunnel.sync.now", syncNow),
    vault.onDidChange(() => trigger()),
    vscode.window.onDidChangeWindowState((e) => {
      if (e.focused) trigger();
    }),
    { dispose: stopWatch },
  );

  void getCode().then((c) => {
    if (!c) return;
    startWatch();
    trigger(true);
  });
}
