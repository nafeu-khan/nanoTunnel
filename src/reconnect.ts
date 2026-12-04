// Auto-reconnect. The Rust side emits "ssh-dropped" when an established connection ends
// without the user asking (src-tauri/src/conn.rs). We then retry with backoff, using only
// credentials that need no prompt: the SSH agent, the keychain, an unencrypted key file, or
// the login that worked earlier in this run. Retries are paused while offline and happen at
// once when the network comes back or the computer wakes up. Each attempt is one ordinary
// SSH login, so a dead server costs at most ~13 logins over ~10 minutes.
import { listen } from "@tauri-apps/api/event";
import { api, Auth, authFor, ServerProfile } from "./api";
import { rememberedAuth } from "./connAuto";
import { usePrefs } from "./settings";
import { useStore } from "./store";

/** Seconds to wait before attempt 1, 2, 3, …; the last value repeats. */
const DELAYS = [2, 5, 10, 30, 60];
/** Stop once this much waiting (online time only) has been spent. */
const BUDGET_SECS = 10 * 60;
/** A hidden window that comes back after this long probably slept: retry right away. */
const WAKE_GAP_MS = 60_000;

/** Wakes a server's pending wait early (online again, wake from sleep, jump server back, cancel). */
const kicks = new Map<string, () => void>();
const kickAll = () => kicks.forEach((k) => k());

const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** Resolves after `secs`, or early when kicked. While offline it waits for "online" only. */
function pause(id: string, secs: number): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => (clearTimeout(timer), kicks.delete(id), resolve());
    kicks.set(id, done);
    if (!isOffline()) timer = setTimeout(done, secs * 1000);
  });
}

const reconnecting = (id: string) => useStore.getState().live[id]?.state === "reconnecting";

/** Credentials that need nobody at the keyboard, or null if there are none. */
async function silentAuth(s: ServerProfile): Promise<Auth | null> {
  if (s.useAgent) return { kind: "agent" };
  const saved = await api.getSecret(s.id).catch(() => null);
  if (saved !== null) return authFor(s, saved);
  const mem = rememberedAuth(s.id);
  if (mem) return mem;
  // A key file without a passphrase needs no secret at all.
  if (s.keyPath) return { kind: "key_file", path: s.keyPath, passphrase: null };
  return null;
}

/** Errors where trying again cannot help (and could lock the account). */
const fatal = (e: string) => /auth|permission denied|host key|not trusted/i.test(e);

async function run(id: string) {
  const st = useStore.getState;
  let attempt = 0;
  let waited = 0;
  while (reconnecting(id)) {
    const delay = DELAYS[Math.min(attempt, DELAYS.length - 1)];
    if (waited >= BUDGET_SECS) {
      st().fail(id, "Connection lost. Gave up reconnecting after 10 minutes; press Connect to try again.");
      return;
    }
    const t0 = Date.now();
    await pause(id, delay);
    waited += Math.min(delay, (Date.now() - t0) / 1000);
    if (!reconnecting(id)) return;
    if (isOffline()) continue; // woke up but still offline: keep waiting, no attempt used

    const s = st().servers.find((x) => x.id === id);
    if (!s) return;
    // Behind a jump server that is itself still reconnecting: wait for it.
    if (s.jumpVia && st().live[s.jumpVia]?.state !== "connected") {
      if (st().live[s.jumpVia]?.state !== "reconnecting") {
        st().fail(id, "Connection lost, and its jump server is not connected.");
        return;
      }
      continue;
    }
    const auth = await silentAuth(s);
    if (!auth) {
      st().fail(id, "Connection lost. Press Connect to log in again (no saved password to reconnect with).");
      return;
    }
    attempt++;
    useStore.setState((x) => ({ live: { ...x.live, [id]: { ...x.live[id], attempt } } }));
    if (await st().connect(s, auth)) {
      // Servers reached through this one can try right away.
      for (const d of st().servers) if (d.jumpVia === id) kicks.get(d.id)?.();
      return;
    }
    const err = st().live[id]?.error ?? "";
    if (reconnecting(id) && fatal(err)) {
      st().fail(id, `Connection lost and logging in again failed: ${err}`);
      return;
    }
  }
}

/** Stops retrying and leaves the server disconnected. */
export function cancelReconnect(id: string) {
  void useStore.getState().disconnect(id);
  kicks.get(id)?.();
}

/** Call once at startup. Returns a cleanup function. */
export function startReconnector(): () => void {
  const onDrop = (id: string) => {
    const live = useStore.getState().live[id];
    if (live?.state !== "connected") return; // user disconnect, or already handled
    if (!usePrefs.getState().autoReconnect) {
      useStore.getState().fail(id, "Connection lost.");
      return;
    }
    useStore.setState((x) => ({ live: { ...x.live, [id]: { ...x.live[id], state: "reconnecting", attempt: 0, error: undefined } } }));
    void run(id);
  };
  const un = listen<string>("ssh-dropped", (e) => onDrop(e.payload));

  const onOnline = () => kickAll();
  // Kick paused waits as soon as we go offline too: they then wait for "online" without a timer.
  const onOffline = () => kickAll();
  let hiddenAt = 0;
  const onVisibility = () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > WAKE_GAP_MS) kickAll();
  };
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    un.then((f) => f());
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
