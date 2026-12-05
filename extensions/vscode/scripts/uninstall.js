// vscode:uninstall hook (runs in plain Node after the extension is uninstalled, without the
// VS Code API). Undoes the Remote-SSH hand-off wiring of remoteSsh.ts:
// - "remote.SSH.configFile" pointing at nanoTunnel's file -> the saved previous value (or removed);
// - the one `Include ".../nanotunnel.nanotunnel-vscode/remote-ssh/ssh_config"` line in ~/.ssh/config.
// Best effort and conservative: it only touches values that point into our own storage folder.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXT_ID = "nanotunnel.nanotunnel-vscode";
const MARK = `${EXT_ID}/remote-ssh/`;
const norm = (p) => p.replace(/\\/g, "/");

function userDirs() {
  const home = os.homedir();
  const products = ["Code", "Code - Insiders", "VSCodium", "Cursor", "Code - OSS", "Windsurf"];
  let base;
  if (process.platform === "win32") base = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  else if (process.platform === "darwin") base = path.join(home, "Library", "Application Support");
  else base = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  return products.map((p) => path.join(base, p, "User"));
}

function jsonString(v) {
  return JSON.stringify(v);
}

function fixSettings(userDir) {
  const file = path.join(userDir, "settings.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  const re = /("remote\.SSH\.configFile"\s*:\s*)"((?:[^"\\]|\\.)*)"(\s*,)?/;
  const m = re.exec(text);
  if (!m) return;
  let value;
  try {
    value = JSON.parse(`"${m[2]}"`);
  } catch {
    return;
  }
  if (!norm(value).includes(MARK)) return;
  let previous = null;
  try {
    const prev = JSON.parse(fs.readFileSync(path.join(userDir, "globalStorage", EXT_ID, "remote-ssh", "previous.json"), "utf8"));
    if (prev && prev.mode === "configFile" && typeof prev.configFile === "string" && prev.configFile) previous = prev.configFile;
  } catch {
    /* no saved value: remove the setting */
  }
  const replaced = previous !== null ? `${m[1]}${jsonString(previous)}${m[3] || ""}` : "";
  const out = text.slice(0, m.index) + replaced + text.slice(m.index + m[0].length);
  fs.writeFileSync(file, out);
}

function fixSshConfig() {
  const file = path.join(os.homedir(), ".ssh", "config");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  const lines = text.split(/\r?\n/);
  const keep = lines.filter((l) => !(/^\s*Include\s+"/i.test(l) && norm(l).includes(`${MARK}ssh_config`)));
  if (keep.length === lines.length) return;
  fs.writeFileSync(file, keep.join(text.includes("\r\n") ? "\r\n" : "\n"));
}

for (const d of userDirs()) {
  try {
    fixSettings(d);
  } catch {
    /* best effort */
  }
}
try {
  fixSshConfig();
} catch {
  /* best effort */
}
