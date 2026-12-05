import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { I } from "../../icons";
import { InfoTip } from "../../components/InfoTip";
import { errorText } from "../../api";
import { Container, DfRow, dockerApi, DockerStatus } from "./api";
import { fmtBytes, glyph, isUp } from "./util";
import { ContainersTab } from "./Containers";
import { StatsTab } from "./Stats";
import { ImagesTab } from "./Images";
import { ComposeTab } from "./Compose";
import { VolNetTab } from "./VolNet";
import "./docker.css";
import { copyText } from "../../clipboard";

type Tab = "containers" | "stats" | "images" | "compose" | "volnet";
const TABS: [Tab, string, string][] = [
  ["containers", "Containers", glyph(0xf1b2)],
  ["stats", "Stats", glyph(0xf080)],
  ["images", "Images", glyph(0xf1c5)],
  ["compose", "Compose", glyph(0xf1b3)],
  ["volnet", "Volumes & Networks", glyph(0xf0e8)],
];

/** Docker management for one connected server. Every call is on demand. */
export function DockerView({ serverId }: { serverId: string }) {
  const [status, setStatus] = useState<DockerStatus | null>(null);
  const [tab, setTab] = useState<Tab>("containers");
  const [containers, setContainers] = useState<Container[] | null>(null);
  const [df, setDf] = useState<DfRow[] | null>(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);

  const loadContainers = useCallback(async () => {
    try {
      setContainers(await dockerApi.containers(serverId));
      setErr("");
    } catch (e) {
      setErr(errorText(e));
    }
  }, [serverId]);

  const loadDf = useCallback(async () => {
    try {
      setDf(await dockerApi.df(serverId));
    } catch {
      setDf(null); // `system df --format` is missing on very old docker; chips just show "--"
    }
  }, [serverId]);

  const detect = useCallback(async () => {
    setLoading(true);
    setErr("");
    try {
      const st = await dockerApi.status(serverId);
      setStatus(st);
      // `docker system df` walks every image/layer and can be slow on big hosts: on demand only.
      if (st.state === "ready") await loadContainers();
    } catch (e) {
      setStatus({ state: "error", message: errorText(e) });
    } finally {
      setLoading(false);
    }
  }, [serverId, loadContainers]);

  useEffect(() => {
    setStatus(null);
    setContainers(null);
    setDf(null);
    detect();
  }, [detect]);

  const chips = useMemo(() => {
    const c = containers ?? [];
    const running = c.filter((x) => x.state === "running").length;
    const stopped = c.filter((x) => !isUp(x.state)).length;
    const imgRow = df?.find((r) => r.kind.toLowerCase() === "images");
    const disk = df ? df.reduce((a, r) => a + (r.sizeBytes ?? 0), 0) : null;
    return { running, stopped, total: c.length, images: imgRow?.total ?? null, disk };
  }, [containers, df]);

  if (!status) {
    return (
      <div className="dk-root">
        <div className="empty"><span className="spinner" /> Checking Docker on this server…</div>
      </div>
    );
  }
  if (status.state !== "ready") return <div className="dk-root"><NotReady status={status} retry={detect} busy={loading} /></div>;

  return (
    <div className="dk-root">
      <div className="dk-head">
        <div className="dk-brand">
          <I n="docker" className="dk-whale" />
          <div>
            <b>Docker</b>
            <span className="sub"> {status.server_version} · {status.os}/{status.arch}</span>
          </div>
        </div>
        <div className="dk-chips">
          <span className="dk-chip run"><i />{chips.running}<small>running</small></span>
          <span className="dk-chip exit"><i />{chips.stopped}<small>stopped</small></span>
          <span className="dk-chip img">{glyph(0xf1c5)} {chips.images ?? "--"}<small>images</small></span>
          {chips.disk != null ? (
            <span className="dk-chip disk"><I n="disk" /> {fmtBytes(chips.disk)}<small>disk used</small></span>
          ) : (
            <button className="dk-chip disk" onClick={loadDf} title="Runs `docker system df` once (can be slow on hosts with many images)">
              <I n="disk" /> check<small>disk used</small>
            </button>
          )}
        </div>
      </div>
      <nav className="dk-tabs">
        {TABS.map(([t, label, g]) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
            <span className="nf">{g}</span>
            <span className="dk-tl">{label}</span>
          </button>
        ))}
      </nav>
      {err && <div className="banner error">{err}</div>}
      <div className="dk-body">
        {tab === "containers" && <ContainersTab serverId={serverId} containers={containers} reload={loadContainers} />}
        {tab === "stats" && <StatsTab serverId={serverId} />}
        {tab === "images" && <ImagesTab serverId={serverId} df={df} reloadDf={loadDf} />}
        {tab === "compose" && <ComposeTab serverId={serverId} containers={containers} reload={loadContainers} />}
        {tab === "volnet" && <VolNetTab serverId={serverId} />}
      </div>
    </div>
  );
}

function NotReady({ status, retry, busy }: { status: DockerStatus; retry: () => void; busy: boolean }) {
  let title = "";
  let body: ReactNode = null;
  let tone = "warn";
  switch (status.state) {
    case "not_installed":
      title = "Docker is not installed";
      body = (
        <p className="sub">
          <code>docker</code> was not found on this server.
          <InfoTip label="About installing Docker">nanoTunnel never installs software on your servers; install Docker yourself if you need it.</InfoTip>
        </p>
      );
      tone = "muted";
      break;
    case "permission_denied":
      title = "No permission to use Docker";
      body = (
        <>
          <p className="sub">
            Add your user to the <code>docker</code> group, then reconnect:
            <InfoTip label="About Docker permissions">Your SSH user can't reach the Docker socket. After adding it to the group, disconnect and reconnect so the new group applies.</InfoTip>
          </p>
          <CopyCmd cmd="sudo usermod -aG docker $USER" />
          <p className="sub dk-small">The docker group is equivalent to root on that server.</p>
        </>
      );
      break;
    case "daemon_down":
      title = "Docker daemon is not running";
      body = (
        <>
          <p className="sub">
            Daemon not reachable. On systemd servers:
            <InfoTip label="About the Docker daemon">The Docker client {status.client_version ? `(${status.client_version}) ` : ""}is installed, but the daemon is not reachable.</InfoTip>
          </p>
          <CopyCmd cmd="sudo systemctl start docker" />
          <pre className="dk-pre small">{status.message}</pre>
        </>
      );
      tone = "crit";
      break;
    case "error":
      title = "Could not query Docker";
      body = <pre className="dk-pre small">{status.message}</pre>;
      tone = "crit";
      break;
  }
  return (
    <div className="empty hero dk-notready">
      <I n="docker" className={`dk-whale big ${tone}`} />
      <h1>{title}</h1>
      {body}
      <button onClick={retry} disabled={busy}>{busy ? <span className="spinner" /> : <I n="refresh" />} Check again</button>
    </div>
  );
}

function CopyCmd({ cmd }: { cmd: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="dk-copy">
      <code>{cmd}</code>
      <button
        className="link"
        onClick={() => copyText(cmd).then(() => setDone(true), () => {})}
        title="Copy to clipboard"
      >
        <I n={done ? "check" : "fileText"} /> {done ? "copied" : "copy"}
      </button>
    </div>
  );
}
