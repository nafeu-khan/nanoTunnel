// Launches a real VS Code (downloaded by @vscode/test-electron into .vscode-test/) with this
// extension loaded from its dev path and runs the mocha suite in out-e2e/suite inside it.
// Run under a display, e.g. `xvfb-run -a node out-e2e/runTest.js` (see the "test:e2e" script).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as cp from "node:child_process";
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from "@vscode/test-electron";

async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, "..");
  const extensionTestsPath = path.resolve(__dirname, "suite", "index.js");
  // Fresh profile every run: globalStorage (vault.bin) starts empty. Short path for VS Code's IPC socket.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nt-e2e-"));
  const workspace = path.join(tmp, "ws");
  fs.mkdirSync(workspace);
  // NT_E2E_SUITE=remote-ssh: real hand-off to Microsoft's Remote-SSH (installed into the throwaway
  // extensions dir) against NT_E2E_RSSH_PORT. Needs network access to download Remote-SSH and the server.
  const suite = process.env.NT_E2E_SUITE ?? "main";
  const version = process.env.NT_E2E_VSCODE ?? "stable";
  const extDir = path.join(tmp, "ext");
  const userDir = path.join(tmp, "user");
  let vscodeExecutablePath: string | undefined;
  if (suite === "remote-ssh") {
    vscodeExecutablePath = await downloadAndUnzipVSCode(version);
    const [cli, ...args] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath);
    const base = args.filter((a) => !a.startsWith("--extensions-dir") && !a.startsWith("--user-data-dir"));
    const r = cp.spawnSync(cli, [...base, `--extensions-dir=${extDir}`, `--user-data-dir=${userDir}`, "--install-extension", "ms-vscode-remote.remote-ssh"], { stdio: "inherit", shell: process.platform === "win32" });
    if (r.status !== 0) throw new Error("could not install Remote-SSH");
    fs.mkdirSync(path.join(userDir, "User"), { recursive: true });
    fs.writeFileSync(
      path.join(userDir, "User", "settings.json"),
      JSON.stringify({
        "remote.SSH.remotePlatform": { [`nanotunnel-${(process.env.NT_E2E_RSSH_ID ?? "e2erssh0").slice(0, 8)}`]: "linux" },
        "remote.SSH.showLoginTerminal": true,
        "remote.SSH.useLocalServer": false,
        "security.workspace.trust.enabled": false,
        "extensions.autoCheckUpdates": false,
        "extensions.autoUpdate": false,
      }),
    );
  }
  try {
    await runTests({
      version,
      vscodeExecutablePath,
      extensionDevelopmentPath,
      extensionTestsPath,
      extensionTestsEnv: { NANOTUNNEL_E2E: "1", NT_E2E_TMP: tmp, NT_E2E_SUITE: suite, NT_E2E_RSSH_PORT: process.env.NT_E2E_RSSH_PORT ?? "2224" },
      launchArgs: [
        workspace,
        "--no-sandbox",
        "--disable-gpu",
        ...(suite === "remote-ssh" ? [] : ["--disable-extensions"]),
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        `--user-data-dir=${userDir}`,
        `--extensions-dir=${extDir}`,
      ],
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error("e2e failed:", e);
  process.exit(1);
});
