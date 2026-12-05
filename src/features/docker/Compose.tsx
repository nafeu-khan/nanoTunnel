import { useMemo, useState } from "react";
import { InfoTip } from "../../components/InfoTip";
import { errorText } from "../../api";
import { CommandOutput, ComposeAction, Container, dockerApi } from "./api";
import { glyph, isUp, OutputModal, stateTone } from "./util";
import { ask } from "../../ask";

interface Project {
  name: string;
  workingDir: string | null;
  configFiles: string[];
  containers: Container[];
}

const ACTIONS: { a: ComposeAction; label: string; glyph: string; danger?: boolean }[] = [
  { a: "up", label: "Up -d", glyph: glyph(0xf04b) },
  { a: "restart", label: "Restart", glyph: glyph(0xf01e) },
  { a: "pull", label: "Pull", glyph: glyph(0xf019) },
  { a: "down", label: "Down", glyph: glyph(0xf04d), danger: true },
];

/** Compose projects, discovered from container labels (no files are read). */
export function ComposeTab({ serverId, containers, reload }: { serverId: string; containers: Container[] | null; reload: () => Promise<void> }) {
  const [run, setRun] = useState<{ title: string; command: string; out: CommandOutput | null } | null>(null);

  const projects = useMemo(() => {
    const map = new Map<string, Project>();
    for (const c of containers ?? []) {
      if (!c.project) continue;
      let p = map.get(c.project);
      if (!p) map.set(c.project, (p = { name: c.project, workingDir: null, configFiles: [], containers: [] }));
      p.containers.push(c);
      p.workingDir ??= c.workingDir;
      for (const f of c.configFiles) if (!p.configFiles.includes(f)) p.configFiles.push(f);
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [containers]);

  const act = async (p: Project, a: ComposeAction) => {
    if (a === "down" && !(await ask(`docker compose down for project "${p.name}"?\n\nThis stops and removes its containers and networks (named volumes are kept).`, { ok: "Down" }))) return;
    const title = `${p.name}: compose ${a}`;
    const command = `docker compose -p ${p.name} ${a === "up" ? "up -d" : a}`;
    setRun({ title, command, out: null });
    try {
      const out = await dockerApi.compose(serverId, p.name, p.workingDir, p.configFiles, a);
      setRun({ title, command, out });
    } catch (e) {
      setRun({ title, command, out: { ok: false, code: null, command, output: errorText(e) } });
    }
    reload();
  };

  if (containers === null) return <div className="empty"><span className="spinner" /> Loading…</div>;
  if (!projects.length)
    return (
      <div className="empty hero">
        <span className="nf dk-whale big muted">{glyph(0xf1b3)}</span>
        <h1>No compose projects</h1>
        <p className="sub">
          Start one with <code>docker compose up -d</code> to see it here.
          <InfoTip label="How projects are found">Projects are found from the <code>com.docker.compose.project</code> label of existing containers.</InfoTip>
        </p>
      </div>
    );

  return (
    <div className="dk-pane dk-compose">
      {projects.map((p) => {
        const up = p.containers.filter((c) => c.state === "running").length;
        const all = p.containers.length;
        const tone = up === all ? "run" : up === 0 ? "exit" : "pause";
        return (
          <section key={p.name} className={`card dk-proj ${tone}`}>
            <header>
              <h3><span className="nf c-cyan">{glyph(0xf1b3)}</span> {p.name}</h3>
              <span className={`dk-badge ${tone}`}>{up}/{all} running</span>
            </header>
            <dl className="dk-kv small">
              <dt>Directory</dt><dd className="mono-wrap">{p.workingDir ?? <span className="muted">unknown</span>}</dd>
              <dt>Files</dt><dd className="mono-wrap">{p.configFiles.length ? p.configFiles.join("\n") : <span className="muted">default</span>}</dd>
            </dl>
            <div className="dk-services">
              {p.containers
                .slice()
                .sort((a, b) => (a.service ?? a.name).localeCompare(b.service ?? b.name))
                .map((c) => (
                  <span key={c.id} className={`dk-svc-chip ${stateTone(c.state)}`} title={`${c.name} · ${c.status}`}>
                    <i className={`dk-dot ${stateTone(c.state)}`} /> {c.service ?? c.name}
                    {!isUp(c.state) && <small> {c.state}</small>}
                  </span>
                ))}
            </div>
            <div className="dk-proj-acts">
              {ACTIONS.map(({ a, label, glyph: g, danger }) => (
                <button key={a} className={danger ? "danger" : a === "up" ? "primary" : ""} disabled={!!run && !run.out} onClick={() => act(p, a)}>
                  <span className="nf">{g}</span> {label}
                </button>
              ))}
            </div>
          </section>
        );
      })}
      {run && <OutputModal title={run.title} command={run.command} out={run.out} onClose={() => setRun(null)} />}
      <p className="sub dk-pad">
        Uses <code>docker compose</code>
        <InfoTip label="How compose is run">Uses <code>docker compose</code>, or <code>docker-compose</code> when the plugin is missing, with the project's directory and files from its labels.</InfoTip>
      </p>
    </div>
  );
}
