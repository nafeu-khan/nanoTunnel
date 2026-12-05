// AI helper drawer: ask about the terminal, get commands with Insert / Run buttons.
// Sends only what the user sees in the drawer, and only when they press Send.
import { Channel } from "@tauri-apps/api/core";
import { Fragment, useEffect, useRef, useState } from "react";
import { errorText } from "../../api";
import { ask } from "../../ask";
import { copyText } from "../../clipboard";
import { I } from "../../icons";
import { promptText, showMessage } from "../../promptText";
import { useStore } from "../../store";
import { hasTerminal, sendToTerminal } from "../../termBus";
import { aiApi, AiEvent, DEFAULT_MODEL, MODELS, openAi, osOf, readTerminal, Turn, useAiPanel, useAiPrefs } from "./api";
import "./ai.css";
import { InfoTip } from "../../components/InfoTip";

const PRIVACY =
  "Nothing is sent automatically. When you press Send, nanoTunnel sends your question, the text in the " +
  "context box (which you can see and edit first) and the server's OS name, if known, to Anthropic's Claude API " +
  "with your own API key. Lines with passwords or tokens, private key blocks and AWS keys are replaced with " +
  "[redacted] before sending. Anthropic bills your account for each answer.";

/** Asks for a key, checks it with Anthropic and saves it in the OS keychain. */
async function enterKey(): Promise<boolean> {
  const key = await promptText(
    "Paste your Anthropic API key (from console.anthropic.com → API keys).\n\n" +
      "It is checked once with Anthropic, then kept in this computer's keychain. nanoTunnel never shows it again.\n\n" + PRIVACY,
    { title: "Turn on the AI helper", password: true, ok: "Save key", placeholder: "sk-ant-…",
      validate: (v) => (v.trim() ? null : "Paste a key, or Cancel.") },
  );
  if (!key) return false;
  try {
    await aiApi.setKey(key);
  } catch (e) {
    await showMessage(`The key was not saved: ${errorText(e)}`, "AI helper");
    return false;
  }
  await useAiPrefs.getState().refresh();
  return true;
}

/** "AI helper" section of the Settings dialog. */
export function AiSettingsSection() {
  const { enabled, model, setModel, refresh } = useAiPrefs();
  useEffect(() => void refresh(), [refresh]);
  const known = MODELS.some(([id]) => id === model);
  const remove = async () => {
    if (!(await ask("Remove the Anthropic API key from this computer? The AI helper turns off.", { ok: "Remove key" }))) return;
    await aiApi.deleteKey().catch((e) => showMessage(errorText(e)));
    await refresh();
  };
  return (
    <section className="ai-settings">
      <h3>AI helper <span className="sub">{enabled ? "on" : "off"}</span>
        <InfoTip label="AI helper privacy">{PRIVACY}</InfoTip></h3>
      <p className="sub">Sends only when you press Send; your own API key.</p>
      <div className="ai-settings-row">
        {enabled ? (
          <>
            <span className="ai-key-ok"><I n="check" /> API key saved in the keychain</span>
            <button onClick={() => void enterKey()}>Replace key…</button>
            <button className="danger" onClick={() => void remove()}>Remove key</button>
          </>
        ) : (
          <button className="primary" onClick={() => void enterKey()}><I n="key" /> Add Anthropic API key…</button>
        )}
      </div>
      <div className="ai-settings-row">
        <label>Model
          <select value={known ? model : "other"} onChange={async (e) => {
            if (e.target.value !== "other") return setModel(e.target.value);
            const m = await promptText("Model id (see docs.anthropic.com → Models):", {
              title: "AI model", value: model, ok: "Use",
              validate: (v) => (/^[\w.@:-]{1,100}$/.test(v.trim()) ? null : "Letters, digits and - . _ only."),
            });
            if (m) setModel(m.trim());
          }}>
            {MODELS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            <option value="other">{known ? "Other…" : `Other: ${model}`}</option>
          </select>
        </label>
        {model !== DEFAULT_MODEL && <button className="link" onClick={() => setModel(DEFAULT_MODEL)}>reset</button>}
      </div>
    </section>
  );
}

/** "Ask AI" in the terminal tab tools. */
export function AskAiButton({ serverId }: { serverId: string }) {
  return (
    <button className="tab persist-btn" onClick={() => openAi({ serverId })}
      title="Ask the AI helper about a command or this terminal's output (sends nothing until you press Send)">
      <I n="bolt" /> <span className="vl">Ask AI</span>
    </button>
  );
}

// ------------------------------------------------------------- answer text

type Part = { kind: "text"; text: string } | { kind: "code"; lang: string; text: string };

/** Splits an answer into text and fenced code blocks (an unclosed fence while streaming counts as code). */
export function splitAnswer(s: string): Part[] {
  const parts: Part[] = [];
  const re = /```([\w+-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g;
  let last = 0;
  for (let m; (m = re.exec(s)); ) {
    if (m.index > last) parts.push({ kind: "text", text: s.slice(last, m.index) });
    parts.push({ kind: "code", lang: m[1], text: m[2].replace(/\n$/, "") });
    last = re.lastIndex;
    if (m[0].length === 0) break;
  }
  if (last < s.length) parts.push({ kind: "text", text: s.slice(last) });
  return parts;
}

/** `inline code` and **bold** only; everything else stays plain text. */
function Inline({ text }: { text: string }) {
  const bits = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g);
  return <>{bits.map((b, i) =>
    b.startsWith("`") && b.endsWith("`") && b.length > 2 ? <code key={i}>{b.slice(1, -1)}</code>
      : b.startsWith("**") && b.endsWith("**") && b.length > 4 ? <b key={i}>{b.slice(2, -2)}</b>
      : <Fragment key={i}>{b}</Fragment>)}</>;
}

const SHELL_LANGS = ["", "sh", "bash", "shell", "zsh", "console", "fish"];

function CodeBlock({ lang, code, serverId, streaming }: { lang: string; code: string; serverId: string | null; streaming: boolean }) {
  const isCmd = SHELL_LANGS.includes(lang.toLowerCase());
  const multi = code.includes("\n");
  const target = serverId && hasTerminal(serverId);
  const serverName = useStore((s) => s.servers.find((x) => x.id === serverId)?.name ?? "the server");
  const toTerminal = async (run: boolean) => {
    if (!serverId || !hasTerminal(serverId)) return showMessage("Open a shell on this server first.", "AI helper");
    if (run && !(await ask(
      `Run this command in the shell on ${serverName}?\n\n${code}\n\nIt was suggested by the AI. Check it before running.`,
      { title: "Run AI-suggested command", ok: "Run" },
    ))) return;
    useStore.getState().setView("terminal");
    if (!sendToTerminal(code, { run, serverId })) showMessage("The shell is not ready yet.", "AI helper");
  };
  return (
    <div className="ai-code">
      <pre>{code}</pre>
      <div className="ai-code-acts">
        <button onClick={() => copyText(code)} title="Copy to the clipboard">Copy</button>
        {isCmd && !streaming && (
          <>
            {/* Multi-line text could run line by line in shells without bracketed paste; Insert must never run anything. */}
            <button disabled={!target || multi} onClick={() => void toTerminal(false)}
              title={multi ? "Several lines: use Copy, or Run (asks first)" : target ? "Type into the shell without pressing Enter" : "No shell open on this server"}>
              Insert
            </button>
            <button disabled={!target} onClick={() => void toTerminal(true)} title="Asks you first, then types it into the shell and presses Enter">
              <I n="bolt" /> Run…
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function Answer({ text, serverId, streaming }: { text: string; serverId: string | null; streaming: boolean }) {
  return (
    <div className="ai-answer">
      {splitAnswer(text).map((p, i) =>
        p.kind === "code"
          ? <CodeBlock key={i} lang={p.lang} code={p.text} serverId={serverId} streaming={streaming} />
          : <div key={i} className="ai-text"><Inline text={p.text} /></div>)}
    </div>
  );
}

// ------------------------------------------------------------------ drawer

const ERROR_HINT: Partial<Record<string, string>> = {
  invalidKey: "Check or replace the key in Settings → AI helper.",
  rateLimit: "Your Anthropic account's rate limit was reached.",
  offline: "Check this computer's internet connection.",
};

export function AiPanel() {
  const p = useAiPanel();
  const { enabled, model, refresh } = useAiPrefs();
  const serverName = useStore((s) => s.servers.find((x) => x.id === p.serverId)?.name);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [streamText, setStreamText] = useState<string | null>(null);
  const [error, setError] = useState<{ kind: string; message: string } | null>(null);
  const [note, setNote] = useState("");
  const [redactNote, setRedactNote] = useState("");
  const reqId = useRef<number | null>(null);
  const qRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const busy = streamText !== null;
  const os = osOf(p.serverId);

  useEffect(() => void (p.open && enabled === null && refresh()), [p.open, enabled, refresh]);

  // Show the context already redacted, so what the user reviews is what gets sent.
  useEffect(() => {
    if (!p.open) return;
    setRedactNote("");
    if (p.context.trim())
      aiApi.redact(p.context).then((r) => {
        if (r.count) (p.set({ context: r.text }), setRedactNote(`${r.count} secret${r.count > 1 ? "s" : ""} replaced with [redacted].`));
      }, () => {});
    requestAnimationFrame(() => qRef.current?.focus());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.rev]);

  useEffect(() => endRef.current?.scrollIntoView({ block: "end" }), [turns.length, streamText]);

  useEffect(() => {
    if (!p.open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && p.close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [p.open, p.close]);

  if (!p.open) return null;

  const attachOutput = () => {
    const t = readTerminal(p.serverId, 100);
    if (t == null) return showMessage("No shell is open on this server.", "AI helper");
    useAiPanel.getState().show({ serverId: p.serverId, context: t, question: p.question });
  };

  const send = async () => {
    if (busy || (!p.question.trim() && !p.context.trim())) return;
    setError(null);
    setNote("");
    let text = "";
    let userText = "";
    const ch = new Channel<AiEvent>();
    const finish = (stop: string | null) => {
      reqId.current = null;
      setStreamText(null);
      if (userText) setTurns((t) => [...t, { role: "user", text: userText }, ...(text ? [{ role: "assistant" as const, text }] : [])]);
      if (stop === "refusal") setNote("Claude declined to answer this request.");
      else if (stop === "max_tokens") setNote("The answer was cut off at the length limit.");
    };
    ch.onmessage = (ev) => {
      switch (ev.type) {
        case "start":
          userText = ev.userText;
          setRedactNote(ev.redacted ? `${ev.redacted} secret${ev.redacted > 1 ? "s were" : " was"} replaced with [redacted] before sending.` : "");
          break;
        case "text":
          text += ev.text;
          setStreamText(text);
          break;
        case "done":
          finish(ev.stopReason);
          break;
        case "error":
          setError({ kind: ev.kind, message: ev.message });
          if (ev.kind === "noKey" || ev.kind === "invalidKey") void refresh();
          finish(null);
          break;
      }
    };
    setStreamText("");
    const history = turns;
    const req = { model, os, context: p.context.trim() ? p.context : null, question: p.question, history };
    // The context is part of this question only; follow-ups start with an empty box.
    p.set({ question: "", context: "" });
    try {
      reqId.current = await aiApi.ask(req, ch);
    } catch (e) {
      if (!/no API key/.test(errorText(e))) setError({ kind: "other", message: errorText(e) });
      setStreamText(null);
    }
  };

  const stop = () => {
    if (reqId.current != null) aiApi.cancel(reqId.current);
    reqId.current = null;
    if (streamText) setTurns((t) => [...t, { role: "assistant", text: streamText + "\n\n[stopped]" }]);
    setStreamText(null);
  };

  const newChat = () => (stop(), setTurns([]), setError(null), setNote(""), setRedactNote(""));

  return (
    <div className="ai-back" onMouseDown={(e) => e.target === e.currentTarget && p.close()}>
      <aside className="ai-drawer" role="dialog" aria-label="AI helper">
        <header className="ai-head">
          <div className="ai-title">
            <b><I n="bolt" /> AI helper</b>
            {!os && <InfoTip label="About the server OS">Open the System view once so the server's OS is included with your questions.</InfoTip>}
            <span className="sub">{serverName ?? "no server"} · {os ?? "OS unknown"} · {model}</span>
          </div>
          {turns.length > 0 && <button onClick={newChat} title="Forget this conversation">New</button>}
          <button className="link" onClick={p.close} aria-label="Close"><I n="close" /></button>
        </header>

        {enabled === false ? (
          <div className="ai-off">
            <p>The AI helper is off.
              <InfoTip label="About the AI helper">
                It answers questions about commands and terminal output using Anthropic's Claude API with your own API key. {PRIVACY}
              </InfoTip>
            </p>
            <button className="primary" onClick={() => void enterKey()}><I n="key" /> Add Anthropic API key…</button>
          </div>
        ) : (
          <>
            <div className="ai-log">
              {turns.length === 0 && !busy && (
                <p className="sub ai-hint">Ask about a command or an error.
                  <InfoTip label="How to use the AI helper">
                    E.g. “how do I find which process uses port 443?”. Commands in answers get Insert and Run buttons; Run always asks first.
                  </InfoTip></p>
              )}
              {turns.map((t, i) => t.role === "user"
                ? <div key={i} className="ai-q">{t.text.replace(/^Server OS: .*\n\n/, "").replace(/<terminal>\n[\s\S]*?\n<\/terminal>\n\n/, "[terminal text] ")}</div>
                : <Answer key={i} text={t.text} serverId={p.serverId} streaming={false} />)}
              {busy && (streamText ? <Answer text={streamText} serverId={p.serverId} streaming /> : <p className="sub">Thinking…</p>)}
              {error && <div className="banner error">{error.message}{ERROR_HINT[error.kind] ? `\n${ERROR_HINT[error.kind]}` : ""}</div>}
              {note && <p className="sub">{note}</p>}
              <div ref={endRef} />
            </div>

            <div className="ai-compose">
              <div className="ai-ctx-head">
                <span>Context sent with the question <span className="sub">(editable)</span></span>
                <span>
                  <button className="link" onClick={attachOutput} disabled={busy} title="Put the last 100 lines of this server's shell in the box">Last output</button>
                  {p.context && <button className="link" onClick={() => (p.set({ context: "" }), setRedactNote(""))}>clear</button>}
                </span>
              </div>
              <textarea className="ai-ctx" value={p.context} spellCheck={false} placeholder="Nothing: only the question is sent."
                onChange={(e) => p.set({ context: e.target.value })} rows={p.context ? 7 : 2} />
              <p className="sub ai-redact">
                {redactNote ? `${redactNote} ` : ""}Secrets are redacted before sending.
                <InfoTip label="What is redacted">
                  Lines with passwords or tokens, private key blocks and AWS keys are replaced with [redacted] before sending.
                </InfoTip>
              </p>
              <textarea ref={qRef} className="ai-question" value={p.question} rows={2}
                placeholder={p.context ? "Question (empty = explain this output)" : "Ask a question…"}
                onChange={(e) => p.set({ question: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) (e.preventDefault(), void send());
                }} />
              <div className="ai-send-row">
                <span className="sub">Enter sends · Shift+Enter new line</span>
                {busy
                  ? <button onClick={stop}>Stop</button>
                  : <button className="primary" disabled={!p.question.trim() && !p.context.trim()} onClick={() => void send()}>Send</button>}
              </div>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
