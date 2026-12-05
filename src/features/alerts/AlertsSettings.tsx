import { useEffect, useState } from "react";
import { errorText } from "../../api";
import { useStore } from "../../store";
import { InfoTip } from "../../components/InfoTip";
import { alertsApi, buildServerConfig, Channels, defaultRules, hasChannel, TestResult } from "./api";
import { useAlerts } from "./alertsStore";
import { testLocalNotification } from "./engine";
import { G, HistoryList, ModeSwitch, RulesTable } from "./parts";
import "./alerts.css";
import { ask } from "../../ask";

function Secret({ label, value, onChange, placeholder, icon }: { label: string; value: string; onChange: (v: string) => void; placeholder: string; icon: string }) {
  const [show, setShow] = useState(false);
  return (
    <label>
      <span>
        <span className="nf">{icon}</span> {label}
      </span>
      <div className="al-secret">
        <input
          type={show ? "text" : "password"}
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
        />
        <button type="button" onClick={() => setShow(!show)} title={show ? "Hide" : "Show"}>
          <span className="nf">{show ? "\u{f070}" : "\u{f06e}"}</span>
        </button>
      </div>
    </label>
  );
}

export function AlertsSettings({ onClose }: { onClose: () => void }) {
  const a = useAlerts();
  const servers = useStore((s) => s.servers);
  const live = useStore((s) => s.live);
  const selected = useStore((s) => s.selected);
  const connected = servers.filter((s) => live[s.id]?.state === "connected");
  const [target, setTarget] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void a.load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Default test target: the selected server if connected, else the first connected one.
  const targetId = connected.some((s) => s.id === target)
    ? target
    : connected.find((s) => s.id === selected)?.id ?? connected[0]?.id ?? "";

  const g = a.settings.global;
  const setGlobal = (patch: Partial<typeof g>) => a.update((s) => ({ ...s, global: { ...s.global, ...patch } }));
  const setCh = (patch: Partial<Channels>) => setGlobal({ channels: { ...g.channels, ...patch } });

  const sendTest = async () => {
    const srv = servers.find((s) => s.id === targetId);
    if (!srv) return;
    setBusy(true);
    setErr(null);
    setTest(null);
    try {
      setTest(await alertsApi.test(srv.id, buildServerConfig(a.settings, srv)));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal al-modal" role="dialog" aria-label="Alert settings">
        <header className="al-modal-head">
          <h2>
            <span className="nf c-yellow">{G.bell}</span> Alert settings
          </h2>
          <button onClick={onClose} aria-label="Close">
            <span className="nf">{"\u{f00d}"}</span>
          </button>
        </header>

        <div className="al-modal-body">
          <section>
            <h4>Default mode for servers</h4>
            <ModeSwitch value={g.defaultMode} onChange={(m) => m && setGlobal({ defaultMode: m })} />
            <p className="al-foot">
              Each server can override this in its Alerts tab.
              <InfoTip label="About alert modes">
                <b>In app</b> adds no server load but only works while nanoTunnel runs and the window is open; a server
                keeps 15 s sampling while minimized only if you set In app or Both on that server explicitly. <b>On server</b> installs a cron script that works with the app closed.
              </InfoTip>
            </p>
            <div className="al-row">
              <label className="al-inline">
                Cooldown
                <input
                  className="al-num"
                  type="number"
                  min={0}
                  max={1440}
                  value={g.cooldownMin}
                  onChange={(e) => {
                    const v = parseInt(e.target.value, 10);
                    if (Number.isFinite(v)) setGlobal({ cooldownMin: Math.max(0, Math.min(1440, v)) });
                  }}
                />
                min per rule &amp; server
              </label>
              <button onClick={testLocalNotification}>
                <span className="nf">{G.bell}</span> Test in-app notification
              </button>
            </div>
          </section>

          <section>
            <h4>Channels (used by the on-server script)</h4>
            <div className="form al-channels">
              <Secret icon={G.slack} label="Slack incoming webhook" placeholder="https://hooks.slack.com/services/…" value={g.channels.slackWebhook} onChange={(v) => setCh({ slackWebhook: v })} />
              <div className="al-two">
                <Secret icon={G.telegram} label="Telegram bot token" placeholder="123456789:AAE…" value={g.channels.telegramToken} onChange={(v) => setCh({ telegramToken: v })} />
                <label>
                  <span>
                    <span className="nf">{G.telegram}</span> Telegram chat id
                  </span>
                  <input value={g.channels.telegramChatId} placeholder="-1001234567890 or @channel" spellCheck={false} onChange={(e) => setCh({ telegramChatId: e.target.value })} />
                </label>
              </div>
              <Secret icon={G.hook} label="Generic webhook (JSON POST)" placeholder="https://example.com/hook" value={g.channels.webhookUrl} onChange={(v) => setCh({ webhookUrl: v })} />
              <p className="hint">
                Webhook body: <code>{"{server, rule, value, threshold, status, time, message}"}</code>.
              </p>
            </div>
            <div className="al-callout warn">
              <span className="nf">{G.shield}</span> Root on a server with alerts installed can read these.
              <InfoTip label="Where tokens are stored">
                These URLs and tokens are stored on this computer in <code>alerts.json</code> (owner-only file) and, when you install
                on a server, in <code>~/.nanotunnel/alerts/alert.conf</code> (mode 600). Anyone with root on that server can read them.
              </InfoTip>
            </div>
            <div className="al-row">
              {connected.length ? (
                <>
                  <label className="al-inline">
                    Test from
                    <select value={targetId} onChange={(e) => setTarget(e.target.value)}>
                      {connected.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button className="primary" disabled={busy || !hasChannel(g.channels)} onClick={sendTest}>
                    {busy ? <span className="spinner" /> : <span className="nf">{G.send}</span>} Send test
                  </button>
                </>
              ) : (
                <span className="muted">
                  Connect a server to test.
                  <InfoTip label="About channel tests">
                    Channel tests run <code>alert.sh --test</code> on a server (messages are sent from there).
                  </InfoTip>
                </span>
              )}
            </div>
            {err && <div className="banner error">{err}</div>}
            {test && <pre className={`al-testout ${test.ok ? "ok" : "crit"}`}>{test.output.trim() || `(no output, exit ${test.exitCode ?? "?"})`}</pre>}
          </section>

          <section>
            <h4>Default rules</h4>
            <RulesTable
              rules={defaultRules(a.settings)}
              overridden={g.defaultRules}
              onReset={(k) => {
                const { [k]: _drop, ...rest } = g.defaultRules;
                setGlobal({ defaultRules: rest });
              }}
              onChange={(k, r) => setGlobal({ defaultRules: { ...g.defaultRules, [k]: r } })}
            />
          </section>

          <section>
            <div className="al-row al-spread">
              <h4>History ({a.settings.history.length})</h4>
              <button className="danger" disabled={!a.settings.history.length} onClick={async () => (await ask("Clear the whole alert history?", { ok: "Clear" })) && a.clearHistory()}>
                <span className="nf">{"\u{f1f8}"}</span> Clear
              </button>
            </div>
            <HistoryList events={a.settings.history} showServer />
          </section>
        </div>
      </div>
    </div>
  );
}
