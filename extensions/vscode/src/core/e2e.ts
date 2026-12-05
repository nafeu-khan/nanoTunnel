// TEST-ONLY hook for the e2e suite (test-e2e/, run inside a real VS Code). Active only when
// process.env.NANOTUNNEL_E2E === "1": activate() then returns an E2eApi, and the host-key,
// password and vault-passphrase prompts read their answers from `answers` instead of showing UI.
// Normal runs never construct any of this (see DESIGN.md, "E2E test hook").
import type * as vscode from "vscode";
import type { Core } from "./types";
import type { HostKeyPrompt, HostKeyQuestion } from "./hostkeys";
import type { AuthPrompts } from "./prompts";
import type { VaultUi } from "./vault";
import { makeLogger } from "./log";
import type { Logger } from "./types";

/**
 * The hook hands the unlocked Core (vault included) to whoever calls
 * `extensions.getExtension(...).exports`, i.e. to any other extension. So it must never
 * be reachable in a normal install: besides the env var it requires VS Code's own
 * extension-test mode (only set by `--extensionTestsPath`, i.e. @vscode/test-electron).
 */
export const isE2e = (mode: vscode.ExtensionMode, testMode: vscode.ExtensionMode): boolean =>
  process.env.NANOTUNNEL_E2E === "1" && mode === testMode;

export interface E2eAnswers {
  /** Host-key prompt answer (undefined = cancel). */
  hostKey: "once" | "always" | undefined;
  /** Password prompt answer (undefined = cancel). */
  password?: { secret: string; remember: boolean };
  /** Master passphrase for unlocking / creating the vault. */
  vaultPassphrase?: string;
}

export interface E2eApi {
  core: Core;
  answers: E2eAnswers;
  /** Every question the prompts were asked, newest last. */
  asked: { hostKey: HostKeyQuestion[]; password: string[]; vault: string[] };
  /** Redacted log lines (the "nanoTunnel" OutputChannel cannot be read through the API). */
  logLines: string[];
  /** Filled by features that have something worth inspecting. */
  hooks: { serversTree?: vscode.TreeDataProvider<unknown> };
}

/** Module-level so features can publish hooks without changing the Core contract. */
export let e2eApi: E2eApi | undefined;

export function createE2e(): {
  api: Omit<E2eApi, "core">;
  hostKeyPrompt: HostKeyPrompt;
  auth: AuthPrompts;
  vaultUi: VaultUi;
  tee(log: Logger): Logger;
  attach(core: Core): E2eApi;
} {
  const api: Omit<E2eApi, "core"> = {
    answers: { hostKey: undefined },
    asked: { hostKey: [], password: [], vault: [] },
    logLines: [],
    hooks: {},
  };
  const mem = makeLogger((l) => api.logLines.push(l));
  return {
    api,
    hostKeyPrompt: async (q) => {
      api.asked.hostKey.push(q);
      return api.answers.hostKey;
    },
    auth: {
      password: async (s) => {
        api.asked.password.push(s.id);
        return api.answers.password;
      },
      passphrase: async () => undefined,
      keyboardInteractive: async () => undefined,
    },
    vaultUi: {
      askPassphrase: async (attempt) => {
        api.asked.vault.push(`ask#${attempt}`);
        return attempt > 1 ? undefined : api.answers.vaultPassphrase;
      },
      newPassphrase: async (why) => {
        api.asked.vault.push(`new:${why ?? ""}`);
        return api.answers.vaultPassphrase;
      },
      confirm: async () => true,
      warn: (m) => mem.warn(`vault ui: ${m}`),
    },
    tee: (log) => ({
      info: (m) => (log.info(m), mem.info(m)),
      warn: (m) => (log.warn(m), mem.warn(m)),
      error: (m, e) => (log.error(m, e), mem.error(m, e)),
    }),
    attach: (core) => (e2eApi = { ...api, core }),
  };
}
