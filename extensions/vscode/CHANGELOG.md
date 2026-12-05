# Changelog

## 0.1.0 (unreleased)

- First version: a "Servers" explorer in the activity bar (groups, connection status, add/edit form).
- Encrypted local vault (AES-256-GCM). Its key is kept in the OS keychain, or protected by an optional master passphrase (scrypt), and the vault locks itself after a period of inactivity.
- Host key pinning: you confirm each new host key (trust on first use), and a changed key is a hard error. This also applies to jump hosts.
- SSH terminals: they run over a pseudo-terminal, resize with the window, reconnect when you press a key, and can be persistent sessions (nt-keeper, tmux or screen). Available as the "nanoTunnel SSH" terminal profile.
- Password, private key (stored in the vault or as a file) and SSH agent authentication, plus keyboard-interactive login.
- SFTP files, tunnels, live dashboard, Remote-SSH hand-off, import/export.
