// Redacting logger on an OutputChannel "nanoTunnel". Never logs secrets (DESIGN.md rule 4).
import * as vscode from "vscode";
import type { Logger } from "./types";

const RULES: [RegExp, string][] = [
  // PEM / OpenSSH private key blocks (and any other PEM block).
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(-----END [A-Z0-9 ]+-----|$)/g, "[REDACTED PEM]"],
  // key=value / key: value for sensitive names (quoted or not).
  [
    /\b(password|passwd|pass|passphrase|secret|token|privateKey|private_key|apikey|api_key)(\s*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}&]+)/gi,
    "$1$2[REDACTED]",
  ],
  // Public/private key blobs: "ssh-ed25519 AAAA..." etc.
  [/\b((?:ssh|ecdsa|sk)-[a-z0-9@.-]+)\s+AAAA[A-Za-z0-9+/=]{20,}/g, "$1 [REDACTED KEY]"],
  // Any other long base64 blob (keys, ciphertexts).
  [/[A-Za-z0-9+/]{60,}={0,2}/g, "[REDACTED BLOB]"],
];

export function redact(s: string): string {
  let out = s;
  for (const [re, rep] of RULES) out = out.replace(re, rep);
  return out;
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** Logger over any line sink (testable without vscode). */
export function makeLogger(sink: (line: string) => void): Logger {
  const w = (lvl: string, msg: string) => sink(`${new Date().toISOString()} [${lvl}] ${redact(msg)}`);
  return {
    info: (m) => w("info", m),
    warn: (m) => w("warn", m),
    error: (m, e) => w("error", e === undefined ? m : `${m}: ${errText(e)}`),
  };
}

export function createLogger(context: vscode.ExtensionContext): Logger {
  const ch = vscode.window.createOutputChannel("nanoTunnel");
  context.subscriptions.push(ch);
  return makeLogger((l) => ch.appendLine(l));
}
