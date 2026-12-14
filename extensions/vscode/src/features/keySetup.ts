// "Set Up Key Login…": moves a password server to a key that lives only in the vault, so nothing
// asks for the password any more (Remote-SSH logs in through the nanoTunnel agent). The one change
// on the server is a single line appended to ~/.ssh/authorized_keys, made only after the user agrees.
// The profile switches to the key only after a separate test login with it succeeded.
import * as crypto from "node:crypto";
import * as vscode from "vscode";
import { utils as sshUtils } from "ssh2";
import type { Core, ServerProfile } from "../core/types";
import { resolveServer } from "../core/args";

const PUB_RE = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2} [A-Za-z0-9._@-]+$/;

/** POSIX single-quote (works as one word in sh, bash, zsh and fish). */
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Shell command that appends `pub` to ~/.ssh/authorized_keys once (no duplicate, keeps a missing
 * final newline from gluing two keys together, owner-only modes). Prints NT_KEY_OK on success.
 */
export function authorizeKeyCommand(pub: string): string {
  if (!PUB_RE.test(pub)) throw new Error("unexpected public key format");
  const k = shQuote(pub);
  const script =
    `umask 077; d="$HOME/.ssh"; f="$d/authorized_keys"; ` +
    `mkdir -p "$d" && chmod 700 "$d" && touch "$f" && chmod 600 "$f" && ` +
    `{ grep -qxF ${k} "$f" || { if [ -s "$f" ] && [ -n "$(tail -c1 "$f")" ]; then echo >> "$f"; fi; printf '%s\\n' ${k} >> "$f"; }; } && echo NT_KEY_OK`;
  return `sh -c ${shQuote(script)}`;
}

export const keyComment = (name: string): string =>
  `nanotunnel-${name.replace(/[^A-Za-z0-9._@-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "server"}`;

/** True when the profile already logs in without a password. */
export const usesKeyLogin = (s: ServerProfile): boolean => s.auth !== "password";

/**
 * Returns true when the server now uses a vault key. `confirm` false skips the question
 * (the caller already asked).
 */
export async function setupKeyLogin(core: Core, server: ServerProfile, confirm = true): Promise<boolean> {
  if (usesKeyLogin(server)) {
    void vscode.window.showInformationMessage(`"${server.name}" already logs in with a key; no password is needed.`);
    return true;
  }
  if (confirm) {
    const ok = await vscode.window.showWarningMessage(
      `Set up key login for "${server.name}"?`,
      {
        modal: true,
        detail:
          `nanoTunnel creates an ed25519 key in your encrypted vault and adds its public half as one line to ~/.ssh/authorized_keys of ${server.user}@${server.host}. Nothing else on the server changes.\n\n` +
          `Afterwards nanoTunnel and Remote-SSH log in with the key and never ask for the password. The private key never leaves the vault (Remote-SSH gets signatures from the nanoTunnel agent).`,
      },
      "Set up key login",
    );
    if (ok !== "Set up key login") return false;
  }
  if (!core.connections.probe) throw new Error("this build cannot test a login");

  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `nanoTunnel: key login for "${server.name}"` }, async (progress) => {
    progress.report({ message: "connecting with the password…" });
    const conn = await core.connections.connect(server.id);

    progress.report({ message: "creating the key in the vault…" });
    const pair = sshUtils.generateKeyPairSync("ed25519", { comment: keyComment(server.name) });
    const pub = pair.public.trim();
    const keyId = crypto.randomUUID();
    const keyName = `${server.name} (key login)`.slice(0, 64);
    // Into the vault first: the server never trusts a key we could lose.
    await core.vault.update((d) => {
      d.keys.push({ id: keyId, name: keyName, privateKey: pair.private, publicKey: pub });
    });

    const dropKey = () => core.vault.update((d) => void (d.keys = d.keys.filter((k) => k.id !== keyId)));
    progress.report({ message: "authorizing it on the server…" });
    const r = await conn.exec(authorizeKeyCommand(pub), { timeoutMs: 20_000 });
    if (!/NT_KEY_OK/.test(r.stdout)) {
      await dropKey();
      throw new Error(`could not update ~/.ssh/authorized_keys on the server: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`}`);
    }

    progress.report({ message: "testing a key login…" });
    try {
      await core.connections.probe!(server.id, { auth: "key", keyRef: { vaultKeyId: keyId } });
    } catch (e) {
      await dropKey();
      const why = e instanceof Error ? e.message : String(e);
      throw new Error(
        `the server did not accept the new key, so "${server.name}" stays on password login (${why}). ` +
          `Common causes: the server allows passwords only (PubkeyAuthentication no), or ~/.ssh on the server is writable by others. ` +
          `The unused key line stays in ~/.ssh/authorized_keys; its private key was deleted, so it cannot be used.`,
      );
    }

    await core.vault.update((d) => {
      const s = d.servers.find((x) => x.id === server.id);
      if (!s) return;
      s.auth = "key";
      s.keyRef = { vaultKeyId: keyId };
    });
    core.log.info(`key login set up for ${server.name} (vault key "${keyName}")`);
    void vscode.window.showInformationMessage(
      `"${server.name}" now logs in with a vault key. nanoTunnel and Remote-SSH won't ask for its password any more.`,
    );
    return true;
  });
}

export function register(core: Core): void {
  core.context.subscriptions.push(
    vscode.commands.registerCommand("nanotunnel.server.setupKeyLogin", async (arg?: unknown) => {
      try {
        const server = await resolveServer(core, arg, "Set up key login for which server?");
        if (server) await setupKeyLogin(core, server);
      } catch (e) {
        void vscode.window.showErrorMessage(`nanoTunnel: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
}
