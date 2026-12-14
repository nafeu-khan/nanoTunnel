# nanoTunnel for VS Code — design contract

Remote-Explorer-style extension. Everything runs on the user's machine
(`"extensionKind": ["ui"]`); nothing is sent anywhere except to the user's own servers.

## Decisions (from the user, 2026-12-05)
- **Both modes**: built-in features (tree, SFTP files as a workspace folder, terminals,
  tunnels, dashboard, persistent sessions) that work in VS Code / VSCodium / Cursor, plus
  "Open folder in Remote-SSH" hand-off when Microsoft Remote-SSH is installed.
- **Own encrypted vault**: no plaintext server data or secrets on disk, local only, never synced.

## Security model (production rules — every module follows these)
1. **Vault** (`src/core/vault.ts`):
   - `globalStorageUri/vault.bin` = `"NTVX1" | nonce(12) | AES-256-GCM(JSON VaultData)`, AAD = magic.
   - Data key: 32 random bytes in `context.secrets` (OS keychain) under `nanotunnel.vaultKey`.
   - Optional **master passphrase** mode: data key wrapped with scrypt(N=2^17,r=8,p=1)-derived key;
     unlocked once per session, auto-lock after idle (setting, default 30 min).
   - Secrets (passwords, key passphrases, imported private keys) live INSIDE the encrypted vault
     (one encrypted blob, atomic write: temp file + rename, file mode 0600).
   - Never in settings.json, workspace state, logs or globalState. `globalState` only for
     non-sensitive UI state (tree expansion). Extension declares nothing for Settings Sync.
   - If SecretStorage is unavailable/weak (Linux without a keyring: VS Code falls back to
     "basic" encryption), force master-passphrase mode and say why.
2. **Host keys**: own known_hosts inside the vault (`hostKeys`). Unknown → modal with SHA256
   fingerprint (accept once / always / cancel). Mismatch → hard error, no "continue" button.
   Same strictness for jump hosts. Algorithms: ssh2 defaults minus legacy (no ssh-dss, no sha1 kex/mac,
   no CBC).
3. **No secret ever written in plaintext**: private keys for the Remote-SSH hand-off are served
   by an in-process ssh-agent (unix socket 0600 in a 0700 dir / Windows named pipe with a random
   name), never as files. Generated ssh config + known_hosts for the hand-off contain no secrets.
4. **Logging**: an OutputChannel "nanoTunnel" with redaction (never passwords/keys/passphrases).
5. **Server load**: like the desktop app — no timers running commands on servers. The dashboard
   reads /proc over SFTP only while its webview is visible (2 s), paused when hidden.
6. Webviews: strict CSP (nonce scripts, no remote content), `localResourceRoots` limited to media/.
7. Confirm destructive actions with modal `showWarningMessage(..., {modal:true})`.

## Layout (extensions/vscode)
```
package.json  tsconfig.json  esbuild.mjs  README.md  CHANGELOG.md  LICENSE  media/
src/extension.ts              activate(): builds Core, calls each feature's register(core)
src/core/types.ts             shared types + Core interface (this contract; edit only additively)
src/core/vault.ts             encrypted vault + lock/unlock + import/export
src/core/connections.ts       ConnectionManager: ssh2 Client per server, jump hosts, host keys, auth prompts, reconnect
src/core/hostkeys.ts          fingerprint + TOFU prompt
src/core/log.ts               redacting OutputChannel
src/features/tree.ts          Remote explorer TreeView ("nanoTunnel" view container in the activity bar)
src/features/serverForm.ts    add/edit server (webview form or multi-step QuickInput)
src/features/terminal.ts      Pseudoterminal over ssh shell (pty, resize), "persistent" via nt-keeper/tmux/screen like the app
src/features/files.ts         FileSystemProvider scheme `nanotunnel` (nanotunnel://<serverId>/abs/path)
src/features/tunnels.ts       -L / -R / -D(SOCKS5) tunnels, autoStart
src/features/dashboard.ts     webview: cpu/mem/disk/net from /proc via SFTP, visible-only polling
src/features/remoteSsh.ts     hand-off to ms-vscode-remote.remote-ssh (+ agent.ts)
src/features/agent.ts         in-process ssh-agent serving vault keys
src/features/importExport.ts  import ~/.ssh/config, nanoTunnel .ntbackup (NTBK1: Argon2id+AES-256-GCM, see src-tauri/src/backup.rs), JSON/CSV; export encrypted .ntbackup
test/                         unit tests (vitest or node:test) + integration against dev/sshd (:2222 sftp, :2223 no sftp)
```

## Build / test / package (Docker only, like the rest of the repo)
- `dev/run.sh sh -c 'cd extensions/vscode && npm ci && npm run build && npm test'`
- `npm run package` → `nanotunnel-vscode-<ver>.vsix` (@vscode/vsce), CI job in .github/workflows/release.yml.
- Integration: `NT_NET=host` + dev/sshd test servers (dev/dev).

## E2E test hook (test-only)
- `npm run test:e2e` (in the toolchain + VS Code libs image, `NT_NET=host`, dev/sshd running) downloads a
  real VS Code into `.vscode-test/` (@vscode/test-electron), starts it under `xvfb-run` with this extension
  loaded from its dev path and a fresh profile, and runs the mocha suite `test-e2e/` (bundled to `out-e2e/`).
- Only when `process.env.NANOTUNNEL_E2E === "1"` AND `context.extensionMode === ExtensionMode.Test` (the hook exposes the unlocked Core to `getExtension().exports`, so an env var alone must never enable it in a real install) (set by `test-e2e/runTest.ts` for the extension host),
  `activate()` returns an `E2eApi` (`src/core/e2e.ts`): the Core, an `answers` object that the host-key,
  password and vault-passphrase prompts read instead of showing UI, the questions asked, an in-memory
  copy of the (redacted) log lines, and `hooks.serversTree` (the Servers tree provider).
- In normal runs `activate()` returns `undefined`, no prompt is replaced and nothing is published.
  Never set `NANOTUNNEL_E2E` outside the e2e runner.
- `NT_E2E_SUITE=remote-ssh npm run test:e2e` runs `test-e2e/suite/remoteSsh.e2e.ts` instead: the runner installs
  Microsoft's Remote-SSH into the throwaway extensions dir (no `--disable-extensions`), and the suite does a real
  hand-off to a throwaway sshd on `127.0.0.1:$NT_E2E_RSSH_PORT` (default 2224, dev/dev, e.g.
  `docker run -d --name nanotunnel-sshd-rssh -p 127.0.0.1:2224:22 nanotunnel-dev-sshd`). It pins the host key,
  authorizes a vault-only ed25519 key, opens the folder in Remote-SSH and waits until VS Code's server launched its
  extension host on the server, then checks that the login was signed by the nanoTunnel agent. Needs network
  (Remote-SSH and the server are downloaded). The runner also starts in the new remote window; it idles there.
