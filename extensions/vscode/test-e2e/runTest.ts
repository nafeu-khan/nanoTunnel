// Launches a real VS Code (downloaded by @vscode/test-electron into .vscode-test/) with this
// extension loaded from its dev path and runs the mocha suite in out-e2e/suite inside it.
// Run under a display, e.g. `xvfb-run -a node out-e2e/runTest.js` (see the "test:e2e" script).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTests } from "@vscode/test-electron";

async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, "..");
  const extensionTestsPath = path.resolve(__dirname, "suite", "index.js");
  // Fresh profile every run: globalStorage (vault.bin) starts empty. Short path for VS Code's IPC socket.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nt-e2e-"));
  const workspace = path.join(tmp, "ws");
  fs.mkdirSync(workspace);
  try {
    await runTests({
      version: process.env.NT_E2E_VSCODE ?? "stable",
      extensionDevelopmentPath,
      extensionTestsPath,
      extensionTestsEnv: { NANOTUNNEL_E2E: "1", NT_E2E_TMP: tmp },
      launchArgs: [
        workspace,
        "--no-sandbox",
        "--disable-gpu",
        "--disable-extensions",
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        `--user-data-dir=${path.join(tmp, "user")}`,
        `--extensions-dir=${path.join(tmp, "ext")}`,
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
