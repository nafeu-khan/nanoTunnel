import { useCallback, useEffect, useMemo, useState } from "react";
import { I } from "../../icons";
import { InfoTip } from "../../components/InfoTip";
import { errorText } from "../../api";
import { CommandOutput, DfRow, dockerApi, Image } from "./api";
import { glyph, Led, OutputModal } from "./util";
import { ask } from "../../ask";

const imageRef = (i: Image) => (i.repository && i.repository !== "<none>" && i.tag && i.tag !== "<none>" ? `${i.repository}:${i.tag}` : i.id.replace(/^sha256:/, ""));

export function ImagesTab({ serverId, df, reloadDf }: { serverId: string; df: DfRow[] | null; reloadDf: () => Promise<void> }) {
  const [images, setImages] = useState<Image[] | null>(null);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [prune, setPrune] = useState<{ out: CommandOutput | null } | null>(null);

  const load = useCallback(async () => {
    try {
      setImages(await dockerApi.images(serverId));
      setErr("");
    } catch (e) {
      setErr(errorText(e));
    }
  }, [serverId]);

  useEffect(() => {
    load();
  }, [load]);

  const remove = async (i: Image) => {
    const ref = imageRef(i);
    if (!(await ask(`Remove image ${ref}?\nDocker refuses if a container still uses it.`, { ok: "Remove" }))) return;
    setBusy(i.id + ref);
    try {
      await dockerApi.removeImage(serverId, ref);
      await Promise.all([load(), reloadDf()]);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const doPrune = async () => {
    if (!(await ask("Remove all dangling (untagged, unused) images?\n\ndocker image prune -f\n\nVolumes are not touched.", { ok: "Prune" }))) return;
    setPrune({ out: null });
    try {
      const out = await dockerApi.pruneImages(serverId);
      setPrune({ out });
    } catch (e) {
      setPrune({ out: { ok: false, code: null, command: "docker image prune -f", output: errorText(e) } });
    }
    load();
    reloadDf();
  };

  const max = useMemo(() => Math.max(1, ...(images ?? []).map((i) => i.sizeBytes ?? 0)), [images]);
  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return (images ?? []).filter((i) => !n || `${i.repository}:${i.tag} ${i.id}`.toLowerCase().includes(n));
  }, [images, q]);

  return (
    <div className="dk-pane">
      <section className="card dk-df">
        <header>
          <h3><I n="disk" /> Disk usage <span className="muted">docker system df</span></h3>
          <button className="danger" onClick={doPrune} title="docker image prune -f (dangling images only)">
            <span className="nf">{glyph(0xf1b8)}</span> Prune unused images
          </button>
        </header>
        {df ? (
          <div className="dk-df-grid">
            {df.map((r) => {
              const recl = Number((r.reclaimable.match(/\((\d+(?:\.\d+)?)%\)/) ?? [])[1] ?? 0);
              return (
                <div key={r.kind} className="dk-df-cell">
                  <span className="lbl">{r.kind}</span>
                  <strong>{r.size}</strong>
                  <span className="sub">{r.active}/{r.total} active · reclaimable {r.reclaimable}</span>
                  <Led pct={recl} segs={20} className="tone-rev" />
                </div>
              );
            })}
          </div>
        ) : (
          <p className="sub">
            Not loaded.
            <InfoTip label="Why disk usage is not loaded"><code>docker system df</code> scans every image and layer, so it only runs when you ask.</InfoTip>{" "}
            <button onClick={reloadDf}><I n="refresh" /> Load disk usage</button>
          </p>
        )}
      </section>

      <div className="dk-bar">
        <input className="dk-search" placeholder="Search images…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button onClick={load}><I n="refresh" /> <span className="dk-tl">Refresh</span></button>
      </div>
      {err && <div className="banner error dk-banner" onClick={() => setErr("")}>{err}</div>}
      {images === null && !err && <div className="empty"><span className="spinner" /> Loading images…</div>}
      {images && (
        <div className="card">
          <div className="dk-scroll">
            <table className="dk-table">
              <thead><tr><th>REPOSITORY</th><th>TAG</th><th>ID</th><th>CREATED</th><th>SIZE</th><th className="r" /></tr></thead>
              <tbody>
                {shown.map((i) => (
                  <tr key={i.id + i.repository + i.tag}>
                    <td className={i.repository === "<none>" ? "muted" : "c-cyan"}>{i.repository}</td>
                    <td className={i.tag === "<none>" ? "muted" : "c-yellow"}>{i.tag}</td>
                    <td className="dk-id">{i.id.replace(/^sha256:/, "").slice(0, 12)}</td>
                    <td className="sub">{i.createdSince}</td>
                    <td className="sizecell">
                      <div className="bar"><div className="fill ok" style={{ width: `${((i.sizeBytes ?? 0) / max) * 100}%` }} /></div>
                      <span>{i.size}</span>
                    </td>
                    <td className="r">
                      <button className="dk-icon danger" title="Remove image" disabled={busy !== null} onClick={() => remove(i)}>
                        {busy === i.id + imageRef(i) ? <span className="spinner" /> : <I n="trash" />}
                      </button>
                    </td>
                  </tr>
                ))}
                {!shown.length && <tr><td colSpan={6} className="muted">No images.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {prune && <OutputModal title="Prune images" command="docker image prune -f" out={prune.out} onClose={() => setPrune(null)} />}
    </div>
  );
}
