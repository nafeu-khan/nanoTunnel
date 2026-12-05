import { useCallback, useEffect, useMemo, useState } from "react";
import { errorText, ServerProfile } from "../../api";
import { useStore } from "../../store";
import { InfoTip } from "../../components/InfoTip";
import {
  alertsApi,
  AlertStatus,
  buildServerConfig,
  configHash,
  effectiveMode,
  effectiveRules,
  hasChannel,
  HistoryEvent,
  modeHasApp,
  modeHasServer,
  ruleLabel,
  RuleKey,
  serverInterval,
  TestResult,
} from "./api";
import { useAlerts } from "./alertsStore";
import { AlertsSettings } from "./AlertsSettings";
import { G, HistoryList, Led, MODE_LABEL, ModeSwitch, RulesTable } from "./parts";
import "./alerts.css";
import { ask } from "../../ask";

const ago = (sec: number) => {
  const d = Math.max(0, Math.round(Date.now() / 1000 - sec));
  return d < 90 ? `${d}s ago` : d < 5400 ? `${Math.round(d / 60)} min ago` : d < 172800 ? `${Math.round(d / 3600)} h ago` : `${Math.round(d / 86400)} d ago`;
};

function serverEventsToHistory(server: ServerProfile, st: AlertStatus): HistoryEvent[] {
  return st.events
    .filter((e) => e.status === "fired" || e.status === "recovered")
    .map((e) => ({
      id: `srv-${server.id}-${e.time}-${e.rule}-${e.status}`,
      time: e.time * 1000,
      serverId: server.id,
      serverName: server.name || server.host,
      rule: e.rule,
      label: ruleLabel(e.rule),
      value: e.value,
      threshold: e.threshold,
      status: e.status as "fired" | "recovered",
      source: "server" as const,
      detail: e.delivery || null,
    }));
}

export function AlertsView({ server }: { server: ServerProfile }) {
  const a = useAlerts();
  const live = useStore((s) => s.live[server.id]);
  const connected = live?.state === "connected";
  const [showSettings, setShowSettings] = useState(false);
  const [status, setStatus] = useState<AlertStatus | null>(null);
  const [busy, setBusy] = useState<"" | "status" | "install" | "uninstall" | "test">("");
  const [err, setErr] = useState<string | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);

  useEffect(() => {
    void a.load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const s = a.settings;
  const per = s.perServer[server.id];
  const mode = effectiveMode(s, server.id);
  const rules = effectiveRules(s, server.id);
  const interval = serverInterval(s, server.id);
  const cfg = useMemo(() => buildServerConfig(s, server), [s, server]);
  const hash = configHash(cfg);
  const changedSinceInstall = !!status?.installed && !!per?.installedHash && per.installedHash !== hash;

  const patchServer = (fn: (p: NonNullable<typeof per>) => NonNullable<typeof per>) =>
    a.update((st) => ({ ...st, perServer: { ...st.perServer, [server.id]: fn(st.perServer[server.id] ?? { rules: {} }) } }));

  const onStatus = useCallback(
    (st: AlertStatus) => {
      setStatus(st);
      useAlerts.getState().addHistory(serverEventsToHistory(server, st));
    },
    [server],
  );

  // One exec when the view opens (not on a timer).
  const refresh = useCallback(async () => {
    setBusy("status");
    setErr(null);
    try {
      onStatus(await alertsApi.status(server.id));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy("");
    }
  }, [server.id, onStatus]);

  useEffect(() => {
    setStatus(null);
    setTest(null);
    if (connected) void refresh();
  }, [server.id, connected]); // eslint-disable-line react-hooks/exhaustive-deps

  const install = async () => {
    if (!hasChannel(s.global.channels) && !(await ask("No notification channel is configured, so the server can't tell you anything yet. Install anyway?", { danger: false }))) return;
    setBusy("install");
    setErr(null);
    try {
      const st = await alertsApi.install(server.id, cfg);
      onStatus(st);
      patchServer((p) => ({ ...p, installedHash: hash }));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy("");
    }
  };

  const uninstall = async (asked = false) => {
    if (!asked && !(await ask(`Remove the alert cron job and ~/.nanotunnel/alerts/ from ${server.name}?`, { ok: "Remove" }))) return;
    setBusy("uninstall");
    setErr(null);
    try {
      await alertsApi.uninstall(server.id);
      patchServer((p) => ({ ...p, installedHash: null }));
      await refresh();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy("");
    }
  };

  const sendTest = async () => {
    setBusy("test");
    setErr(null);
    setTest(null);
    try {
      setTest(await alertsApi.test(server.id, cfg));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy("");
    }
  };

  const history = s.history.filter((h) => h.serverId === server.id);
  const firing = Object.values(a.runtime[server.id] ?? {}).filter((r) => r.firing).length;
  const appOn = modeHasApp(mode);
  const serverOn = modeHasServer(mode);

  const srvLed = !status ? "off" : status.installed ? (status.outdated || changedSinceInstall ? "warn" : "ok") : serverOn ? "crit" : "off";
  const srvText = !connected
    ? "connect to check"
    : !status
      ? busy === "status" ? "checking…" : "unknown"
      : status.installed
        ? status.outdated
          ? `installed v${status.version} (update available)`
          : changedSinceInstall
            ? "installed · settings changed"
            : `installed · every ${status.intervalMin ?? "?"} min`
        : "not installed";

  return (
    <div className="al">
      <div className="al-bar">
        <span className="al-title">
          <span className="nf">{G.bell}</span> Alerts <span className="al-dim">· {server.name}</span>
        </span>
        <span className={`al-pill ${appOn ? (firing ? "crit" : "ok") : "off"}`} title="In-app evaluation">
          <Led kind={appOn ? (firing ? "crit" : "ok") : "off"} /> app {appOn ? (firing ? `${firing} firing` : "watching") : "off"}
        </span>
        <span className={`al-pill ${srvLed}`} title="Server-side cron job">
          <Led kind={srvLed} /> server {srvText}
        </span>
        <button onClick={() => setShowSettings(true)}>
          <span className="nf">{G.cog}</span> Settings
        </button>
      </div>

      {!a.loaded && a.loadError && <div className="banner error">Could not load alert settings: {a.loadError}</div>}

      <section className="card al-modecard">
        <header>
          <h3>Mode</h3>
          <span className="sub">Global default: {MODE_LABEL[s.global.defaultMode]}</span>
        </header>
        <ModeSwitch value={per?.mode ?? null} inherit={s.global.defaultMode} onChange={async (m) => {
          patchServer((p) => ({ ...p, mode: m }));
          // Leaving On server/Both: the cron job (and alert.conf with tokens) would stay behind otherwise.
          if (status?.installed && !modeHasServer(m ?? s.global.defaultMode) &&
              (await ask(`On-server alerts are still installed on ${server.name} (cron job + ~/.nanotunnel/alerts/alert.conf with your channel tokens).\n\nRemove them from the server now?`, { ok: "Remove" })))
            uninstall(true);
        }} />
        <div className="al-notes">
          {appOn && (
            <p>
              <span className="nf c-cyan">{G.app}</span> <b>In app</b>: no extra server load; stops when the app closes.
              <InfoTip label="About in-app alerts">
                Rules run on the samples the app already takes, so the server does no extra work.{" "}
                {per?.mode
                  ? "Because you chose it for this server, it keeps 15 s background sampling (5 SFTP reads, no processes) while the window is minimized instead of pausing."
                  : "Following the global default, monitoring still pauses while the window is minimized (no alerts then). Pick In app or Both here to keep watching this server while minimized."}{" "}
                Alerts stop when the app is closed.
              </InfoTip>
            </p>
          )}
          {serverOn && (
            <p>
              <span className="nf c-purple">{G.cloud}</span> <b>On server</b>: cron script every {interval} min, works with app closed.
              <InfoTip label="About on-server alerts">
                A small <code>sh</code> script runs from cron every {interval} min and posts to your channels, even with the app closed.
                Costs one short shell run per interval (CPU check samples for 1 s). Needs cron and curl or wget.
              </InfoTip>
            </p>
          )}
          {mode === "off" && <p className="muted">Alerts are off for this server.</p>}
        </div>
      </section>

      <div className="al-grid">
        <section className="card al-rulescard">
          <header>
            <h3>
              <span className="nf">{G.warn}</span> Rules
            </h3>
            {per && Object.keys(per.rules).length > 0 && (
              <button className="link" onClick={() => patchServer((p) => ({ ...p, rules: {} }))}>
                reset all to defaults
              </button>
            )}
          </header>
          <RulesTable
            rules={rules}
            live={live}
            runtime={a.runtime[server.id]}
            appOn={appOn}
            overridden={per?.rules}
            onReset={(k: RuleKey) =>
              patchServer((p) => {
                const { [k]: _drop, ...rest } = p.rules;
                return { ...p, rules: rest };
              })
            }
            onChange={(k, r) => patchServer((p) => ({ ...p, rules: { ...p.rules, [k]: r } }))}
          />
          <p className="al-foot">
            Cooldown {s.global.cooldownMin} min per rule.
            <InfoTip label="About cooldown and disk checks">
              A rule that recovers and fires again within the cooldown stays quiet. A "recovered" message is sent when it clears.
              Disk usage reaches the app only while the Dashboard is open (every 60 s); the server script checks <code>df</code> on every run.
            </InfoTip>
          </p>
        </section>

        <section className={`card al-srvcard ${srvLed}`}>
          <header>
            <h3>
              <span className="nf">{G.cloud}</span> On server
            </h3>
            <span className={`al-badge ${srvLed}`}>
              <Led kind={srvLed} /> {status ? (status.installed ? "installed" : "not installed") : "unknown"}
            </span>
          </header>

          {!connected && <div className="al-empty">Connect to install, update or test the script.</div>}

          {connected && status && !status.crontab && (
            <div className="banner error">No <code>crontab</code> command on this server. Install cron (cron / cronie) to use on-server alerts.</div>
          )}
          {connected && status?.installed && !serverOn && (
            <div className="al-callout warn">Installed, but this server's mode is {MODE_LABEL[mode]}. Uninstall it, or switch to On server / Both.</div>
          )}
          {connected && status && !status.installed && serverOn && (
            <div className="al-callout crit">Mode includes On server, but the script is not installed yet. Press Install.</div>
          )}
          {(changedSinceInstall || status?.outdated) && (
            <div className="al-callout warn">{status?.outdated ? "A newer script is available." : "Rules or channels changed since install."} Press Update to push them.</div>
          )}

          <div className="al-kv">
            <span>Check every</span>
            <div className="al-seg small">
              {[1, 5, 15].map((n) => (
                <button key={n} className={interval === n ? "on" : ""} onClick={() => patchServer((p) => ({ ...p, serverInterval: n }))}>
                  {n} min
                </button>
              ))}
            </div>
            <span>Script</span>
            <b>{status?.version ? `v${status.version}` : "–"}</b>
            <span>Last check</span>
            <b>
              {status?.lastRun ? (
                <>
                  {ago(status.lastRun.time)}
                  <span className="al-dim">
                    {" "}
                    · cpu {status.lastRun.values.cpu ?? "-"} · mem {status.lastRun.values.mem ?? "-"} · disk {status.lastRun.values.disk ?? "-"}
                  </span>
                </>
              ) : (
                "never"
              )}
            </b>
            <span>Files</span>
            <b className="al-dim">~/.nanotunnel/alerts/alert.sh (700) · alert.conf (600)</b>
          </div>

          <div className="al-actions">
            <button className="primary" disabled={!connected || !!busy} onClick={install}>
              {busy === "install" ? <span className="spinner" /> : <span className="nf">{G.cloud}</span>} {status?.installed ? "Update" : "Install"}
            </button>
            <button disabled={!connected || !!busy || !hasChannel(s.global.channels)} onClick={sendTest} title={hasChannel(s.global.channels) ? "Run alert.sh --test on the server" : "Configure a channel in Settings first"}>
              {busy === "test" ? <span className="spinner" /> : <span className="nf">{G.send}</span>} Send test
            </button>
            <button disabled={!connected || !!busy} onClick={refresh} title="Re-read status (one command on the server)">
              {busy === "status" ? <span className="spinner" /> : <span className="nf">{"\u{f021}"}</span>} Status
            </button>
            <button className="danger" disabled={!connected || !!busy || !status || (!status.installed && !status.version)} onClick={() => uninstall()}>
              {busy === "uninstall" ? <span className="spinner" /> : <span className="nf">{"\u{f1f8}"}</span>} Uninstall
            </button>
          </div>
          {!hasChannel(s.global.channels) && (
            <p className="al-foot">
              No channel configured. <button className="link" onClick={() => setShowSettings(true)}>Add Slack, Telegram or a webhook</button>.
            </p>
          )}
          {err && <div className="banner error al-err">{err}</div>}
          {test && (
            <pre className={`al-testout ${test.ok ? "ok" : "crit"}`}>{test.output.trim() || `(no output, exit ${test.exitCode ?? "?"})`}</pre>
          )}
          <p className="al-foot">
            <span className="nf c-yellow">{G.shield}</span> Channel tokens are copied to the server (mode 600).
            <InfoTip label="Where tokens are stored">
              Webhook URLs and bot tokens are written to <code>~/.nanotunnel/alerts/alert.conf</code> (mode 600) on the server, and kept locally in
              the app's <code>alerts.json</code>.
            </InfoTip>
          </p>
        </section>
      </div>

      <section className="card">
        <header>
          <h3>
            <span className="nf">{G.history}</span> History <span className="al-dim">({history.length})</span>
          </h3>
          {history.length > 0 && (
            <button className="link" onClick={async () => (await ask(`Clear the alert history of ${server.name}?`, { ok: "Clear" })) && a.clearHistory(server.id)}>
              clear
            </button>
          )}
        </header>
        <HistoryList events={history} />
      </section>

      {showSettings && <AlertsSettings onClose={() => setShowSettings(false)} />}
    </div>
  );
}
