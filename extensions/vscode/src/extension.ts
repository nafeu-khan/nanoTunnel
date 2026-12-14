// Entry point: builds the Core (log, vault, connections) and registers every feature.
// Other modules add ONE import line and ONE entry in FEATURES below (small exact edits only).
import * as vscode from "vscode";
import type { Core, FeatureRegister } from "./core/types";
import { createLogger } from "./core/log";
import { VaultImpl, registerVaultCommands } from "./core/vault";
import { ConnectionManagerImpl } from "./core/connections";
import { vscodeHostKeyPrompt, registerHostKeyCommands } from "./core/hostkeys";
import { vscodeAuthPrompts } from "./core/prompts";
import { register as tree } from "./features/tree";
import { register as serverForm } from "./features/serverForm";
import { register as terminal } from "./features/terminal";
import { register as files } from "./features/files";
import { register as tunnels } from "./features/tunnels";
import { register as dashboard } from "./features/dashboard";
import { register as agent } from "./features/agent";
import { register as remoteSsh } from "./features/remoteSsh";
import { register as importExport } from "./features/importExport";
import { register as keySetup } from "./features/keySetup";
import { register as appSync } from "./features/appSync";
import { createE2e, isE2e, type E2eApi } from "./core/e2e";

// ---- FEATURES: each module adds its register function here -------------------------------
const FEATURES: FeatureRegister[] = [
  tree,
  serverForm,
  terminal,
  files,
  tunnels,
  dashboard,
  agent,
  remoteSsh,
  importExport,
  keySetup,
  appSync,
  /* features */
];
// --------------------------------------------------------------------------------------------

let core: Core | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<E2eApi | undefined> {
  // TEST-ONLY (NANOTUNNEL_E2E=1, see src/core/e2e.ts): prompts answered by the e2e suite.
  const e2e = isE2e(context.extensionMode, vscode.ExtensionMode.Test) ? createE2e() : undefined;
  const log = e2e ? e2e.tee(createLogger(context)) : createLogger(context);
  const vault = new VaultImpl(context, log, e2e ? { ui: e2e.vaultUi } : undefined);
  context.subscriptions.push(vault);
  const connections = new ConnectionManagerImpl({
    vault,
    log,
    hostKeyPrompt: e2e?.hostKeyPrompt ?? vscodeHostKeyPrompt,
    auth: e2e?.auth ?? vscodeAuthPrompts,
  });
  context.subscriptions.push(connections);
  core = { context, vault, connections, log };
  const e2eApi = e2e?.attach(core);
  registerVaultCommands(core, vault);
  registerHostKeyCommands(core);

  for (const register of FEATURES) {
    try {
      register(core);
    } catch (err) {
      log.error(`feature "${register.name || "anonymous"}" failed to register`, err);
    }
  }
  log.info(`nanoTunnel activated (${FEATURES.length} features)`);
  // First-run check of the keychain quality (non-blocking).
  void vault.firstRunCheck(context.globalState).catch((e) => log.error("vault first-run check failed", e));
  return e2eApi;
}

export async function deactivate(): Promise<void> {
  // Connections and the vault are disposed through context.subscriptions.
  core = undefined;
}
