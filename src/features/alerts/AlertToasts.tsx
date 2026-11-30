import { useEffect } from "react";
import { Toast, useAlerts } from "./alertsStore";
import { G } from "./parts";
import "./alerts.css";

const LIFE: Record<Toast["severity"], number> = { crit: 12_000, warn: 9_000, ok: 6_000, info: 5_000 };
const ICON: Record<Toast["severity"], string> = { crit: G.warn, warn: G.warn, ok: G.ok, info: G.bell };

function ToastItem({ t }: { t: Toast }) {
  const dismiss = useAlerts((s) => s.dismissToast);
  useEffect(() => {
    const id = setTimeout(() => dismiss(t.id), LIFE[t.severity]);
    return () => clearTimeout(id);
  }, [t.id, t.severity, dismiss]);
  return (
    <div className={`al-toast ${t.severity}`} role="status" onClick={() => dismiss(t.id)} style={{ "--life": `${LIFE[t.severity]}ms` } as React.CSSProperties}>
      <span className="nf al-toast-ic">{ICON[t.severity]}</span>
      <div className="al-toast-txt">
        <b>{t.title}</b>
        <span>{t.body}</span>
      </div>
      <i className="al-toast-bar" />
    </div>
  );
}

/** Stacked alert toasts, bottom-right. Render once at the app root. */
export function AlertToasts() {
  const toasts = useAlerts((s) => s.toasts);
  if (!toasts.length) return null;
  return (
    <div className="al-toasts" aria-live="polite">
      {toasts.map((t) => (
        <ToastItem key={t.id} t={t} />
      ))}
    </div>
  );
}
