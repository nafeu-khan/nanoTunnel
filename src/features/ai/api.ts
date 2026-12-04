// AI helper: IPC wrappers and small shared state. The HTTP calls and the API key
// live in Rust (src-tauri/src/ai.rs); the key never comes back to the webview.
import { Channel, invoke } from "@tauri-apps/api/core";
import type { Terminal } from "@xterm/xterm";
import { MutableRefObject, useEffect, useRef } from "react";
import { create } from "zustand";

export type AiErrorKind = "noKey" | "invalidKey" | "rateLimit" | "overloaded" | "offline" | "badRequest" | "other";
export type AiEvent =
  | { type: "start"; userText: string; redacted: number; model: string }
  | { type: "text"; text: string }
  | { type: "done"; stopReason: string | null }
  | { type: "error"; kind: AiErrorKind; message: string };
export type Turn = { role: "user" | "assistant"; text: string };
export type AiRequest = { model: string; os: string | null; context: string | null; question: string; history: Turn[] };

export const aiApi = {
  /** True when a key is saved, i.e. the helper is on. */
  keyStatus: () => invoke<boolean>("ai_key_status"),
  /** Checks the key with Anthropic, then stores it in the OS keychain. */
  setKey: (key: string) => invoke<void>("ai_key_set", { key }),
  deleteKey: () => invoke<void>("ai_key_delete"),
  redact: (text: string) => invoke<{ text: string; count: number }>("ai_redact", { text }),
  ask: (req: AiRequest, onEvent: Channel<AiEvent>) => invoke<number>("ai_ask", { req, onEvent }),
  cancel: (id: number) => invoke<void>("ai_cancel", { id }),
};

// ------------------------------------------------------------------ settings

export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const MODELS: [string, string][] = [
  ["claude-sonnet-5-5", "Claude Sonnet 5.5 (default: fast, good value)"],
  ["claude-opus-5-5", "Claude Opus 5.5 (most capable, slower, costs more)"],
  ["claude-haiku-5-5", "Claude Haiku 5.5 (fastest, cheapest)"],
];
const MODEL_KEY = "nanotunnel.ai.model";

interface AiPrefs {
  model: string;
  /** null = not checked yet. */
  enabled: boolean | null;
  setModel: (m: string) => void;
  refresh: () => Promise<void>;
}

export const useAiPrefs = create<AiPrefs>((set) => ({
  model: (() => {
    try {
      return localStorage.getItem(MODEL_KEY) || DEFAULT_MODEL;
    } catch {
      return DEFAULT_MODEL;
    }
  })(),
  enabled: null,
  setModel: (model) => {
    set({ model });
    try {
      localStorage.setItem(MODEL_KEY, model);
    } catch {
      /* kept for this run only */
    }
  },
  refresh: async () => set({ enabled: await aiApi.keyStatus().catch(() => false) }),
}));

// -------------------------------------------------------------- the drawer

interface AiPanelState {
  open: boolean;
  serverId: string | null;
  /** Text to explain (selection or recent output); the user can edit it before sending. */
  context: string;
  question: string;
  /** Bumped on every openAi() so the panel can focus / re-redact. */
  rev: number;
  show: (o: { serverId: string | null; context?: string; question?: string }) => void;
  set: (p: Partial<Pick<AiPanelState, "context" | "question">>) => void;
  close: () => void;
}

export const useAiPanel = create<AiPanelState>((set) => ({
  open: false,
  serverId: null,
  context: "",
  question: "",
  rev: 0,
  show: (o) => set((s) => ({
    open: true,
    serverId: o.serverId,
    context: o.context ?? s.context,
    question: o.question ?? "",
    rev: s.rev + 1,
  })),
  set: (p) => set(p),
  close: () => set({ open: false }),
}));

/** Opens the AI drawer. Nothing is sent until the user presses Send. */
export const openAi = (o: { serverId: string | null; context?: string; question?: string }) => useAiPanel.getState().show(o);

// ------------------------------------------------- OS name (no server calls)

/** OS names the app already read (System view inventory). Never fetched just for AI. */
const osNames = new Map<string, string>();
export function rememberOs(serverId: string, os: { prettyName: string | null; name: string | null; versionId: string | null }, arch?: string | null) {
  const n = os.prettyName || [os.name, os.versionId].filter(Boolean).join(" ");
  if (n) osNames.set(serverId, arch ? `${n} (${arch})` : n);
}
export const osOf = (serverId: string | null) => (serverId ? osNames.get(serverId) ?? null : null);

// ------------------------------------------------ reading terminal output

type Reader = (lines: number) => string;
const readers = new Map<string, Reader>();

/** Last `lines` lines of a terminal (wrapped rows joined), trailing blank lines dropped. */
export function lastLines(term: Terminal, lines = 100): string {
  const b = term.buffer.active;
  const out: string[] = [];
  const end = b.baseY + b.cursorY;
  for (let i = 0; i <= end && i < b.length; i++) {
    const line = b.getLine(i);
    if (!line) continue;
    const t = line.translateToString(true);
    if (line.isWrapped && out.length) out[out.length - 1] += t;
    else out.push(t);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.slice(-lines).join("\n");
}

/** Used by TerminalView: lets "Ask AI" attach the output of the tab shown last on a server. */
export function useAiTermReader(serverId: string, visible: boolean, termRef: MutableRefObject<Terminal | null>) {
  // Stays registered while hidden (like termBus), so the last shown tab still counts
  // when the user is on another view; removed when the tab closes.
  const reader = useRef<Reader>((n) => (termRef.current ? lastLines(termRef.current, n) : ""));
  useEffect(() => void (visible && readers.set(serverId, reader.current)), [visible, serverId]);
  useEffect(() => () => void (readers.get(serverId) === reader.current && readers.delete(serverId)), [serverId]);
}

/** Recent output of the server's last shown shell, or null when none is open. */
export const readTerminal = (serverId: string | null, lines = 100) => {
  const r = serverId ? readers.get(serverId) : undefined;
  return r ? r(lines) : null;
};
