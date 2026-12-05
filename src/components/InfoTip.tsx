import { ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { I } from "../icons";
import "./infotip.css";

const GAP = 6; // between the icon and the bubble
const EDGE = 8; // keep this far from the window edges

type Pos = { left: number; top: number; side: "top" | "bottom" | "left" | "right" };

/**
 * A small (i) icon that shows details in a bubble: on hover, on keyboard focus,
 * or on tap/click (toggles, for touch). Escape closes it. The bubble is rendered
 * in a portal with position: fixed, so a scrolling modal never clips it, and it
 * flips/clamps to stay inside the window.
 *
 * The details are also kept in a visually hidden element that the button points
 * to with aria-describedby, so screen readers get them without opening the bubble.
 */
export function InfoTip({ children, label = "More info", className }: {
  children: ReactNode;
  /** Accessible name of the (i) button. */
  label?: string;
  className?: string;
}) {
  const id = useId();
  const btn = useRef<HTMLButtonElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<Pos | null>(null);
  const leaveTimer = useRef<number | undefined>(undefined);
  const open = hover || focus || pinned;

  const close = useCallback(() => { setHover(false); setFocus(false); setPinned(false); }, []);
  const enter = () => { window.clearTimeout(leaveTimer.current); setHover(true); };
  // A short delay lets the pointer travel from the icon into the bubble.
  const leave = () => { window.clearTimeout(leaveTimer.current); leaveTimer.current = window.setTimeout(() => setHover(false), 120); };
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  const place = useCallback(() => {
    const b = btn.current, t = bubble.current;
    if (!b || !t) return;
    const r = b.getBoundingClientRect();
    const w = t.offsetWidth, h = t.offsetHeight;
    const vw = window.innerWidth, vh = window.innerHeight;
    const clampX = (x: number) => Math.max(EDGE, Math.min(x, vw - w - EDGE));
    const clampY = (y: number) => Math.max(EDGE, Math.min(y, vh - h - EDGE));
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    let p: Pos;
    if (r.top - GAP - h >= EDGE) p = { side: "top", top: r.top - GAP - h, left: clampX(cx - w / 2) };
    else if (r.bottom + GAP + h <= vh - EDGE) p = { side: "bottom", top: r.bottom + GAP, left: clampX(cx - w / 2) };
    else if (r.right + GAP + w <= vw - EDGE) p = { side: "right", left: r.right + GAP, top: clampY(cy - h / 2) };
    else if (r.left - GAP - w >= EDGE) p = { side: "left", left: r.left - GAP - w, top: clampY(cy - h / 2) };
    else p = { side: "bottom", top: clampY(r.bottom + GAP), left: clampX(cx - w / 2) };
    setPos((old) => (old && old.left === p.left && old.top === p.top && old.side === p.side ? old : p));
  }, []);

  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    place();
  }, [open, place, children]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Close only the tip, not the dialog behind it (Modal skips handled events).
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    const onDown = (e: PointerEvent) => {
      const n = e.target as Node;
      if (btn.current?.contains(n) || bubble.current?.contains(n)) return;
      close();
    };
    const onMove = () => place();
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open, close, place]);

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={className ? `infotip ${className}` : "infotip"}
        aria-label={label}
        aria-describedby={id}
        aria-expanded={open}
        onPointerEnter={(e) => e.pointerType === "mouse" && enter()}
        onPointerLeave={(e) => e.pointerType === "mouse" && leave()}
        // Open on keyboard focus only (a mouse click focuses too, and toggles below).
        onFocus={(e) => { try { if (e.currentTarget.matches(":focus-visible")) setFocus(true); } catch { setFocus(true); } }}
        onBlur={() => { setFocus(false); setPinned(false); }}
        // Inside a <label> a click would also toggle its input: keep the click to ourselves.
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setPinned((p) => !p); if (pinned) { setHover(false); setFocus(false); } }}
      >
        <I n="info" />
      </button>
      <span id={id} className="infotip-sr">{children}</span>
      {open && createPortal(
        <div
          ref={bubble}
          className={`infotip-bubble ${pos ? `side-${pos.side}` : ""}`}
          role="tooltip"
          aria-hidden="true"
          style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
          onPointerEnter={(e) => e.pointerType === "mouse" && enter()}
          onPointerLeave={(e) => e.pointerType === "mouse" && leave()}
          // The bubble lives in document.body: keep popups' "click outside closes" handlers away.
          onMouseDown={(e) => e.stopPropagation()}
        >
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}
