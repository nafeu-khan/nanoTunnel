// Real Remote-SSH hand-off (NT_E2E_SUITE=remote-ssh, see runTest.ts). Needs a throwaway sshd on
// 127.0.0.1:$NT_E2E_RSSH_PORT (dev/dev, e.g. the dev/sshd image) and network access: Remote-SSH and
// its server are downloaded. Flow: pin the host key, put a vault-only ed25519 key on the server,
// switch the profile to that key, then run "Open Folder in Remote-SSH" and wait until the
// Remote-SSH window has started VS Code's server and its extension host on the server, signed in
// through the nanoTunnel agent.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { E2eApi } from "../../src/core/e2e";

const EXT_ID = "nanotunnel.nanotunnel-vscode";
const ID = "e2e-rssh-0003"; // alias nanotunnel-e2erssh0 (runTest.ts sets remotePlatform for it)
const PORT = Number(process.env.NT_E2E_RSSH_PORT ?? "2224");
const VAULT_PASS = "e2e correct horse battery";

let api: E2eApi;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function stubWindow(name: string, impl: (...args: unknown[]) => unknown): () => void {
  const w = vscode.window as unknown as Record<string, unknown>;
  const orig = w[name];
  w[name] = impl;
  return () => void (w[name] = orig);
}

async function run(cmd: string): Promise<string> {
  const conn = await api.core.connections.connect(ID);
  const r = await conn.exec(cmd, { timeoutMs: 20_000 });
  return r.stdout + r.stderr;
}

describe("Remote-SSH hand-off (real Remote-SSH)", function () {
  this.timeout(600_000);

  it("1. setup: vault, pinned host key, vault-only key authorized on the server", async () => {
    const ext = vscode.extensions.getExtension<E2eApi>(EXT_ID)!;
    api = (await ext.activate())!;
    assert.ok(vscode.extensions.getExtension("ms-vscode-remote.remote-ssh"), "Remote-SSH is not installed");
    api.answers.vaultPassphrase = VAULT_PASS;
    api.answers.hostKey = "always";
    await api.core.vault.update((d) => {
      d.servers.push({ id: ID, name: "e2e-rssh", host: "127.0.0.1", port: PORT, user: "dev", auth: "password" });
      d.secrets[ID] = { password: "dev" };
    });
    // The real "Set Up Key Login…" command (its confirmation is stubbed).
    const shown: string[] = [];
    const restores = [
      stubWindow("showWarningMessage", async (m: unknown) => (shown.push(`WARN ${String(m)}`), "Set up key login")),
      stubWindow("showInformationMessage", async (m: unknown) => (shown.push(String(m)), undefined)),
      stubWindow("showErrorMessage", async (m: unknown) => (shown.push(`ERROR ${String(m)}`), undefined)),
    ];
    try {
      await vscode.commands.executeCommand("nanotunnel.server.setupKeyLogin", ID);
    } finally {
      restores.forEach((r) => r());
    }
    console.log(`    shown: ${JSON.stringify(shown)}`);
    assert.ok(!shown.some((m) => m.startsWith("ERROR")), "key setup showed an error");
    const after = await api.core.vault.read();
    const s = after.servers.find((x) => x.id === ID)!;
    assert.equal(s.auth, "key");
    assert.ok(after.keys.some((k) => k.id === s.keyRef?.vaultKeyId), "profile does not point at a vault key");
    assert.match(await run("cat ~/.ssh/authorized_keys"), /^ssh-ed25519 \S+ nanotunnel-e2e-rssh$/m);
    // Without the password: the live connection is dropped and the next login must use the key.
    await api.core.connections.disconnect(ID);
    await api.core.vault.update((d) => void delete d.secrets[ID]);
    // Key login through nanoTunnel itself works (no password left in the vault).
    assert.match(await run("echo key-login-ok"), /key-login-ok/);
    const d = await api.core.vault.read();
    assert.ok(d.hostKeys[`127.0.0.1:${PORT}`]?.length, "host key not pinned");
  });

  it("2. hand-off: config written without secrets, Remote-SSH window opened", async () => {
    const shown: string[] = [];
    const restores = [
      stubWindow("showWarningMessage", async (m: unknown) => (shown.push(`WARN ${String(m)}`), "Use nanoTunnel config file")),
      stubWindow("showInformationMessage", async (m: unknown) => (shown.push(String(m)), undefined)),
      stubWindow("showErrorMessage", async (m: unknown) => (shown.push(`ERROR ${String(m)}`), undefined)),
    ];
    try {
      await vscode.commands.executeCommand("nanotunnel.remoteSsh.openFolder", ID, "/home/dev");
    } finally {
      restores.forEach((r) => r());
    }
    console.log(`    shown: ${JSON.stringify(shown)}`);
    assert.ok(!shown.some((s) => s.startsWith("ERROR")), "an error was shown");
    const cfgFile = vscode.workspace.getConfiguration("remote.SSH").get<string>("configFile");
    assert.ok(cfgFile && fs.existsSync(cfgFile), "remote.SSH.configFile not set");
    const dir = path.dirname(cfgFile);
    const all = fs.readdirSync(dir, { recursive: true }) as string[];
    let text = "";
    for (const f of all) {
      const p = path.join(dir, f);
      if (fs.statSync(p).isFile()) {
        const t = fs.readFileSync(p, "utf8");
        text += `\n# ${f}\n${t}`;
        assert.ok(!/PRIVATE KEY/.test(t), `${f} contains a private key`);
        if (process.platform !== "win32") assert.equal(fs.statSync(p).mode & 0o077, 0, `${f} is readable by others`);
      }
    }
    console.log(text.split("\n").map((l) => `    | ${l}`).join("\n"));
    assert.match(text, /Host nanotunnel-e2erssh0/);
    assert.match(text, /StrictHostKeyChecking yes/);
    assert.match(text, /IdentityAgent /);
  });

  it("3. Remote-SSH starts VS Code's server and the remote extension host on the server", async () => {
    const end = Date.now() + 480_000;
    let last = "";
    while (Date.now() < end) {
      await sleep(10_000);
      last = await run(
        "ls -d ~/.vscode-server/cli/servers/*/server 2>/dev/null; " +
          "ps -eo args | grep -o 'bootstrap-fork --type=extensionHost' | head -1; " +
          "grep -hs 'Extension host agent started\\|Launched Extension Host Process' ~/.vscode-server/data/logs/*/remoteagent.log | cut -c1-160",
      ).catch((e) => `exec failed: ${String(e)}`);
      if (/Launched Extension Host Process/.test(last) && /--type=extensionHost/.test(last)) break;
    }
    console.log(last.split("\n").map((l) => `    > ${l}`).join("\n"));
    assert.match(last, /Launched Extension Host Process/, "the server never launched an extension host");
    assert.match(last, /--type=extensionHost/, "no extension host process running on the server");
    const signed = api.logLines.filter((l) => /agent: signed with key "e2e-rssh \(key login\)"/.test(l));
    console.log(`    agent log: ${JSON.stringify(api.logLines.filter((l) => /agent|remote-ssh/.test(l)))}`);
    assert.ok(signed.length > 0, "Remote-SSH did not sign in through the nanoTunnel agent");
  });

  after(async () => {
    if (!api) return;
    for (const l of api.logLines.filter((x) => / \[(error|warn)\] /.test(x))) console.log(`  log: ${l}`);
    await api.core.connections.disconnect(ID).catch(() => undefined);
  });
});
