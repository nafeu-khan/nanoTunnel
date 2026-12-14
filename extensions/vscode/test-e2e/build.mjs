// Bundles the e2e runner and suite into out-e2e/ (vscode, mocha and @vscode/test-electron stay external).
import { build } from "esbuild";
const common = { bundle: true, platform: "node", target: "node20", format: "cjs", sourcemap: true, logLevel: "warning", external: ["vscode", "mocha", "@vscode/test-electron", "cpu-features", "*.node"] };
await build({ ...common, entryPoints: ["test-e2e/runTest.ts"], outfile: "out-e2e/runTest.js" });
await build({ ...common, entryPoints: ["test-e2e/suite/index.ts"], outfile: "out-e2e/suite/index.js" });
