// End-to-end checks inside a real VS Code, against the dev sshd containers
// (127.0.0.1:2222 dev/dev with SFTP, :2223 without SFTP; start them with dev/sshd/run.sh).
// The extension runs with NANOTUNNEL_E2E=1, so activate() returns the E2eApi (src/core/e2e.ts)
// and the host-key / password / vault-passphrase prompts read their answers from it.
// Other modal UI (Remote-SSH, import/export) is answered by temporarily stubbing vscode.window:
// this file lives inside the extension folder, so VS Code hands it the extension's own API object.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as vscode from "vscode";
import type { E2eApi } from "../../src/core/e2e";
import type { ServerProfile } from "../../src/core/types";

const EXT_ID = "nanotunnel.nanotunnel-vscode";
const SFTP_ID = "e2e-sftp-0001";
const NOSFTP_ID = "e2e-nosftp-0002";
const SFTP_NAME = "e2e-sftp-server";
const NOSFTP_NAME = "e2e-nosftp-server";
const VAULT_PASS = "e2e correct horse battery";

let api: E2eApi;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 20_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      last = e;
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (last error: ${String(last)})` : ""}`);
}

/** Replaces vscode.window[name] until the returned restore() is called. */
function stubWindow(name: string, impl: (...args: unknown[]) => unknown): () => void {
  const w = vscode.window as unknown as Record<string, unknown>;
  const orig = w[name];
  w[name] = impl;
  assert.equal(w[name], impl, `vscode.window.${name} cannot be stubbed`);
  return () => void (w[name] = orig);
}

const uri = (serverId: string, p: string) => vscode.Uri.from({ scheme: "nanotunnel", authority: serverId, path: p });
const errorsInLog = (re: RegExp) => api.logLines.filter((l) => / \[error\] /.test(l) && re.test(l));
async function exec(cmd: string): Promise<string> {
  const conn = await api.core.connections.connect(SFTP_ID);
  const r = await conn.exec(cmd);
  return r.stdout;
}

function server(id: string, name: string, port: number): ServerProfile {
  return { id, name, host: "127.0.0.1", port, user: "dev", auth: "password" };
}

describe("nanoTunnel in a real VS Code", function () {
  this.timeout(60_000);

  it("1. activates in E2E mode and every contributed command has a handler", async () => {
    const ext = vscode.extensions.getExtension<E2eApi>(EXT_ID);
    assert.ok(ext, "extension not found");
    const exp = await ext.activate();
    assert.ok(exp && exp.core, "activate() did not return the E2E API (NANOTUNNEL_E2E=1 missing?)");
    api = exp;
    const declared = (ext.packageJSON.contributes.commands as { command: string }[]).map((c) => c.command);
    const all = new Set(await vscode.commands.getCommands(true));
    const missing = declared.filter((c) => !all.has(c));
    assert.deepEqual(missing, [], `declared commands without a handler: ${missing.join(", ")}`);
    assert.ok(api.logLines.some((l) => /nanoTunnel activated/.test(l)), "activation log line missing");
  });

  it("2. vault: weak keychain under xvfb -> passphrase mode; vault.bin holds no plaintext", async () => {
    api.answers.vaultPassphrase = VAULT_PASS;
    await api.core.vault.update((d) => {
      d.servers.push(server(SFTP_ID, SFTP_NAME, 2222), server(NOSFTP_ID, NOSFTP_NAME, 2223));
      d.secrets[SFTP_ID] = { password: "dev" };
      d.secrets[NOSFTP_ID] = { password: "dev" };
    });
    assert.equal(
      api.core.vault.mode,
      "passphrase",
      `no keyring under xvfb: the vault must force master-passphrase mode (DBUS_SESSION_BUS_ADDRESS=${JSON.stringify(process.env.DBUS_SESSION_BUS_ADDRESS)}, asked=${JSON.stringify(api.asked.vault)})`,
    );
    assert.ok(api.asked.vault.some((q) => q.startsWith("new:") && /D-Bus|basic/.test(q)), `passphrase not asked with a reason: ${api.asked.vault}`);
    const dir = api.core.context.globalStorageUri.fsPath;
    const bin = fs.readFileSync(path.join(dir, "vault.bin"));
    assert.equal(bin.subarray(0, 5).toString(), "NTVX1");
    assert.ok(fs.existsSync(path.join(dir, "vault.key")), "vault.key (wrapped data key) missing");
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "vault.bin")).mode & 0o777, 0o600);
    for (const needle of ["127.0.0.1", SFTP_NAME, NOSFTP_NAME, '"password"', '"dev"', "dev"]) {
      assert.equal(bin.indexOf(Buffer.from(needle)), -1, `vault.bin contains plaintext ${JSON.stringify(needle)}`);
    }
    const keyFile = fs.readFileSync(path.join(dir, "vault.key"), "utf8");
    assert.ok(!keyFile.includes(VAULT_PASS), "vault.key contains the passphrase");
    // Lock and unlock again with the passphrase.
    api.core.vault.lock();
    assert.equal(api.core.vault.unlocked, false);
    const d = await api.core.vault.read();
    assert.equal(d.servers.length, 2);
    assert.equal(d.secrets[SFTP_ID]?.password, "dev");
    assert.ok(api.asked.vault.includes("ask#1"), "unlock did not ask for the passphrase");
  });

  it("3. connect (host key via hook, password from vault) and the tree shows it connected", async () => {
    api.answers.hostKey = "always";
    const conn = await api.core.connections.connect(SFTP_ID);
    assert.equal(api.core.connections.state(SFTP_ID), "connected");
    assert.equal(api.asked.hostKey.length, 1, "host key prompt not asked exactly once");
    assert.equal(api.asked.password.length, 0, "password prompt was asked although it is in the vault");
    const pinned = (await api.core.vault.read()).hostKeys["127.0.0.1:2222"];
    assert.ok(pinned?.length, "host key was not pinned with 'always'");
    assert.match((await conn.exec("whoami")).stdout.trim(), /^dev$/);
    await vscode.commands.executeCommand("nanotunnel.refresh");
    const tree = api.hooks.serversTree;
    assert.ok(tree, "servers tree provider not exposed");
    const roots = (await tree.getChildren()) as { kind: string; serverId?: string }[];
    const node = roots.find((n) => n.kind === "server" && n.serverId === SFTP_ID);
    assert.ok(node, `server missing from tree: ${JSON.stringify(roots.map((r) => r.kind))}`);
    const item = await tree.getTreeItem(node);
    assert.equal(item.contextValue, "server.connected");
    const kids = (await tree.getChildren(node)) as { kind: string }[];
    assert.deepEqual(kids.map((k) => k.kind), ["terminals", "files", "tunnels", "dashboard"]);
  });

  it("4. files: readDirectory, write/read, rename, text document edit+save, recursive delete", async () => {
    const home = uri(SFTP_ID, "/home/dev");
    const entries = await vscode.workspace.fs.readDirectory(home);
    assert.ok(Array.isArray(entries), "readDirectory did not return a list");
    const dir = uri(SFTP_ID, "/home/dev/e2e-dir");
    await vscode.workspace.fs.createDirectory(dir);
    const a = uri(SFTP_ID, "/home/dev/e2e-dir/a.txt");
    await vscode.workspace.fs.writeFile(a, Buffer.from("hello e2e\n"));
    assert.equal(Buffer.from(await vscode.workspace.fs.readFile(a)).toString(), "hello e2e\n");
    const b = uri(SFTP_ID, "/home/dev/e2e-dir/b.txt");
    await vscode.workspace.fs.rename(a, b, { overwrite: false });
    await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(a)), (e: unknown) => e instanceof vscode.FileSystemError);
    assert.equal((await exec("cat /home/dev/e2e-dir/b.txt")).trim(), "hello e2e");

    const doc = await vscode.workspace.openTextDocument(b);
    await vscode.window.showTextDocument(doc);
    assert.equal(doc.getText(), "hello e2e\n");
    const edit = new vscode.WorkspaceEdit();
    edit.insert(b, new vscode.Position(1, 0), "edited in vscode\n");
    assert.ok(await vscode.workspace.applyEdit(edit), "applyEdit failed");
    assert.ok(await doc.save(), "save failed");
    assert.equal(await exec("cat /home/dev/e2e-dir/b.txt"), "hello e2e\nedited in vscode\n");
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");

    await vscode.workspace.fs.createDirectory(uri(SFTP_ID, "/home/dev/e2e-dir/sub"));
    await vscode.workspace.fs.writeFile(uri(SFTP_ID, "/home/dev/e2e-dir/sub/c.txt"), Buffer.from("c"));
    await vscode.workspace.fs.delete(dir, { recursive: true, useTrash: false });
    assert.equal((await exec("test -e /home/dev/e2e-dir && echo yes || echo no")).trim(), "no");
  });

  it("5. terminal: new terminal command runs a shell on the server", async () => {
    await exec("rm -f /tmp/e2e-term");
    const before = new Set(vscode.window.terminals);
    await vscode.commands.executeCommand("nanotunnel.terminal.new", SFTP_ID);
    const term = await waitFor(() => vscode.window.terminals.find((t) => !before.has(t)), "a new terminal");
    let out = "";
    // The pty connects asynchronously; resend until the shell has run it.
    for (let i = 0; i < 6 && out !== "42"; i++) {
      await sleep(i === 0 ? 1500 : 2500);
      term.sendText("echo e2e-$((40+2)) > /tmp/e2e-term");
      await sleep(1000);
      out = (await exec("cat /tmp/e2e-term 2>/dev/null | sed 's/^e2e-//'")).trim();
    }
    assert.equal(out, "42");
    term.dispose();
  });

  it("6. tunnels: -L to the container's sshd answers with an SSH banner", async () => {
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const tunnelId = "e2e-tunnel-1";
    await api.core.vault.update((d) => {
      const s = d.servers.find((x) => x.id === SFTP_ID)!;
      s.tunnels = [{ id: tunnelId, kind: "local", bindHost: "127.0.0.1", bindPort: port, targetHost: "127.0.0.1", targetPort: 22 }];
    });
    await vscode.commands.executeCommand("nanotunnel.tunnels.refresh");
    await vscode.commands.executeCommand("nanotunnel.tunnels.start", { type: "tunnel", serverId: SFTP_ID, tunnelId });
    const banner = await waitFor(
      () =>
        new Promise<string>((resolve, reject) => {
          const sock = net.connect(port, "127.0.0.1");
          sock.setTimeout(5000, () => (sock.destroy(), reject(new Error("timeout"))));
          sock.once("data", (b) => (sock.destroy(), resolve(b.toString())));
          sock.once("error", reject);
        }),
      "the tunnel banner",
      15_000,
    );
    assert.match(banner, /^SSH-2\.0-/);
    await vscode.commands.executeCommand("nanotunnel.tunnels.stop", { type: "tunnel", serverId: SFTP_ID, tunnelId });
    await assert.rejects(
      new Promise((resolve, reject) => {
        const sock = net.connect(port, "127.0.0.1");
        sock.once("connect", () => (sock.destroy(), resolve(undefined)));
        sock.once("error", reject);
      }),
      "tunnel still listening after stop",
    );
  });

  it("7. dashboard opens a webview panel without errors", async () => {
    const errsBefore = errorsInLog(/dashboard/i).length;
    await vscode.commands.executeCommand("nanotunnel.dashboard.open", SFTP_ID);
    const tab = await waitFor(
      () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.input instanceof vscode.TabInputWebview && t.label === `Dashboard: ${SFTP_NAME}`),
      "the dashboard tab",
    );
    assert.ok(tab);
    await sleep(5000); // a few 2 s polls while visible
    assert.deepEqual(errorsInLog(/dashboard/i).slice(errsBefore), [], "dashboard logged errors");
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  it("8. server without SFTP: readDirectory fails with FileSystemError Unavailable", async () => {
    const restore = stubWindow("showErrorMessage", async () => undefined);
    try {
      await assert.rejects(Promise.resolve(vscode.workspace.fs.readDirectory(uri(NOSFTP_ID, "/home/dev"))), (e: unknown) => {
        assert.ok(e instanceof vscode.FileSystemError, `not a FileSystemError: ${String(e)}`);
        assert.equal(e.code, "Unavailable");
        return true;
      });
    } finally {
      restore();
    }
    assert.equal(api.core.connections.state(NOSFTP_ID), "connected", "SSH itself should still be connected");
  });

  it("9. import/export: encrypted .ntbackup export, then re-import restores a deleted server", async () => {
    const file = path.join(process.env.NT_E2E_TMP ?? api.core.context.globalStorageUri.fsPath, "e2e.ntbackup");
    const pass = "backup passphrase 123";
    const restores = [
      stubWindow("showQuickPick", async (items: unknown) => (await (items as Promise<{ label: string }[]>)).find((i) => /Export encrypted backup/.test(i.label))),
      stubWindow("showWarningMessage", async () => "Include saved passwords"),
      stubWindow("showInputBox", async () => pass),
      stubWindow("showSaveDialog", async () => vscode.Uri.file(file)),
      stubWindow("showInformationMessage", async () => undefined),
      stubWindow("showErrorMessage", async (m: unknown) => assert.fail(`error shown: ${String(m)}`)),
    ];
    try {
      await vscode.commands.executeCommand("nanotunnel.importExport.menu");
    } finally {
      restores.forEach((r) => r());
    }
    const blob = fs.readFileSync(file);
    for (const needle of ["127.0.0.1", SFTP_NAME, '"dev"']) assert.equal(blob.indexOf(Buffer.from(needle)), -1, `backup contains ${needle}`);

    await api.core.connections.disconnect(NOSFTP_ID);
    await api.core.vault.update((d) => {
      d.servers = d.servers.filter((s) => s.id !== NOSFTP_ID);
      delete d.secrets[NOSFTP_ID];
    });
    const restores2 = [
      stubWindow("showQuickPick", async (items: unknown) => (await (items as Promise<{ label: string }[]>)).find((i) => /Import nanoTunnel backup/.test(i.label))),
      stubWindow("showOpenDialog", async () => [vscode.Uri.file(file)]),
      stubWindow("showInputBox", async () => pass),
      stubWindow("showInformationMessage", async (_m: unknown, ...rest: unknown[]) => (typeof rest[0] === "object" ? "Merge (keep existing)" : undefined)),
      stubWindow("showErrorMessage", async (m: unknown) => assert.fail(`error shown: ${String(m)}`)),
    ];
    try {
      await vscode.commands.executeCommand("nanotunnel.importExport.menu");
    } finally {
      restores2.forEach((r) => r());
    }
    const d = await api.core.vault.read();
    const back = d.servers.find((s) => s.name === NOSFTP_NAME);
    assert.ok(back, `server not re-imported: ${d.servers.map((s) => s.name).join(", ")}`);
    assert.equal(back.port, 2223);
    assert.equal(d.secrets[back.id]?.password, "dev", "saved password not restored");
    assert.equal(d.servers.filter((s) => s.name === SFTP_NAME).length, 1, "existing server duplicated by merge");
    assert.deepEqual(errorsInLog(/import|export/i), []);
  });

  it("10. Remote-SSH not installed: openFolder takes the 'not installed' branch without throwing", async () => {
    assert.equal(vscode.extensions.getExtension("ms-vscode-remote.remote-ssh"), undefined);
    const shown: string[] = [];
    const restores = [
      stubWindow("showInformationMessage", async (m: unknown) => (shown.push(String(m)), undefined)),
      stubWindow("showErrorMessage", async (m: unknown) => (shown.push(`ERROR ${String(m)}`), undefined)),
    ];
    try {
      await vscode.commands.executeCommand("nanotunnel.remoteSsh.openFolder", SFTP_ID, "/home/dev");
    } finally {
      restores.forEach((r) => r());
    }
    assert.equal(shown.length, 1, `messages: ${JSON.stringify(shown)}`);
    assert.match(shown[0], /needs Microsoft's Remote-SSH extension/);
    assert.deepEqual(errorsInLog(/remote/i), []);
  });

  after(async () => {
    if (!api) return;
    await api.core.connections.disconnect(SFTP_ID).catch(() => undefined);
    await api.core.connections.disconnect(NOSFTP_ID).catch(() => undefined);
    // Error lines in the log, for the record (tests above assert on the relevant ones).
    for (const l of api.logLines.filter((x) => / \[(error|warn)\] /.test(x))) console.log(`  log: ${l}`);
  });
});
