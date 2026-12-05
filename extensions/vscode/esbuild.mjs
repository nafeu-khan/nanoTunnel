// Bundles the extension into one file (dist/extension.js). `vscode` stays external;
// ssh2's optional native addons (cpu-features, sshcrypto.node) are skipped: pure JS works everywhere.
import { build, context } from "esbuild";
const opts = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  platform: "node",
  target: "node20",
  format: "cjs",
  sourcemap: true,
  minify: process.env.NODE_ENV === "production",
  external: ["vscode", "cpu-features", "*.node"],
  logLevel: "info",
};
if (process.argv.includes("--watch")) await (await context(opts)).watch();
else await build(opts);
