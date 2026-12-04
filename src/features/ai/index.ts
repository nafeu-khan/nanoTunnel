// AI helper (Claude API, user's own key). See README "AI helper".
import { registerPaletteItems } from "../../components/CommandPalette";
import { useStore } from "../../store";
import { openAi } from "./api";

export { openAi, rememberOs, useAiTermReader, lastLines } from "./api";
export { AiPanel, AiSettingsSection, AskAiButton } from "./AiPanel";

/** Adds "Ask AI…" to the command palette. Returns the unregister function. */
export function registerAiPalette(): () => void {
  return registerPaletteItems("ai", () => [{
    id: "ask-ai", label: "Ask AI…", group: "Actions", icon: "bolt",
    keywords: "claude assistant help explain command question",
    run: () => openAi({ serverId: useStore.getState().selected }),
  }]);
}
