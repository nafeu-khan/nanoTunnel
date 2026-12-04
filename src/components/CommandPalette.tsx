import { useEffect, useMemo, useRef, useState } from "react";
import { endpointLabel, isTermOnly, type ServerProfile } from "../api";
import { I, IconName } from "../icons";
import { useStore, View } from "../store";
import "../polish.css";

/**
 * Command palette (Ctrl+K, Cmd+K on macOS): a fuzzy list of servers, views of the
 * current server and actions. Inside a terminal plain Ctrl+K stays the shell's
 * kill-line; there Ctrl+Shift+K opens the palette (it works everywhere).
 *
 * Other features add entries with registerPaletteItems(), e.g.
 *   useEffect(() => registerPaletteItems("snippets", () => snippets.map(...)), [snippets]);
 * A provider function is called each time the palette opens, so it can read current state.
 */
export interface PaletteItem {
  /** Unique within its source. */
  id: string;
  label: string;
  /** Section heading, e.g. "Snippets". */
  group?: string;
  /** Short grey text on the right (host, shortcut, …). */
  hint?: string;
  /** Extra words that match but are not shown. */
  keywords?: string;
  icon?: IconName;
  run: () => void;
}
type Provider = PaletteItem[] | (() => PaletteItem[]);

const sources = new Map<string, Provider>();

/** Adds (or replaces) the entries of `source`. Returns a function that removes them. */
export function registerPaletteItems(source: string, items: Provider): () => void {
  sources.set(source, items);
  return () => {
    if (sources.get(source) === items) sources.delete(source);
  };
}

const VIEWS: [View, string, IconName][] = [
  ["terminal", "Terminal", "terminal"], ["dashboard", "Dashboard", "dashboard"], ["system", "System", "linux"],
  ["docker", "Docker", "docker"], ["logs", "Logs", "fileText"], ["cron", "Cron", "clock"],
  ["files", "Files", "folder"], ["tunnels", "Tunnels", "tunnel"], ["alerts", "Alerts", "bell"],
];

/**
 * Fuzzy score: every query character must appear in order. Matches at word starts and
 * runs of consecutive characters score higher; null = no match.
 */
function score(text: string, q: string): number | null {
  if (!q) return 0;
  const t = text.toLowerCase();
  let s = 0, ti = 0, run = 0;
  for (const c of q) {
    const i = t.indexOf(c, ti);
    if (i < 0) return null;
    run = i === ti ? run + 1 : 0;
    s += 1 + run * 2 + (i === 0 || /[\s\-_/.@:]/.test(t[i - 1]) ? 3 : 0) - Math.min(i - ti, 5) * 0.2;
    ti = i + 1;
  }
  return s;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export function CommandPalette({ onConnect, onSettings, onAddServer }: {
  onConnect: (s: ServerProfile) => void; onSettings: () => void; onAddServer: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** Where focus was before opening (e.g. a terminal), so closing returns there. */
  const prevFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "KeyK" || e.altKey) return;
      const inTerm = !!(document.activeElement as HTMLElement | null)?.closest?.(".xterm");
      const hit = isMac
        ? e.metaKey && !e.ctrlKey
        : e.ctrlKey && !e.metaKey && (e.shiftKey || !inTerm);
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen((o) => {
        if (!o) prevFocus.current = document.activeElement as HTMLElement | null;
        return !o;
      });
    };
    // Capture phase: runs before xterm's own key handling.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    if (open) (setQ(""), setActive(0), requestAnimationFrame(() => input.current?.focus()));
  }, [open]);

  const items = useMemo(() => {
    if (!open) return [];
    const st = useStore.getState();
    const out: PaletteItem[] = [];
    const cur = st.servers.find((s) => s.id === st.selected);
    if (cur && st.live[cur.id]?.state === "connected" && !isTermOnly(cur)) // telnet/serial: terminal only
      for (const [v, label, icon] of VIEWS)
        out.push({ id: `view:${v}`, group: cur.name, label, icon, hint: st.view === v ? "current" : undefined, keywords: "view go", run: () => st.setView(v) });
    for (const s of st.servers) {
      const state = st.live[s.id]?.state;
      out.push({
        id: `server:${s.id}`, group: "Servers", label: s.name, icon: "server",
        hint: state === "connected" ? "connected" : endpointLabel(s),
        keywords: `${s.host} ${s.user} ${s.group ?? ""} switch connect`,
        run: () => {
          useStore.getState().select(s.id);
          const now = useStore.getState().live[s.id]?.state;
          if (now !== "connected" && now !== "connecting") onConnect(s);
        },
      });
    }
    for (const [src, p] of sources) {
      try {
        for (const it of typeof p === "function" ? p() : p) out.push({ ...it, id: `${src}:${it.id}` });
      } catch (e) {
        console.error(`palette source ${src}`, e);
      }
    }
    out.push(
      { id: "app:settings", group: "Actions", label: "Settings", icon: "cog", keywords: "preferences theme font", run: onSettings },
      { id: "app:add-server", group: "Actions", label: "Add server", icon: "plus", keywords: "new host", run: onAddServer },
    );
    return out;
  }, [open, onConnect, onSettings, onAddServer]);

  const shown = useMemo(() => {
    const query = q.trim().toLowerCase().replace(/\s+/g, " ");
    if (!query) {
      // Keep each group together even when several sources add to the same one.
      const order = new Map<string | undefined, number>();
      items.forEach((it) => order.has(it.group) || order.set(it.group, order.size));
      return items.map((it, i) => ({ it, i })).sort((a, b) => order.get(a.it.group)! - order.get(b.it.group)! || a.i - b.i).map((x) => x.it);
    }
    return items
      .map((it, i) => {
        const main = score(it.label, query);
        const extra = score(`${it.group ?? ""} ${it.label} ${it.hint ?? ""} ${it.keywords ?? ""}`, query);
        const s = main != null ? main + 5 : extra;
        return s == null ? null : { it, s, i };
      })
      .filter((x): x is { it: PaletteItem; s: number; i: number } => !!x)
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .map((x) => x.it);
  }, [items, q]);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>("[data-active]")?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) prevFocus.current?.focus?.();
  };
  const run = (it: PaletteItem | undefined) => {
    if (!it) return;
    close(false);
    // After the palette is gone, so the action can move focus (new tab, dialogs).
    setTimeout(() => it.run());
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const n = shown.length;
    if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) (e.preventDefault(), setActive((a) => (n ? (a + 1) % n : 0)));
    else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) (e.preventDefault(), setActive((a) => (n ? (a - 1 + n) % n : 0)));
    else if (e.key === "PageDown") (e.preventDefault(), setActive((a) => Math.min(n - 1, a + 8)));
    else if (e.key === "PageUp") (e.preventDefault(), setActive((a) => Math.max(0, a - 8)));
    else if (e.key === "Enter") (e.preventDefault(), run(shown[active]));
    else if (e.key === "Escape") (e.preventDefault(), close());
  };

  // Group headings only when the list is not filtered (a ranked list reads better flat).
  const grouped = !q.trim();
  return (
    <div className="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="palette" role="dialog" aria-label="Command palette">
        <input
          ref={input}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Go to a server, view or action…"
          spellCheck={false}
          autoComplete="off"
          role="combobox"
          aria-expanded
          aria-controls="palette-list"
        />
        <div className="palette-list" id="palette-list" ref={list} role="listbox">
          {shown.map((it, i) => (
            <div key={it.id} role="option" aria-selected={i === active}>
              {grouped && it.group && it.group !== shown[i - 1]?.group && <div className="palette-group">{it.group}</div>}
              <button
                data-active={i === active || undefined}
                className={i === active ? "active" : ""}
                onMouseMove={() => i !== active && setActive(i)}
                onClick={() => run(it)}
              >
                {it.icon ? <I n={it.icon} /> : <span className="nf" />}
                <span className="label">{it.label}</span>
                {!grouped && it.group && <span className="hint">{it.group}</span>}
                {it.hint && <span className="hint">{it.hint}</span>}
              </button>
            </div>
          ))}
          {!shown.length && <div className="palette-empty">Nothing matches.</div>}
        </div>
        <div className="palette-foot">↑↓ move · Enter run · Esc close</div>
      </div>
    </div>
  );
}
