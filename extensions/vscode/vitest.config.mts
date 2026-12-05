import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    // Core modules import `vscode`; tests get a small mock instead.
    alias: { vscode: fileURLToPath(new URL("./test/vscode-mock.ts", import.meta.url)) },
  },
  test: {
    testTimeout: 30_000,
    // Integration files all log in to the same dev sshd; running them at once can hit
    // sshd's MaxStartups (unauthenticated connection limit) and flake. One file at a time.
    fileParallelism: false,
  },
});
