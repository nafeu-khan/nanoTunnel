// Lets other parts of the UI (snippets, the command palette) type into a shell tab.
// Each server remembers the tab the user looked at last; that one receives the text.
import type { Terminal } from "@xterm/xterm";
import { MutableRefObject, useEffect, useRef } from "react";
import { api } from "./api";

type Writer = (text: string, run: boolean) => boolean;

const writers = new Map<string, Writer>();
let lastServer: string | null = null;

/**
 * Types `text` into the active tab of `serverId` (or of the server whose terminal was
 * shown last). With `run` an Enter follows. Returns false when no shell is open there.
 */
export function sendToTerminal(text: string, opts: { run?: boolean; serverId?: string | null } = {}): boolean {
  const id = opts.serverId ?? lastServer;
  const w = id ? writers.get(id) : undefined;
  return w ? w(text, !!opts.run) : false;
}

export function hasTerminal(serverId?: string | null): boolean {
  const id = serverId ?? lastServer;
  return !!id && writers.has(id);
}

/** Used by TerminalView: registers the tab as its server's target while it is shown. */
export function useTermBus(
  serverId: string,
  visible: boolean,
  termRef: MutableRefObject<Terminal | null>,
  idRef: MutableRefObject<number | null>,
) {
  const writer = useRef<Writer>((text, run) => {
    const term = termRef.current;
    const id = idRef.current;
    if (!term || id == null) return false;
    // One write, so the Enter can never overtake the text. Lines are sent as a paste
    // (bracketed when the shell asked for it) so a multi-line snippet lands as one
    // edit, and only the final Enter runs it.
    let body = text.replace(/\r?\n$/, "").replace(/\r?\n/g, "\r");
    if (term.modes.bracketedPasteMode) body = `\x1b[200~${body}\x1b[201~`;
    api.writeTerminal(id, run ? body + "\r" : body);
    term.focus();
    return true;
  });
  useEffect(() => {
    if (!visible) return;
    writers.set(serverId, writer.current);
    lastServer = serverId;
  }, [visible, serverId]);
  useEffect(() => () => {
    if (writers.get(serverId) === writer.current) writers.delete(serverId);
  }, [serverId]);
}
