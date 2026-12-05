// Add / edit a server in a small webview form (strict CSP with a nonce, no remote content,
// localResourceRoots = media/). Secrets are never sent to the webview: password/passphrase
// fields start empty and "empty = keep".
import * as vscode from "vscode";
import * as crypto from "node:crypto";
import * as os from "node:os";
import { utils as sshUtils } from "ssh2";
import type { AuthMethod, Core, ServerProfile, VaultData } from "../core/types";
import { errMsg, serverIdOf } from "../core/args";

export interface FormInput {
  name: string;
  host: string;
  port: string | number;
  user: string;
  group: string;
  auth: AuthMethod;
  keySource: "vault" | "path";
  vaultKeyId: string;
  keyPath: string;
  password: string;
  passphrase: string;
  jumpVia: string;
  defaultPath: string;
  persistTerminals: boolean;
}

const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6_RE = /^[0-9A-Fa-f:.]+(%[A-Za-z0-9_.-]+)?$/;

/** Field -> message; empty object when valid. */
export function validateServer(f: FormInput, servers: ServerProfile[], selfId: string | undefined, keyIds: string[]): Record<string, string> {
  const e: Record<string, string> = {};
  const name = f.name.trim();
  if (!name) e.name = "Name is required.";
  else if (name.length > 64) e.name = "At most 64 characters.";
  else if (servers.some((s) => s.id !== selfId && s.name.toLowerCase() === name.toLowerCase())) e.name = "Another server has this name.";
  const host = f.host.trim();
  if (!host) e.host = "Host is required.";
  else if (!(IPV4_RE.test(host) || HOST_RE.test(host) || (host.includes(":") && IPV6_RE.test(host)))) e.host = "Not a valid host name or IP address.";
  const port = typeof f.port === "number" ? f.port : Number(String(f.port).trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) e.port = "Port must be 1–65535.";
  const user = f.user.trim();
  if (!user) e.user = "User is required.";
  else if (user.length > 64 || /[\s:@/\\'"`$;&|<>]/.test(user) || user.startsWith("-")) e.user = "Not a valid user name.";
  if (f.group.trim().length > 64) e.group = "At most 64 characters.";
  if (!["password", "key", "agent"].includes(f.auth)) e.auth = "Pick an auth method.";
  if (f.auth === "key") {
    if (f.keySource === "vault") {
      if (!f.vaultKeyId || !keyIds.includes(f.vaultKeyId)) e.key = "Pick a vault key (or generate one).";
    } else if (!f.keyPath.trim()) e.key = "Enter the private key file path.";
    else if (/[\0\n\r]/.test(f.keyPath)) e.key = "Invalid path.";
  }
  if (f.jumpVia) {
    if (f.jumpVia === selfId) e.jumpVia = "A server cannot jump through itself.";
    else if (!servers.some((s) => s.id === f.jumpVia)) e.jumpVia = "Unknown jump host.";
    else if (selfId) {
      // Follow the chain from the chosen jump host: it must not come back to this server.
      const seen = new Set<string>();
      for (let cur: string | undefined = f.jumpVia; cur; cur = servers.find((s) => s.id === cur)?.jumpVia) {
        if (cur === selfId) {
          e.jumpVia = "This would create a jump-host loop.";
          break;
        }
        if (seen.has(cur)) break;
        seen.add(cur);
      }
    }
  }
  const dp = f.defaultPath.trim();
  if (dp && !(dp.startsWith("/") || dp === "~" || dp.startsWith("~/"))) e.defaultPath = "Use an absolute path (/…) or ~/…";
  if (/[\0\n\r]/.test(dp)) e.defaultPath = "Invalid path.";
  if (f.password.length > 1024 || f.passphrase.length > 1024) e.password = "Too long.";
  return e;
}

/** Applies a valid form to the vault data. Returns the server id. */
export function applyForm(d: VaultData, f: FormInput, selfId: string | undefined): string {
  const id = selfId ?? crypto.randomUUID();
  const old = d.servers.find((s) => s.id === id);
  const s: ServerProfile = {
    ...(old ?? {}),
    id,
    name: f.name.trim(),
    host: f.host.trim(),
    port: Number(f.port),
    user: f.user.trim(),
    auth: f.auth,
    tunnels: old?.tunnels,
  };
  const set = <K extends keyof ServerProfile>(k: K, v: ServerProfile[K] | undefined) => {
    if (v === undefined || v === "" || v === false) delete s[k];
    else s[k] = v;
  };
  set("group", f.group.trim() || undefined);
  set("jumpVia", f.jumpVia || undefined);
  set("defaultPath", f.defaultPath.trim() || undefined);
  set("persistTerminals", f.persistTerminals || undefined);
  set("keyRef", f.auth === "key" ? (f.keySource === "vault" ? { vaultKeyId: f.vaultKeyId } : { path: f.keyPath.trim() }) : undefined);
  if (old) d.servers[d.servers.indexOf(old)] = s;
  else d.servers.push(s);
  const sec = { ...(d.secrets[id] ?? {}) };
  if (f.auth === "password") {
    if (f.password) sec.password = f.password;
  } else delete sec.password;
  if (f.auth === "key" && f.keySource === "path") {
    if (f.passphrase) sec.passphrase = f.passphrase;
  } else delete sec.passphrase;
  if (sec.password || sec.passphrase) d.secrets[id] = sec;
  else delete d.secrets[id];
  return id;
}

const panels = new Map<string, vscode.WebviewPanel>();

async function openForm(core: Core, serverId: string | undefined): Promise<void> {
  const key = serverId ?? "new";
  const existing = panels.get(key);
  if (existing) {
    existing.reveal();
    return;
  }
  if (!(await core.vault.unlock())) return;
  const data = await core.vault.read();
  const server = serverId ? data.servers.find((s) => s.id === serverId) : undefined;
  if (serverId && !server) throw new Error("That server no longer exists.");
  const media = vscode.Uri.joinPath(core.context.extensionUri, "media");
  const panel = vscode.window.createWebviewPanel(
    "nanotunnel.serverForm",
    server ? `Edit ${server.name}` : "Add server",
    vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: false },
  );
  panels.set(key, panel);
  panel.iconPath = vscode.Uri.joinPath(media, "nanotunnel.svg");
  const nonce = crypto.randomBytes(18).toString("base64");
  panel.webview.html = html(panel.webview, nonce);

  const post = async () => {
    const d = await core.vault.read();
    const sec = server ? d.secrets[server.id] : undefined;
    await panel.webview.postMessage({
      type: "init",
      isNew: !server,
      server: server ?? { name: "", host: "", port: 22, user: "", auth: "password" },
      keys: d.keys.map((k) => ({ id: k.id, name: k.name, publicKey: k.publicKey })),
      jumps: d.servers.filter((s) => s.id !== serverId).map((s) => ({ id: s.id, name: s.name })),
      hasPassword: !!sec?.password,
      hasPassphrase: !!sec?.passphrase,
    });
  };

  panel.webview.onDidReceiveMessage(
    async (m: { type: string; form?: FormInput; name?: string; text?: string }) => {
      try {
        switch (m.type) {
          case "ready":
            await post();
            break;
          case "cancel":
            panel.dispose();
            break;
          case "copy":
            if (typeof m.text === "string" && /^(ssh|ecdsa|sk)-[\w@.-]+ [A-Za-z0-9+/=]+( .*)?$/.test(m.text)) {
              await vscode.env.clipboard.writeText(m.text);
              void vscode.window.setStatusBarMessage("Public key copied", 2500);
            }
            break;
          case "browseKey": {
            const picked = await vscode.window.showOpenDialog({
              canSelectMany: false,
              title: "Private key file",
              defaultUri: vscode.Uri.joinPath(vscode.Uri.file(os.homedir()), ".ssh"),
            });
            if (picked?.[0]) await panel.webview.postMessage({ type: "keyPath", path: picked[0].fsPath });
            break;
          }
          case "generateKey": {
            const name = (m.name ?? "").trim().slice(0, 64) || "nanotunnel";
            const pair = sshUtils.generateKeyPairSync("ed25519", { comment: `nanotunnel-${name.replace(/\s+/g, "-")}` });
            const id = crypto.randomUUID();
            await core.vault.update((d) => {
              d.keys.push({ id, name, privateKey: pair.private, publicKey: pair.public.trim() });
            });
            core.log.info(`generated ed25519 key "${name}" in the vault`);
            await panel.webview.postMessage({ type: "keyAdded", key: { id, name, publicKey: pair.public.trim() } });
            break;
          }
          case "save": {
            if (!m.form) return;
            const d = await core.vault.read();
            const errors = validateServer(m.form, d.servers, serverId, d.keys.map((k) => k.id));
            if (Object.keys(errors).length) {
              await panel.webview.postMessage({ type: "errors", errors });
              return;
            }
            const form = m.form;
            let savedId = "";
            await core.vault.update((v) => {
              savedId = applyForm(v, form, serverId);
            });
            core.log.info(`${server ? "updated" : "added"} server ${form.name.trim()}`);
            panel.dispose();
            if (server && core.connections.get(savedId)) {
              void vscode.window.showInformationMessage(`nanoTunnel: "${form.name.trim()}" was saved. Reconnect to use the new settings.`);
            }
            break;
          }
        }
      } catch (e) {
        core.log.error("server form", e);
        void vscode.window.showErrorMessage(`nanoTunnel: ${errMsg(e)}`);
      }
    },
    undefined,
    core.context.subscriptions,
  );
  panel.onDidDispose(() => panels.delete(key), undefined, core.context.subscriptions);
}

function html(webview: vscode.Webview, nonce: string): string {
  const csp = [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource}`,
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
body{font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);color:var(--vscode-foreground);padding:12px 20px;max-width:640px}
h2{font-weight:600;margin:0 0 12px}
label{display:block;margin:10px 0 3px;font-weight:600}
.hint{opacity:.75;font-weight:normal;font-size:.92em}
input,select{box-sizing:border-box;width:100%;padding:4px 6px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,transparent);border-radius:2px;font:inherit}
input:focus,select:focus{outline:1px solid var(--vscode-focusBorder)}
input[type=checkbox]{width:auto;margin-right:6px}
.row{display:flex;gap:10px}.row>div{flex:1}.row>div.port{flex:0 0 90px}
.err{color:var(--vscode-errorForeground);font-size:.92em;min-height:0}
button{padding:4px 12px;border:none;border-radius:2px;cursor:pointer;font:inherit;color:var(--vscode-button-foreground);background:var(--vscode-button-background)}
button:hover{background:var(--vscode-button-hoverBackground)}
button.secondary{color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
.actions{margin-top:18px;display:flex;gap:8px}
.inline{display:flex;gap:6px;align-items:center}.inline input,.inline select{flex:1}
textarea{box-sizing:border-box;width:100%;font-family:var(--vscode-editor-font-family);font-size:.9em;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,transparent);resize:none}
.hidden{display:none}
fieldset{border:1px solid var(--vscode-widget-border,#8884);padding:4px 12px 12px;margin-top:12px}
</style></head><body>
<h2 id="title">Server</h2>
<div class="row"><div><label for="name">Name</label><input id="name" maxlength="64"><div class="err" data-for="name"></div></div>
<div><label for="group">Group <span class="hint">(optional)</span></label><input id="group" maxlength="64"><div class="err" data-for="group"></div></div></div>
<div class="row"><div><label for="host">Host</label><input id="host" placeholder="example.com or 10.0.0.5" spellcheck="false"><div class="err" data-for="host"></div></div>
<div class="port"><label for="port">Port</label><input id="port" type="number" min="1" max="65535"><div class="err" data-for="port"></div></div></div>
<label for="user">User</label><input id="user" spellcheck="false" autocomplete="off"><div class="err" data-for="user"></div>
<fieldset><legend>Authentication</legend>
<label for="auth">Method</label>
<select id="auth"><option value="password">Password</option><option value="key">Private key</option><option value="agent">SSH agent</option></select>
<div class="err" data-for="auth"></div>
<div id="pwBox"><label for="password">Password <span class="hint" id="pwHint">(stored in the encrypted vault; leave empty to be asked when connecting)</span></label>
<input id="password" type="password" autocomplete="new-password"><div class="err" data-for="password"></div></div>
<div id="keyBox" class="hidden">
<label for="keySource">Key</label>
<select id="keySource"><option value="vault">Key in the vault</option><option value="path">Key file on this computer</option></select>
<div id="vaultKeyBox"><label for="vaultKeyId">Vault key</label>
<div class="inline"><select id="vaultKeyId"></select><button class="secondary" id="gen" type="button">Generate ed25519</button></div>
<div id="pubBox" class="hidden"><label for="pub">Public key <span class="hint">(add it to ~/.ssh/authorized_keys on the server)</span></label>
<textarea id="pub" rows="3" readonly></textarea><button class="secondary" id="copyPub" type="button">Copy public key</button></div></div>
<div id="pathBox" class="hidden"><label for="keyPath">Key file</label>
<div class="inline"><input id="keyPath" placeholder="~/.ssh/id_ed25519" spellcheck="false"><button class="secondary" id="browse" type="button">Browse…</button></div>
<label for="passphrase">Key passphrase <span class="hint" id="ppHint">(optional; stored in the vault; leave empty to keep / be asked)</span></label>
<input id="passphrase" type="password" autocomplete="new-password"></div>
<div class="err" data-for="key"></div></div>
<div id="agentBox" class="hidden hint">Uses your running SSH agent (SSH_AUTH_SOCK; on Windows the OpenSSH agent or Pageant).</div>
</fieldset>
<label for="jumpVia">Jump host <span class="hint">(optional)</span></label><select id="jumpVia"></select><div class="err" data-for="jumpVia"></div>
<label for="defaultPath">Default folder <span class="hint">(optional, for "Open folder")</span></label><input id="defaultPath" placeholder="/home/me/project" spellcheck="false"><div class="err" data-for="defaultPath"></div>
<label class="inline"><input id="persistTerminals" type="checkbox">Persistent terminals <span class="hint">&nbsp;(nt-keeper, tmux or screen on the server; nothing is installed)</span></label>
<div class="actions"><button id="save" type="button">Save</button><button class="secondary" id="cancel" type="button">Cancel</button></div>
<script nonce="${nonce}">
(function(){
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
let keys = [];
function opt(sel, value, text){ const o=document.createElement('option'); o.value=value; o.textContent=text; sel.appendChild(o); }
function fillKeys(selected){ const s=$('vaultKeyId'); s.textContent=''; opt(s,'',keys.length?'— pick a key —':'— no keys yet: generate one —'); for(const k of keys) opt(s,k.id,k.name); s.value=selected||''; showPub(); }
function showPub(){ const k=keys.find(x=>x.id===$('vaultKeyId').value); $('pubBox').classList.toggle('hidden',!k); $('pub').value=k?k.publicKey:''; }
function sync(){ const a=$('auth').value; $('pwBox').classList.toggle('hidden',a!=='password'); $('keyBox').classList.toggle('hidden',a!=='key'); $('agentBox').classList.toggle('hidden',a!=='agent');
  const src=$('keySource').value; $('vaultKeyBox').classList.toggle('hidden',src!=='vault'); $('pathBox').classList.toggle('hidden',src!=='path'); }
function clearErrors(){ for(const e of document.querySelectorAll('.err')) e.textContent=''; }
window.addEventListener('message', (ev) => { const m=ev.data;
  if(m.type==='init'){ const s=m.server; $('title').textContent=m.isNew?'Add server':'Edit '+s.name;
    $('name').value=s.name||''; $('group').value=s.group||''; $('host').value=s.host||''; $('port').value=s.port||22; $('user').value=s.user||'';
    $('auth').value=s.auth||'password'; keys=m.keys; const kr=s.keyRef||{}; $('keySource').value=kr.path?'path':'vault'; $('keyPath').value=kr.path||''; fillKeys(kr.vaultKeyId);
    const j=$('jumpVia'); j.textContent=''; opt(j,'','— none (direct) —'); for(const x of m.jumps) opt(j,x.id,x.name); j.value=s.jumpVia||'';
    $('defaultPath').value=s.defaultPath||''; $('persistTerminals').checked=!!s.persistTerminals;
    if(m.hasPassword){ $('password').placeholder='•••••• saved — leave empty to keep'; }
    if(m.hasPassphrase){ $('passphrase').placeholder='•••••• saved — leave empty to keep'; }
    sync(); $('name').focus(); }
  else if(m.type==='errors'){ clearErrors(); let first=null; for(const [f,msg] of Object.entries(m.errors)){ const el=document.querySelector('.err[data-for="'+f+'"]'); if(el){ el.textContent=msg; first=first||el; } } if(first) first.scrollIntoView({block:'center'}); }
  else if(m.type==='keyAdded'){ keys.push(m.key); fillKeys(m.key.id); $('gen').disabled=false; }
  else if(m.type==='keyPath'){ $('keyPath').value=m.path; }
});
$('auth').addEventListener('change', sync); $('keySource').addEventListener('change', sync); $('vaultKeyId').addEventListener('change', showPub);
$('gen').addEventListener('click', () => { $('gen').disabled=true; vscode.postMessage({type:'generateKey', name: ($('name').value||'nanotunnel')}); });
$('copyPub').addEventListener('click', () => vscode.postMessage({type:'copy', text: $('pub').value}));
$('browse').addEventListener('click', () => vscode.postMessage({type:'browseKey'}));
$('cancel').addEventListener('click', () => vscode.postMessage({type:'cancel'}));
$('save').addEventListener('click', () => { clearErrors(); vscode.postMessage({type:'save', form:{
  name:$('name').value, host:$('host').value, port:$('port').value, user:$('user').value, group:$('group').value, auth:$('auth').value,
  keySource:$('keySource').value, vaultKeyId:$('vaultKeyId').value, keyPath:$('keyPath').value, password:$('password').value, passphrase:$('passphrase').value,
  jumpVia:$('jumpVia').value, defaultPath:$('defaultPath').value, persistTerminals:$('persistTerminals').checked }}); });
document.addEventListener('keydown', (e) => { if(e.key==='Enter' && e.target.tagName==='INPUT' && e.target.type!=='checkbox'){ $('save').click(); } });
vscode.postMessage({type:'ready'});
})();
</script></body></html>`;
}

export function register(core: Core): void {
  const run = (fn: (arg: unknown) => Promise<void>) => async (arg: unknown) => {
    try {
      await fn(arg);
    } catch (e) {
      core.log.error("server form failed", e);
      void vscode.window.showErrorMessage(`nanoTunnel: ${errMsg(e)}`);
    }
  };
  core.context.subscriptions.push(
    vscode.commands.registerCommand("nanotunnel.server.add", run(() => openForm(core, undefined))),
    vscode.commands.registerCommand(
      "nanotunnel.server.edit",
      run(async (arg) => {
        let id = serverIdOf(arg);
        if (!id) {
          const d = await core.vault.read();
          const pick = await vscode.window.showQuickPick(
            d.servers.map((s) => ({ label: s.name, description: `${s.user}@${s.host}`, id: s.id })),
            { placeHolder: "Edit server…" },
          );
          id = pick?.id;
        }
        if (id) await openForm(core, id);
      }),
    ),
  );
}
