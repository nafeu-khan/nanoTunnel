// Mocha entry called by VS Code's extension test runner (extensionTestsPath).
import Mocha from "mocha";
import * as vscode from "vscode";

export function run(): Promise<void> {
  // The Remote-SSH suite opens a new window, and VS Code starts this runner there too. Only the
  // first (local) window runs the tests; the remote one waits until the app quits after them.
  if (vscode.env.remoteName) return new Promise<void>(() => undefined);
  const mocha = new Mocha({ ui: "bdd", color: true, timeout: 60_000, bail: false });
  // The suite is bundled into this file; register it after mocha set up its globals.
  mocha.suite.emit("pre-require", globalThis, "nanotunnel-e2e", mocha);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  if (process.env.NT_E2E_SUITE === "remote-ssh") require("./remoteSsh.e2e");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  else require("./extension.e2e");
  return new Promise((resolve, reject) =>
    mocha.run((failures) => (failures ? reject(new Error(`${failures} e2e test(s) failed`)) : resolve())),
  );
}
