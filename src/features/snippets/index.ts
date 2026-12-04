// Snippets (saved commands) and "Run on servers". See README "Snippets".
import { PaletteItem, registerPaletteItems } from "../../components/CommandPalette";
import { useStore } from "../../store";
import { useRunDialog, useSnippets } from "./api";
import { inScope, typeSnippet } from "./SnippetsPanel";

export { useRunDialog, useSnippets } from "./api";
export { RunOnServersHost } from "./RunOnServers";
export { SnippetsButton, SnippetsPanel } from "./SnippetsPanel";

/**
 * Adds the snippets and "Run on servers…" to the command palette. Snippets typed from
 * there go to the selected server's last shown shell. Returns the unregister function.
 */
export function registerSnippetPalette(): () => void {
  useSnippets.getState().load();
  return registerPaletteItems("snippets", () => {
    const sel = useStore.getState().selected;
    const connected = sel && useStore.getState().live[sel]?.state === "connected";
    const items: PaletteItem[] = [{
      id: "run-on-servers", label: "Run on servers…", group: "Snippets", icon: "server",
      keywords: "broadcast many multiple parallel exec", run: () => useRunDialog.getState().show(),
    }];
    if (!connected) return items;
    return [...items, ...useSnippets.getState().list.filter((s) => inScope(s, sel)).map((s) => ({
      id: s.id, label: s.name, group: "Snippets", icon: "fileCode" as const,
      hint: "insert into terminal", keywords: `${s.command} ${s.tags.join(" ")} ${s.description ?? ""}`,
      run: () => (useStore.getState().setView("terminal"), void typeSnippet(s, false, sel)),
    }))];
  });
}
