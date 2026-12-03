import { errorText, ServerProfile } from "../../api";
import { alertsApi, effectiveMode, modeHasServer } from "./api";
import { useAlerts } from "./alertsStore";
import { ask } from "../../ask";

/**
 * Called before a server is removed from nanoTunnel. If on-server alerts are installed there
 * (a cron job + ~/.nanotunnel/alerts/alert.conf holding channel tokens), offer to uninstall them first,
 * because once the profile is gone nanoTunnel can no longer reach them.
 * Resolves false if the user cancels the removal.
 */
export async function cleanupAlertsBeforeRemove(server: ServerProfile, connected: boolean): Promise<boolean> {
  const a = useAlerts.getState();
  const mayHaveServerAlerts = !!a.settings.perServer[server.id]?.installedHash || modeHasServer(effectiveMode(a.settings, server.id));

  if (!connected) {
    if (!mayHaveServerAlerts) return true;
    return ask(
      `${server.name} may still have nanoTunnel on-server alerts installed (cron job + ~/.nanotunnel/alerts/alert.conf with your channel tokens).\n\n` +
        `nanoTunnel is not connected, so it can't remove them. Connect first and uninstall from the Alerts tab, or press OK to remove the server anyway.`,
    );
  }

  let installed = false;
  try {
    installed = (await alertsApi.status(server.id)).installed;
  } catch {
    installed = mayHaveServerAlerts;
  }
  if (!installed) return true;
  if (!(await ask(`Remove the on-server alert job and ~/.nanotunnel/alerts/ (with your channel tokens) from ${server.name} first?\n\nCancel keeps them on the server.`, { ok: "Remove" })))
    return true;
  try {
    await alertsApi.uninstall(server.id);
  } catch (e) {
    return ask(`Could not uninstall the alerts: ${errorText(e)}\n\nRemove the server from nanoTunnel anyway?`);
  }
  return true;
}
