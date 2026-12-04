import { getCurrentWebview } from "@tauri-apps/api/webview";
import { RefObject, useEffect, useRef, useState } from "react";

/**
 * Local files dropped onto `target`. Uses Tauri's webview drag-drop event, not HTML5
 * drop: only the native event gives real file paths (which the upload command needs),
 * and with Tauri's drag-drop handling on, HTML5 drop events carry no files anyway.
 * The event is window-wide, so the drop position decides which element gets it.
 * Returns true while files are dragged over `target` (for a drop highlight).
 */
export function useFileDrop(target: RefObject<HTMLElement>, active: boolean, onDrop: (paths: string[]) => void): boolean {
  const [over, setOver] = useState(false);
  const cb = useRef(onDrop);
  cb.current = onDrop;
  useEffect(() => {
    if (!active) return setOver(false);
    // Event positions are physical pixels relative to the webview.
    const inside = (p: { x: number; y: number }) => {
      const r = target.current?.getBoundingClientRect();
      if (!r || !r.width) return false;
      const x = p.x / devicePixelRatio, y = p.y / devicePixelRatio;
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };
    let un: (() => void) | undefined;
    let gone = false;
    try {
      getCurrentWebview()
        .onDragDropEvent(({ payload: p }) => {
          if (p.type === "enter" || p.type === "over") setOver(inside(p.position));
          else if (p.type === "leave") setOver(false);
          else if (p.type === "drop") {
            setOver(false);
            if (inside(p.position) && p.paths.length) cb.current(p.paths);
          }
        })
        .then((f) => (gone ? f() : (un = f)), () => {});
    } catch {
      // Not inside Tauri (browser build): no drag-and-drop upload.
    }
    return () => {
      gone = true;
      un?.();
    };
  }, [active, target]);
  return over;
}
