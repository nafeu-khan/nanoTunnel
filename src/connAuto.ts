// What happens right after a (re)connect, kept out of store.ts so reconnect.ts can share it.
import { api, Auth, ServerProfile } from "./api";

/**
 * The login that worked last, per server, for this app run only (memory, never written
 * anywhere). Lets an automatic reconnect log in again without asking when the secret was
 * not saved in the keychain.
 */
const lastAuth = new Map<string, Auth>();
export const rememberAuth = (id: string, auth: Auth) => lastAuth.set(id, auth);
export const rememberedAuth = (id: string) => lastAuth.get(id);

/** Starts the saved tunnels marked "start on connect". Failures only go to the console:
 *  the Tunnels tab shows which ones are not running. */
export function startAutoTunnels(s: ServerProfile) {
  for (const spec of s.tunnels ?? [])
    if (spec.autoStart) api.startTunnel(s.id, spec).catch((e) => console.warn("auto-start tunnel", spec, e));
}
