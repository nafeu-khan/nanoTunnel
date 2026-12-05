// Host key pinning (DESIGN.md, security rule 2): own known_hosts inside the vault.
// Unknown key -> TOFU modal (Trust once / Trust and remember / Cancel).
// Changed key -> hard error, no way to continue from the prompt.
import * as vscode from "vscode";
import * as crypto from "node:crypto";
import type { Core, Vault } from "./types";

/** OpenSSH style: "SHA256:" + unpadded base64 of sha256(raw key blob). */
export function fingerprint(key: Buffer): string {
  return "SHA256:" + crypto.createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
}

/** Key type from the SSH wire blob (first string), e.g. "ssh-ed25519". */
export function keyType(key: Buffer): string {
  if (key.length < 4) return "unknown";
  const len = key.readUInt32BE(0);
  if (len === 0 || len > 64 || 4 + len > key.length) return "unknown";
  const t = key.subarray(4, 4 + len).toString("ascii");
  return /^[\x21-\x7e]+$/.test(t) ? t : "unknown";
}

/** Bracketed like known_hosts for IPv6. */
export function hostPortKey(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

export interface HostKeyQuestion {
  hostPort: string;
  type: string;
  fingerprint: string;
  /** Set when the host has pinned keys of other types only. */
  otherTypes?: string[];
  /** e.g. "jump host for web-1" */
  role?: string;
}
export type HostKeyAnswer = "once" | "always" | undefined;
export type HostKeyPrompt = (q: HostKeyQuestion) => Promise<HostKeyAnswer>;

export class HostKeyMismatchError extends Error {
  constructor(
    readonly hostPort: string,
    readonly type: string,
    readonly expected: string[],
    readonly actual: string,
  ) {
    super(
      `HOST KEY MISMATCH for ${hostPort}: the server presented a different ${type} key than the one pinned.\n` +
        `Pinned:  ${expected.join(", ")}\nOffered: ${actual}\n` +
        `This can mean a man-in-the-middle attack. If the server was reinstalled or its keys were rotated on purpose, ` +
        `run "nanoTunnel: Forget host key…" for ${hostPort} and connect again.`,
    );
    this.name = "HostKeyMismatchError";
  }
}

/** Keys accepted with "Trust once" (in memory for this VS Code session). */
const trustedOnce = new Set<string>();

/** Pinned key types for a host, so the connection prefers them (avoids spurious "new key" prompts). */
export async function pinnedTypes(vault: Vault, hostPort: string): Promise<string[]> {
  const d = await vault.read();
  return (d.hostKeys[hostPort] ?? []).map((e) => e.type);
}

/**
 * Verifies `key` for `hostPort`. Resolves true when trusted, false when the user cancelled,
 * throws HostKeyMismatchError on a changed key.
 */
export async function verifyHostKey(vault: Vault, hostPort: string, key: Buffer, prompt: HostKeyPrompt, role?: string): Promise<boolean> {
  const type = keyType(key);
  const fp = fingerprint(key);
  const b64 = key.toString("base64");
  const pinned = (await vault.read()).hostKeys[hostPort] ?? [];
  const sameType = pinned.filter((e) => e.type === type);
  if (sameType.some((e) => e.key === b64)) return true;
  if (sameType.length > 0) throw new HostKeyMismatchError(hostPort, type, sameType.map((e) => e.fingerprint), fp);
  if (trustedOnce.has(`${hostPort} ${b64}`)) return true;
  const answer = await prompt({
    hostPort,
    type,
    fingerprint: fp,
    role,
    otherTypes: pinned.length ? [...new Set(pinned.map((e) => e.type))] : undefined,
  });
  if (answer === "always") {
    await vault.update((d) => {
      const list = (d.hostKeys[hostPort] ??= []);
      if (!list.some((e) => e.key === b64)) list.push({ type, fingerprint: fp, key: b64 });
    });
    return true;
  }
  if (answer === "once") {
    trustedOnce.add(`${hostPort} ${b64}`);
    return true;
  }
  return false;
}

export const vscodeHostKeyPrompt: HostKeyPrompt = async (q) => {
  const detail =
    (q.otherTypes
      ? `WARNING: this host already has a pinned ${q.otherTypes.join("/")} key, but now offers a ${q.type} key. ` +
        "Accept only if you know the server's keys changed.\n\n"
      : "The authenticity of this host cannot be established yet.\n\n") +
    `${q.type} key fingerprint:\n${q.fingerprint}\n\nCompare it with the server's own fingerprint (ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub) before trusting it.`;
  const pick = await vscode.window.showWarningMessage(
    `Unknown host key for ${q.hostPort}${q.role ? ` (${q.role})` : ""}`,
    { modal: true, detail },
    "Trust once",
    "Trust and remember",
  );
  return pick === "Trust and remember" ? "always" : pick === "Trust once" ? "once" : undefined;
};

export function registerHostKeyCommands(core: Core): void {
  core.context.subscriptions.push(
    vscode.commands.registerCommand("nanotunnel.hostKeys.forget", async (arg?: unknown) => {
      try {
        const d = await core.vault.read();
        let hostPort = typeof arg === "string" ? arg : undefined;
        if (!hostPort) {
          const items = Object.entries(d.hostKeys).flatMap(([hp, list]) =>
            list.map((e) => ({ label: hp, description: `${e.type} ${e.fingerprint}`, hp })),
          );
          if (!items.length) {
            void vscode.window.showInformationMessage("nanoTunnel: no pinned host keys.");
            return;
          }
          const pick = await vscode.window.showQuickPick(items, { title: "Forget pinned host key", placeHolder: "host:port" });
          if (!pick) return;
          hostPort = pick.hp;
        }
        if (!d.hostKeys[hostPort]?.length) {
          void vscode.window.showInformationMessage(`nanoTunnel: no pinned key for ${hostPort}.`);
          return;
        }
        const ok = await vscode.window.showWarningMessage(
          `Forget all pinned host keys for ${hostPort}?`,
          { modal: true, detail: "The next connection will ask you to verify the server's fingerprint again." },
          "Forget",
        );
        if (ok !== "Forget") return;
        const hp = hostPort;
        await core.vault.update((v) => {
          delete v.hostKeys[hp];
        });
        for (const k of [...trustedOnce]) if (k.startsWith(`${hp} `)) trustedOnce.delete(k);
        core.log.info(`forgot host keys for ${hp}`);
      } catch (e) {
        core.log.error("forget host key failed", e);
        void vscode.window.showErrorMessage(`nanoTunnel: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
}
