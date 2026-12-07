// Tiny zero-dependency code editor: a <textarea> on top of a <pre> holding regex-coloured
// tokens (VS Code Dark+/Light+ colours, see CodeEditor.css). Not a parser: good enough to read.
import { KeyboardEvent, useMemo, useRef } from "react";
import "./CodeEditor.css";

type Fam = "py" | "js" | "sh" | "json" | "yaml" | "ini" | "xml" | "css" | "sql" | "c" | "md";
export interface CodeLang {
  name: string;
  fam: Fam;
}

const C_KW = "break case catch continue default do else finally for goto if return switch throw try while yield await match loop";
// [keywords, control keywords, types]
const KW: Partial<Record<Fam, string[]>> = {
  py: ["and as assert async class def del global in is lambda nonlocal not or pass None True False self cls",
    "break continue elif else except finally for from if import raise return try while with yield await match case",
    "int float str bool list dict set tuple bytes object type"],
  js: ["abstract async class const debugger declare delete enum extends function get implements in instanceof interface let new of private protected public readonly set static super this type typeof var void null undefined true false",
    C_KW + " import export from as",
    "string number boolean any unknown never object symbol bigint"],
  sh: ["function local export readonly declare unset alias source echo printf cd test true false eval exec set shift trap sudo",
    "if then else elif fi for while until do done case esac in return exit break continue select"],
  sql: ["select from where insert into values update set delete create table drop alter index view join left right inner outer full on as and or not null is in like between distinct group by order having limit offset union all primary key foreign references default unique exists case when then else end asc desc database grant function local nil true false",
    "begin commit rollback return if for while do repeat until",
    "int integer bigint smallint varchar char text boolean bool date timestamp float double decimal numeric serial json jsonb uuid"],
  c: ["auto bool char class const constexpr enum extern fn func impl import inline interface let long mut namespace new nil null nullptr package private protected public pub short signed sizeof static struct super template this trait typedef union unsigned use using var virtual void volatile final extends implements mod crate self Self true false defer go chan map range type dyn ref where",
    C_KW,
    "int float double i8 i16 i32 i64 u8 u16 u32 u64 usize isize f32 f64 str String Vec Option Result Box byte rune string error uint int64 int32 boolean"],
};
const sets: Partial<Record<Fam, Set<string>[]>> = {};
for (const k in KW) sets[k as Fam] = KW[k as Fam]!.map((s) => new Set(s.split(" ")));

const S = String.raw;
// Multi-line tokens end at their closer or at end of text (`$` would stop at end of line: "m" flag).
const STR = S`"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?`;
const BLOCK = S`\/\*[\s\S]*?(?:\*\/|(?![\s\S]))`;
const NUM = S`\b(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)[a-zA-Z%]*\b`;
const WORD = S`[A-Za-z_$][\w$]*`;
const HASH = S`(?:^|[ \t])#.*`;
// Each family: ordered alternation of named groups —
// c comment, s string, n number, k key, t family-specific (see T), v variable, w word.
const g = (o: Partial<Record<"c" | "s" | "k" | "t" | "v" | "n" | "w", string>>) =>
  Object.entries(o).map(([k, v]) => `(?<${k}>${v})`).join("|");
const RX: Record<Fam, string> = {
  py: g({ c: "#.*", s: S`[rbfuRBFU]{0,2}(?:"""[\s\S]*?(?:"""|(?![\s\S]))|'''[\s\S]*?(?:'''|(?![\s\S]))|${STR})`, t: S`@[\w.]+`, n: NUM, w: WORD }),
  js: g({ c: S`\/\/.*|${BLOCK}`, s: S`${STR}|\x60(?:\\[\s\S]|[^\x60\\])*\x60?`, n: NUM, w: WORD }),
  c: g({ c: S`\/\/.*|${BLOCK}`, t: S`^[ \t]*#[ \t]*\w+`, s: S`${STR}|\x60[^\x60]*\x60?`, n: NUM, w: WORD }),
  sh: g({ c: HASH, s: STR, v: S`\$(?:\{[^}\n]*\}?|[\w@#?*!$-]+)`, n: S`\b\d+\b`, w: S`[A-Za-z_][\w-]*` }),
  sql: g({ c: S`--.*|${BLOCK}`, s: STR, n: NUM, w: S`[A-Za-z_]\w*` }),
  json: g({ k: S`"(?:\\.|[^"\\\n])*"(?=\s*:)`, s: STR, n: S`-?${NUM}`, w: S`\b(?:true|false|null)\b` }),
  yaml: g({ c: HASH, k: S`^[ \t]*(?:- +)?[^\s#:'"{}\[\],][^:\n]*?(?=[ \t]*:(?:\s|$))`, s: STR, n: NUM, w: S`\b(?:true|false|null|yes|no|on|off|True|False)\b` }),
  ini: g({ c: S`^[ \t]*[#;].*`, t: S`^[ \t]*\[.*\]`, k: S`^[ \t]*(?:export[ \t]+)?[\w.\-@]+(?=[ \t]*=)`, s: STR, n: NUM, w: S`\b(?:true|false|yes|no|on|off)\b` }),
  xml: g({ c: S`<!--[\s\S]*?(?:-->|(?![\s\S]))`, t: S`<[!?\/]?[\w:.-]+(?:[^>"']|"[^"]*"|'[^']*')*\/?>?`, v: S`&#?\w+;` }),
  css: g({ c: BLOCK, s: STR, k: S`[\w-]+(?=\s*:[^{}]*[;}])`, t: S`@[\w-]+|[.#][\w-]+(?=[^;{}]*\{)`, n: S`#[\da-fA-F]{3,8}\b|-?${NUM}`, w: S`!important` }),
  md: g({ t: S`^#{1,6} .*`, s: S`\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|(?![\s\S]))|\x60[^\x60\n]*\x60`, k: S`^[ \t]*(?:[-*+]|\d+\.)(?= )`, v: S`\[[^\]\n]*\]\([^)\n]*\)` }),
};
/** Class for the `t` group per family. */
const T: Partial<Record<Fam, string>> = { py: "f", c: "x", ini: "k", css: "e", md: "h" };
const rxCache: Partial<Record<Fam, RegExp>> = {};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const span = (cls: string, s: string) => `<span class="t-${cls}">${esc(s)}</span>`;

/** Inside an XML/HTML tag: name, attributes, values. */
const tagHtml = (s: string) =>
  s.replace(/^(<[!?/]?)([\w:.-]+)|("[^"]*"|'[^']*')|([\w:.-]+)(?==)|[^"'\w:.-]+|[\w:.-]+/g, (m, open, name, str, attr) =>
    open ? esc(open) + span("g", name) : str ? span("s", str) : attr ? span("p", attr) : esc(m));

export function highlight(text: string, fam: Fam): string {
  const rx = (rxCache[fam] ||= new RegExp(RX[fam], fam === "sql" ? "gmi" : "gm"));
  const [kw, ctl, ty] = sets[fam] || [];
  let out = "";
  let last = 0;
  for (const m of text.matchAll(rx)) {
    const tok = m[0];
    if (!tok) continue;
    const gr = m.groups!;
    out += esc(text.slice(last, m.index));
    last = m.index! + tok.length;
    if (gr.w !== undefined) {
      const w = fam === "sql" ? tok.toLowerCase() : tok;
      const cls = !kw ? "k" : ctl.has(w) ? "x" : kw.has(w) ? "k" : ty?.has(w) ? "y"
        : text[last] === "(" ? "f" : fam !== "sh" && fam !== "sql" && /^[A-Z][a-z]/.test(tok) ? "y" : "";
      out += cls ? span(cls, tok) : esc(tok);
    } else if (gr.t !== undefined) out += fam === "xml" ? tagHtml(tok) : span(T[fam] || "k", tok);
    else out += span(gr.c ? "c" : gr.s ? "s" : gr.n ? "n" : gr.k ? (fam === "md" ? "k" : "p") : "p", tok);
  }
  return out + esc(text.slice(last));
}

const LANGS: Record<string, CodeLang> = {};
const def = (fam: Fam, name: string, exts: string) => exts.split(" ").forEach((e) => (LANGS[e] = { name, fam }));
def("py", "Python", "py pyw pyi");
def("js", "JavaScript", "js mjs cjs jsx");
def("js", "TypeScript", "ts mts cts tsx");
def("json", "JSON", "json jsonc json5 webmanifest");
def("yaml", "YAML", "yml yaml");
def("ini", "TOML", "toml cargo.lock pipfile");
def("ini", "INI", "ini cfg conf cnf properties service timer socket desktop .gitconfig .editorconfig .npmrc");
def("ini", "Env", "env");
def("sh", "Shell", "sh bash zsh ksh fish command .bashrc .bash_profile .bash_login .bash_logout .bash_aliases .profile .zshrc .zprofile .zshenv");
def("xml", "HTML", "html htm xhtml vue svelte");
def("xml", "XML", "xml svg xsd xsl plist csproj");
def("css", "CSS", "css scss sass less");
def("sql", "SQL", "sql");
def("md", "Markdown", "md markdown mdx");
def("c", "C/C++", "c h cc cpp cxx hpp hh ino");
def("c", "Rust", "rs");
def("c", "Go", "go");
def("c", "Java", "java kt cs swift");
def("c", "PHP", "php");
def("py", "Ruby", "rb rake gemspec gemfile rakefile");
def("sh", "Perl", "pl pm");
def("sh", "PowerShell", "ps1 psm1");
def("sql", "Lua", "lua");

/** Language for a file path by its name / extension, or null for plain text. */
export function detectLang(path: string): CodeLang | null {
  const name = (path.split("/").pop() || "").toLowerCase();
  if (/^(docker|container)file/.test(name)) return { name: "Dockerfile", fam: "sh" };
  if (name === ".env" || name.startsWith(".env.")) return LANGS.env;
  return LANGS[name] || LANGS[name.slice(name.lastIndexOf(".") + 1)] || null;
}

/** Highlighting is skipped above this size to keep typing fast. */
const MAX_HL = 100_000;

export function CodeEditor({ value, lang, onChange, onSave }: {
  value: string;
  lang: CodeLang | null;
  onChange: (text: string) => void;
  /** Ctrl/Cmd+S. */
  onSave: () => void;
}) {
  const pre = useRef<HTMLPreElement>(null);
  const on = !!lang && value.length <= MAX_HL;
  // Trailing newline keeps the <pre> as tall as the textarea when the text ends in "\n".
  const html = useMemo(() => (on ? highlight(value, lang!.fam) + "\n" : ""), [on, value, lang]);
  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") return e.preventDefault(), onSave();
    if (e.key !== "Tab" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    const ta = e.currentTarget;
    // Indent like the file does: tab, 4 or 2 spaces.
    const m = /^([ \t]+)\S/m.exec(ta.value);
    const ind = m?.[1][0] === "\t" ? "\t" : m?.[1].length === 4 ? "    " : "  ";
    // execCommand keeps the browser's undo stack; fall back to a manual splice.
    if (!document.execCommand?.("insertText", false, ind)) {
      const { selectionStart: a, selectionEnd: b } = ta;
      onChange(ta.value.slice(0, a) + ind + ta.value.slice(b));
      requestAnimationFrame(() => ta.setSelectionRange(a + ind.length, a + ind.length));
    }
  };
  return (
    <div className={`code-editor${on ? "" : " plain"}`}>
      {on && <pre ref={pre} aria-hidden dangerouslySetInnerHTML={{ __html: html }} />}
      <textarea
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={keyDown}
        onScroll={(e) => {
          if (pre.current) (pre.current.scrollTop = e.currentTarget.scrollTop), (pre.current.scrollLeft = e.currentTarget.scrollLeft);
        }}
      />
    </div>
  );
}
