# nanoTunnel for VS Code

A remote explorer for your own servers: SSH terminals, SFTP files, tunnels and a live dashboard.
Your servers and secrets are kept in an **encrypted vault that never leaves your computer**.

Works in VS Code, VSCodium and Cursor. If Microsoft's Remote-SSH extension is installed, nanoTunnel can also open a folder through it.

## Features

### Servers explorer
- A **nanoTunnel** icon in the activity bar opens the **Servers** view. Servers are listed by group, with live status and `user@host`.
- Add or edit servers in a small form: host, port, user, group, authentication, jump host, default folder and persistent terminals.
- Right-click a server to connect, disconnect, open a terminal, open a folder, open it in Remote-SSH, edit, duplicate, delete, or copy its host.
- A connected server shows **Terminals**, **Files**, **Tunnels** and **Dashboard** beneath it.

### Authentication
- **Password**: saved in the vault, or asked for at connect time. You can tick "remember" to save it.
- **Private key**: a key stored in the vault, or a key file such as `~/.ssh/id_ed25519`, with an optional passphrase. The form can **generate an ed25519 key** straight into the vault and copy its public key for you.
- **SSH agent**: `SSH_AUTH_SOCK`. On Windows, the OpenSSH agent pipe or Pageant.
- Keyboard-interactive login, for example one-time codes.
- **Set Up Key Login…** (right-click a server): switches a password server to a key that lives only in the vault. nanoTunnel creates an ed25519 key, adds its public half as one line to `~/.ssh/authorized_keys` on the server (using the password one last time), tests a key login, and only then switches the server. After that neither nanoTunnel nor Remote-SSH asks for the password.
- **Jump hosts**: connections are chained through another saved server, and every hop's host key is checked.

### Terminals
- Real PTY terminals (`xterm-256color`) that resize with the panel.
- If the connection drops, press any key to reconnect.
- **Persistent terminals** keep running on the server after you disconnect. They use nanoTunnel's `nt-keeper` if it is installed, otherwise the server's own `tmux`, otherwise `screen`. nanoTunnel never installs anything.
- **nanoTunnel: Attach Persistent Session…** lists every session on a server so you can reattach to one.
- The **nanoTunnel SSH** terminal profile is available from the terminal "+" menu.

### Files
Browse and edit server files over SFTP as normal VS Code folders (`nanotunnel://<server>/path`).
- **nanoTunnel: Open Remote Folder…** — pick a server, browse to a folder (or type `/path` or `~/path`), then add it to the workspace or open it in a new window.
- The explorer menu on remote items has **Download…**, **Upload Files…**, **Upload Folder…**, **Copy Remote Path**, **Open Terminal Here** and **Refresh Remote Files**.
- No polling: changes made on the server by others show after **Refresh** (explorer title bar or context menu). Your own edits update immediately.
- Files over 5 MB show a progress notification you can cancel. Files you can't write open read-only.
- Safety: deleting never follows symlinks (only the link is removed); `/`, your home folder and the folders above it can't be deleted, moved or overwritten. Overwrites and deletes ask for confirmation.
- Servers without the SFTP subsystem show "This server has no SFTP subsystem; files are unavailable"; terminals and tunnels still work.

### Tunnels
Each server can save any number of port forwards, shown in the **Tunnels** view and under each server's "Tunnels" node:
- **Local (-L)**: a port on this computer forwards to a host:port reachable from the server (e.g. a database on the server's localhost).
- **Remote (-R)**: a port on the server forwards to a host:port reachable from this computer.
- **Dynamic (-D)**: a SOCKS5 proxy on this computer (CONNECT, no auth); every connection leaves from the server.

Tunnels listen on 127.0.0.1 by default. Any other address asks for confirmation, because the port becomes reachable from your network (or the server's network for -R) without authentication. Use port 0 to pick a free port. Mark a tunnel "start on connect" to start it whenever the server connects; all of a server's tunnels stop when it disconnects. Running tunnels show open connections, bytes up and down, and failures. Right-click to copy the address, open HTTP ports in the browser, or delete the tunnel. Tunnels are stored in the encrypted vault with the rest of the server profile.

### Dashboard
"Open Dashboard" on a server shows CPU, memory and swap, load, uptime, OS, network per interface, and disks, with small live graphs. It is designed to put no load on the server:
- Metrics are read from `/proc` over the existing SFTP session, so no process starts on the server per sample.
- Servers without SFTP use one idle bash loop that uses only shell builtins. It is killed as soon as the dashboard is hidden.
- Polling (every 2 s) runs only while the panel is visible.
- Disks (statvfs, or one `df` without the extension) and OS info are read when the dashboard opens and when you click "Refresh disks", never on a timer.

### Remote-SSH hand-off
**Open Folder in Remote-SSH…** (server context menu, or `nanotunnel.remoteSsh.openFolder`) opens a vault server in a new window with Microsoft's Remote-SSH extension. Without Remote-SSH (for example in VSCodium or Cursor) nanoTunnel offers to install it, or opens the folder with its own SFTP files instead.

- nanoTunnel writes an ssh config with only the servers you open (and their jump hosts, as `ProxyJump`), named `nanotunnel-<id>`, under its global storage folder (folder 0700, files 0600). Each block uses `StrictHostKeyChecking yes` and a `known_hosts` generated from the host keys pinned in the vault. A server without a pinned key is verified first with nanoTunnel's own fingerprint prompt.
- **No secrets are written.** Keys stored in the vault are served by nanoTunnel's built-in **ssh-agent** (`IdentityAgent`, a unix socket 0600 in a private 0700 folder, or a randomly named Windows pipe). Key files on disk are referenced with `IdentityFile`. Passwords are never handed over. For a password server, nanoTunnel offers **Set up key login** first; if you continue with the password instead, Remote-SSH asks for it on every connect.
- The first time, nanoTunnel asks before pointing Remote-SSH at its file through the `remote.SSH.configFile` setting. That file Includes your previous ssh config, so your own hosts keep working. Alternatively, you can let nanoTunnel add one `Include` line at the top of `~/.ssh/config` instead. **nanoTunnel: Restore Remote-SSH config** puts your previous setting back and removes the Include line. Uninstalling the extension does the same.
- **The agent lives in the window you opened the folder from.** VS Code runs nanoTunnel separately in every window, and the new Remote-SSH window connects to the agent of the window that opened it. Keep that window open with the vault unlocked while you work. The agent stops when that window closes, when the vault locks, or when you run **nanoTunnel: Stop SSH agent**, and after that Remote-SSH can't reconnect with vault keys. The Remote-SSH window shows a notification about this.
- Every signature is logged in the "nanoTunnel" output with the key name, server and user. To approve each use, turn on `nanotunnel.agent.confirmEachUse`. The agent accepts only rsa-sha2-256/512, ed25519 and ECDSA signatures; legacy SHA-1 `ssh-rsa` is refused.

### Import / Export
**Import / Export…** (in the Servers view title bar, or `nanotunnel.importExport.menu`):

- **Import from ~/.ssh/config.** Each `Host` block becomes a server. Wildcard patterns are skipped, but their defaults (for example `Host *` / `User`) still apply. `Include` is followed. `IdentityFile` becomes a key-file login. `ProxyJump` to another imported host becomes its jump host.
- **Import a nanoTunnel backup (`.ntbackup`).** This is the desktop app's encrypted format (Argon2id + AES-256-GCM). Enter the passphrase to see a preview, then choose *merge (keep existing)*, *merge and update existing* or *replace all*. Saved passwords in the backup go straight into the vault.
- **Import JSON / CSV.** These are the desktop app's plain formats: its JSON export, a bare `[{name, host, port, user}]` array, or CSV with a `name,host,port,user[,keyPath,group]` header. You pick which servers to import.
- **Export an encrypted backup.** The file opens in the desktop app. Saved passwords are included only if you choose to. Private keys stored in the vault are not part of the format.
- **Export the server list** as JSON, CSV or ssh config Host blocks. These never contain secrets.
- A server counts as a duplicate when its host, port and user match a saved one, the same rule the desktop app uses. Duplicates are unticked, or merged into the existing server.

## Security model

- **One encrypted vault.** Servers, passwords, key passphrases, private keys and pinned host keys are all stored in a single encrypted file, `vault.bin`, encrypted with AES-256-GCM. It lives in VS Code's global storage on this machine. Writes are atomic and the file is readable by you only (mode 0600).
- Nothing goes into `settings.json`, workspace state, Settings Sync, or logs.
- **The vault key** is kept in your OS keychain through VS Code SecretStorage. You can also set a **master passphrase** (scrypt, N=2^17), which wraps the key so it is not in the keychain. Then you enter the passphrase once per session.
- On Linux without a working keyring, VS Code falls back to its weak "basic" storage. nanoTunnel detects this and asks for a master passphrase instead.
- **Auto-lock** happens after `nanotunnel.vault.autoLockMinutes` minutes idle (default 30; 0 turns it off). You can also lock at any time with **nanoTunnel: Lock Vault**.
- **Host keys** are pinned on first use. You see the SHA256 fingerprint and choose *Trust once* or *Trust and remember*. If a known host later presents a different key, nanoTunnel refuses to connect and shows both fingerprints. Remove the old key with **nanoTunnel: Forget Host Key…** only if you know why the key changed.
- **Modern algorithms only.** DSA keys, SHA-1 signatures, SHA-1 key exchange and MACs, and CBC ciphers are disabled.
- **No background load on your servers.** The only periodic traffic is the SSH keepalive (every 30 s). Commands run only when you act, or while a dashboard is visible.
- The output channel "nanoTunnel" hides passwords, passphrases and keys.
- The webviews use a strict Content Security Policy and load no remote content.

## Requirements

- VS Code 1.90 or newer, or a compatible editor.
- Servers running OpenSSH (or a compatible server) that support modern algorithms (ed25519/ECDSA/RSA-SHA2 host keys).
- For files: the server's SFTP subsystem. For persistent terminals: `tmux` or `screen` on the server (or nanoTunnel's `nt-keeper`).

## Settings

| Setting | Default | |
|---|---|---|
| `nanotunnel.vault.autoLockMinutes` | `30` | Lock the vault after this many idle minutes (0 = never). |
| `nanotunnel.agent.confirmEachUse` | `false` | Ask before the built-in ssh-agent signs with a vault key. |
| `nanotunnel.agent.keepRunning` | `false` | Keep the agent running, with all vault keys, while the vault is unlocked, even without a Remote-SSH hand-off. Its socket path is shown by **nanoTunnel: Show SSH agent status**. |
