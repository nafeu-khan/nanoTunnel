// Mocha entry called by VS Code's extension test runner (extensionTestsPath).
import Mocha from "mocha";

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: "bdd", color: true, timeout: 60_000, bail: false });
  // The suite is bundled into this file; register it after mocha set up its globals.
  mocha.suite.emit("pre-require", globalThis, "nanotunnel-e2e", mocha);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("./extension.e2e");
  return new Promise((resolve, reject) =>
    mocha.run((failures) => (failures ? reject(new Error(`${failures} e2e test(s) failed`)) : resolve())),
  );
}
