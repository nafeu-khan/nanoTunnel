import { open as openDialog, save } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useState } from "react";
import { errorText } from "../../api";
import { ask } from "../../ask";
import { Modal } from "../../components/Dialogs";
import { InfoTip } from "../../components/InfoTip";
import { I } from "../../icons";
import { showMessage } from "../../promptText";
import { useStore } from "../../store";
import { hasTerminal, sendToTerminal } from "../../termBus";
import { Snippet, snippetsApi, useRunDialog, useSnippets } from "./api";
import { fillSnippet } from "./fillVars";
import { parseVars } from "./vars";
import "./snippets.css";

/** Does the snippet apply to this server (no scope = every server)? */
export const inScope = (s: Snippet, serverId?: string | null) => !serverId || !s.servers.length || s.servers.includes(serverId);

/** Types a snippet into the active shell of `serverId`, asking for its variables first. */
export async function typeSnippet(s: Snippet, run: boolean, serverId?: string | null): Promise<void> {
  if (!hasTerminal(serverId)) return showMessage("Open a terminal tab first.");
  const cmd = await fillSnippet(s.command, s.name);
  if (cmd != null) sendToTerminal(cmd, { run, serverId });
}

/** Button for the terminal tab bar: opens the snippet list for this server's shells. */
export function SnippetsButton({ serverId }: { serverId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="tab persist-btn" onClick={() => setOpen(true)} title="Snippets: saved commands to type or run in this shell">
        <I n="fileCode" /> <span className="vl">Snippets</span>
      </button>
      {open && <SnippetsPanel serverId={serverId} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Searchable snippet list with add / edit / delete / import / export. */
export function SnippetsPanel({ serverId, onClose }: { serverId?: string | null; onClose: () => void }) {
  const sn = useSnippets();
  const servers = useStore((s) => s.servers);
  const showRun = useRunDialog((r) => r.show);
  const [q, setQ] = useState("");
  const [others, setOthers] = useState(false);
  const [editing, setEditing] = useState<Snippet | "new" | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  useEffect(() => void sn.load(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return sn.list.filter((s) => {
      if (!others && !inScope(s, serverId)) return false;
      const hay = `${s.name} ${s.command} ${s.description ?? ""} ${s.tags.join(" ")}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [sn.list, q, others, serverId]);
  const hidden = serverId ? sn.list.filter((s) => !inScope(s, serverId)).length : 0;

  const use = async (s: Snippet, run: boolean) => {
    onClose();
    await typeSnippet(s, run, serverId);
  };
  const runOnServers = (s: Snippet) => {
    onClose();
    showRun(s.command, s.servers.length ? s.servers : undefined);
  };
  const del = async (s: Snippet) => {
    if (await ask(`Delete the snippet "${s.name}"?`, { ok: "Delete" })) await sn.remove(s.id).catch((e) => showMessage(errorText(e)));
  };
  const exportAll = async () => {
    const path = await save({ defaultPath: "nanotunnel-snippets.json", title: "Export snippets", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (!path) return;
    try {
      await snippetsApi.writeFile(path, JSON.stringify({ snippets: sn.list }, null, 2));
    } catch (e) {
      showMessage(`Export failed: ${errorText(e)}`);
    }
  };
  const importFile = async () => {
    const path = await openDialog({ title: "Import snippets", multiple: false, filters: [{ name: "JSON", extensions: ["json"] }] });
    if (typeof path !== "string") return;
    try {
      const got = await snippetsApi.importFile(path);
      // Same id or same name + command = already here; everything else is added.
      const have = new Set(sn.list.flatMap((s) => [s.id, `${s.name}\n${s.command}`]));
      const fresh = got.filter((s) => !have.has(s.id) && !have.has(`${s.name}\n${s.command}`))
        .map((s) => ({ ...s, servers: s.servers ?? [], tags: s.tags ?? [] }));
      await sn.set([...sn.list, ...fresh]);
      showMessage(`Imported ${fresh.length} snippet${fresh.length === 1 ? "" : "s"}${got.length > fresh.length ? ` (${got.length - fresh.length} already here)` : ""}.`);
    } catch (e) {
      showMessage(`Import failed: ${errorText(e)}`);
    }
  };

  return (
    <Modal title="Snippets" onClose={onClose} className="snp">
      <div className="snp-bar">
        <input autoFocus className="snp-search" placeholder="Search name, command or tag" value={q} spellCheck={false}
          onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            if (e.key === "Enter" && shown[0]) use(shown[0], false);
          }} />
        <button className="primary" onClick={() => setEditing("new")}><I n="plus" /> Add</button>
        <button onClick={importFile} title="Import snippets from a JSON file"><I n="import" /></button>
        <button onClick={exportAll} title="Export all snippets to a JSON file (backup or another computer)"><I n="save" /></button>
      </div>
      {sn.error && <div className="banner error">{sn.error}</div>}
      <div className="snp-list" onClick={() => setMenu(null)}>
        {shown.map((s) => (
          <div key={s.id} className="snp-item">
            <div className="snp-main" onDoubleClick={() => use(s, false)}>
              <div className="snp-name">{s.name}
                {s.tags.map((t) => <span key={t} className="snp-tag">{t}</span>)}
                {s.servers.length > 0 && <span className="snp-tag scope" title={s.servers.map((id) => servers.find((x) => x.id === id)?.name ?? id).join(", ")}>
                  {s.servers.length} server{s.servers.length > 1 ? "s" : ""}</span>}
              </div>
              <code className="snp-cmd">{s.command}</code>
              {s.description && <div className="snp-desc">{s.description}</div>}
            </div>
            <div className="snp-acts">
              <button onClick={() => use(s, false)} title="Type it into the terminal without pressing Enter">Insert</button>
              <button onClick={() => use(s, true)} title="Type it into the terminal and press Enter">Run</button>
              <span className="snp-more">
                <button onClick={(e) => (e.stopPropagation(), setMenu(menu === s.id ? null : s.id))} title="More"><I n="chevDown" /></button>
                {menu === s.id && (
                  <div className="snp-menu" role="menu">
                    <button onClick={() => runOnServers(s)}><I n="server" /> Run on servers…</button>
                    <button onClick={() => (setMenu(null), setEditing(s))}><I n="pencil" /> Edit</button>
                    <button onClick={() => setEditing({ ...s, id: crypto.randomUUID(), name: `${s.name} (copy)` })}><I n="plus" /> Duplicate</button>
                    <button className="danger" onClick={() => del(s)}><I n="trash" /> Delete</button>
                  </div>
                )}
              </span>
            </div>
          </div>
        ))}
        {!shown.length && <div className="snp-empty">{sn.list.length ? "No snippet matches." : "No snippets yet. Add one."}</div>}
      </div>
      <div className="snp-foot">
        {hidden > 0 && (
          <label className="check"><input type="checkbox" checked={others} onChange={(e) => setOthers(e.target.checked)} />
            Show {hidden} snippet{hidden > 1 ? "s" : ""} meant for other servers</label>
        )}
        <span className="grow" />
        <span className="hint">Local snippets
          <InfoTip label="About snippets">
            Use <code>{"{name}"}</code> or <code>{"{name:default}"}</code> for values to fill in before running. Snippets are stored on this computer only.
          </InfoTip>
        </span>
      </div>
      {editing && (
        <SnippetForm initial={editing === "new" ? undefined : editing} defaultServer={serverId} onClose={() => setEditing(null)}
          onSave={async (s) => {
            try {
              await sn.upsert(s);
              setEditing(null);
            } catch (e) {
              showMessage(errorText(e));
            }
          }} />
      )}
    </Modal>
  );
}

function SnippetForm({ initial, defaultServer, onSave, onClose }: {
  initial?: Snippet; defaultServer?: string | null; onSave: (s: Snippet) => void; onClose: () => void;
}) {
  const servers = useStore((s) => s.servers);
  const [s, setS] = useState<Snippet>(initial ?? { id: crypto.randomUUID(), name: "", command: "", description: "", servers: [], tags: [] });
  const [tags, setTags] = useState(s.tags.join(", "));
  const [scoped, setScoped] = useState(s.servers.length > 0);
  const vars = parseVars(s.command);
  const toggle = (id: string) => setS({ ...s, servers: s.servers.includes(id) ? s.servers.filter((x) => x !== id) : [...s.servers, id] });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    onSave({
      ...s,
      name: s.name.trim() || s.command.trim().split("\n")[0].slice(0, 40),
      description: s.description?.trim() || null,
      tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
      servers: scoped ? s.servers : [],
    });
  };
  return (
    <Modal title={initial ? "Edit snippet" : "New snippet"} onClose={onClose} className="snp-form">
      <form className="form" onSubmit={submit}>
        <label>Name<input autoFocus value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} placeholder="Restart web" /></label>
        <label>Command
          <textarea className="snp-text" rows={4} value={s.command} spellCheck={false} required
            onChange={(e) => setS({ ...s, command: e.target.value })} placeholder="sudo systemctl restart {service:nginx}" />
        </label>
        <p className="hint">{vars.length
          ? <>Asks for: {vars.map((v) => <code key={v.name}>{v.def ? `${v.name} (${v.def})` : v.name}</code>)}</>
          : <>Variables: <code>{"{name}"}</code> or <code>{"{name:default}"}</code>
            <InfoTip label="About variables">You fill in these values before the snippet runs.</InfoTip></>}</p>
        <label>Description<input value={s.description ?? ""} onChange={(e) => setS({ ...s, description: e.target.value })} placeholder="optional" /></label>
        <label>Tags<input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="docker, web (comma separated)" /></label>
        <div className="snp-scope">
          <label className="check"><input type="radio" checked={!scoped} onChange={() => setScoped(false)} /> All servers</label>
          <label className="check"><input type="radio" checked={scoped} onChange={() => {
            setScoped(true);
            if (!s.servers.length && defaultServer) setS({ ...s, servers: [defaultServer] });
          }} /> Only these servers</label>
          {scoped && (
            <div className="snp-servers">
              {servers.map((x) => (
                <label key={x.id} className="check"><input type="checkbox" checked={s.servers.includes(x.id)} onChange={() => toggle(x.id)} /> {x.name}</label>
              ))}
            </div>
          )}
        </div>
        <div className="actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={!s.command.trim() || (scoped && !s.servers.length)}>Save</button>
        </div>
      </form>
    </Modal>
  );
}
