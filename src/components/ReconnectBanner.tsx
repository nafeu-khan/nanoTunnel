import { cancelReconnect } from "../reconnect";
import { useStore } from "../store";

/** Shown while an unexpectedly dropped connection is being re-established (src/reconnect.ts). */
export function ReconnectBanner({ serverId }: { serverId: string }) {
  const live = useStore((s) => s.live[serverId]);
  if (live?.state !== "reconnecting") return null;
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  return (
    <div className="banner warn reconnect-banner">
      <span className="dot reconnecting" />
      <span className="grow">
        {offline
          ? "Connection lost. Waiting for the network…"
          : live.attempt
            ? `Reconnecting… (attempt ${live.attempt})`
            : "Connection lost. Reconnecting…"}
        {live.error && <span className="sub"> · last try: {live.error}</span>}
      </span>
      <button onClick={() => cancelReconnect(serverId)}>Cancel</button>
    </div>
  );
}
