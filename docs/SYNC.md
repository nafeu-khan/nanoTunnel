# Server list sync: desktop app ⇄ VS Code extension

The app keeps servers in `servers.json` + the OS keychain; the extension keeps them in
its own encrypted vault. Sync makes a server added, edited or deleted on one side show
up on the other, on the same computer, in both directions. It is opt-in ("link").

## Shared file

* Path: `<home>/.nanotunnel/sync/servers.ntsync` (`<home>` = `os.homedir()` /
  `HOME` / `USERPROFILE`). Directory mode 0700, file mode 0600 on Unix.
* Written with temp file + rename (`servers.ntsync.part`).
* Lock: `<dir>/lock`, created with create-new/exclusive (`O_EXCL`, `wx`). If it exists
  and its mtime is older than 15 s it is stale: delete and retry. Retry every 100 ms for
  up to 3 s, then give up for this round (not an error the user sees). The lock is held
  only for read → merge → write; always removed afterwards.
* Container: exactly the `.ntbackup` **NTBK1** format (backup.rs / ntbackup.ts) with
  KDF `m_cost = 8192, t_cost = 1, p_cost = 1` (the link code is 160 random bits, so a
  slow KDF adds nothing). The passphrase is the **normalized link code** (below).

## Link code

* 20 random bytes → RFC 4648 base32 (A–Z, 2–7, no padding) = 32 chars.
* Shown as 8 groups of 4 joined by `-`, e.g. `ABCD-EFGH-…`.
* Normalize before use: uppercase, drop every char not in `A-Z2-7`; must then be
  exactly 32 chars. The normalized string is the NTBK1 passphrase and the HMAC key.
* Stored only in each side's secret store: app → keychain entry id `nanotunnel-sync-code`
  (same service as server secrets), extension → `context.secrets` key
  `nanotunnel.syncCode`. Never written to logs or plain files.
* Linking: if the shared file does not exist, generate a code, create the file (empty
  payload) and show the code with a Copy button. If it exists, ask for the code and
  accept it only if it decrypts the file.

## Payload (JSON inside the container)

```json
{
  "app": "nanoTunnel-sync",
  "v": 1,
  "servers": {
    "<id>": {
      "rev": 1765700000000,
      "by": "app",
      "server": { "...": "desktop ServerProfile, camelCase, as in servers.json" },
      "secret": "password or key passphrase (optional)",
      "key": { "name": "…", "privateKey": "-----BEGIN OPENSSH…", "publicKey": "ssh-ed25519 …" },
      "ext": { "defaultPath": "/srv", "persistTerminals": true }
    }
  },
  "deleted": { "<id>": 1765700000000 }
}
```

* `rev`: ms timestamp of the last change; `by`: `"app"` or `"vscode"`.
* Only SSH servers are synced (`protocol` missing or `"ssh"`). The app never pushes
  telnet/serial/ftp/rdp servers and never deletes them because of sync.
* `server` is the desktop format (fields the reader doesn't know must be **kept** when
  that side rewrites the entry: overlay, don't replace).
* `secret`: the app's keychain value; the extension's `password` (auth password) or
  `passphrase` (auth key). If the writing side has no secret, keep the old `secret`.
* `key`: present when the extension's server uses a key stored in its vault. The app
  writes it to `<app_data>/keys/<id>.key` (0600) and sets `keyPath` to that file; when the
  app later pushes the entry it keeps `key` if `keyPath` still points at that file,
  otherwise it drops `key`. The extension matches vault keys by `publicKey` (reuse the
  existing vault key, else add it). Without `key`, `server.keyPath` is used as a path.
  The app writes key files only for ids made of `A-Z a-z 0-9 - _` (max 128 chars; UUIDs
  are fine), and removes `<id>.key` when sync deletes that server.
* `ext`: extension-only fields; the app keeps them untouched.
* Tombstones in `deleted` older than 90 days are pruned on write.

## Per-side state (no secrets)

`{ "known": { "<id>": "<hmac>" }, "seen": { "<id>": <rev> } }`

* app: `<app_data>/sync-state.json`; extension: `globalState` key `nanotunnel.syncState`.
* `hmac` = hex HMAC-SHA256(key = normalized code, msg = canonical JSON of that side's
  **local projection** of the server). Each side only compares its own hashes, so the
  two projections need not match each other; each must just be stable on its own.
* Canonical JSON: object keys sorted recursively; drop `null`, `undefined`, `""`,
  `false`, empty arrays and empty objects.
* Projections: app = `{ server: <app profile>, secret }`; extension =
  `{ server: <profile without tunnel ids>, secret: {password, passphrase}, keyPublic }`.

## One sync round

```
lock
doc   = read file (missing → empty payload)    # wrong code → stop, report "unlinked"
state = load state; now = Date.now(); first = state.known is empty
local = this side's SSH servers (+ secrets)

if first:   # first sync on this side: avoid duplicates of the same server
  for each local server L whose id is not in doc.servers:
    if a doc entry E (id not local) has the same host, port, user and name:
      rename L's id to E.id locally (move its secret, fix jumpVia references)

changed = { id in local | state.known[id] != H(proj(local[id])) }
removed = { id in state.known | id not in local }

for id in changed:  doc.servers[id] = overlay(doc.servers[id], local[id]); rev = now;
                    by = me; delete doc.deleted[id]
for id in removed:  if id in doc.servers: delete it; doc.deleted[id] = now

for (id, E) in doc.servers, id not in changed:
  if id not in local or state.seen[id] != E.rev: apply E locally (add/update + secret
  + key)
for (id, t) in doc.deleted:
  if id in local and id not in changed: delete locally (and its secret)

save local if it changed; write doc if it changed (or the file was missing)
state.known = { id: H(proj(local[id])) for the final local list }
state.seen  = { id: E.rev for E in doc.servers }
save state; unlock
```

## When a round runs

* App: on start (after servers load), when its window gets focus, and right after
  every save of the server list. If local servers changed, the UI reloads them.
* Extension: on activation, after its vault changes (skip the change event caused by
  the round itself), on `fs.watch` of the sync directory (debounced 500 ms), and on
  window focus. Skipped while the vault is locked.
* No timers, no polling, nothing on servers.

## Unlink

Removes the code and the state from that side only. The file and the other side's link
stay. Servers already copied stay where they are.
