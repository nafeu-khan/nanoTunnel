// ~/.ssh/config parsing (import), desktop-style export, and the Remote-SSH hand-off config.
import * as os from "node:os";
import { describe, expect, it } from "vitest";
import type { ServerProfile } from "../src/core/types";
import { _test } from "../src/features/importExport";
import {
  assertToken,
  configPath,
  exportSshConfig,
  handoffAlias,
  handoffBlock,
  hostMatches,
  knownHostsLines,
  mainConfig,
  parseSshConfig,
  splitArgs,
} from "../src/features/sshConfig";

const CONFIG = `
# comment
User globaluser

Host jump
    HostName j.example
    Port 2200

Host web web-alias
    HostName=10.0.0.5
    User deploy
    IdentityFile "~/.ssh/My Key"
    ProxyJump jump

Host *.internal !secret.internal
    User internal

Host db.internal
    Port 5022

Host *
    IdentityFile ~/.ssh/id_default
    User fallback

Match host foo
    User matchuser

Host chain
    ProxyJump jump,web
`;

describe("ssh config parsing", () => {
  it("resolves first-value-wins across matching blocks and skips wildcards", () => {
    const hosts = parseSshConfig(CONFIG);
    expect(hosts.map((h) => h.alias)).toEqual(["jump", "web", "db.internal", "chain"]);
    const [jump, web, db, chain] = hosts;
    expect(jump).toMatchObject({ hostName: "j.example", port: 2200, user: "globaluser", identityFile: "~/.ssh/id_default" });
    expect(web).toMatchObject({ hostName: "10.0.0.5", port: 22, user: "globaluser", identityFile: "~/.ssh/My Key", proxyJump: "jump" });
    expect(db).toMatchObject({ hostName: "db.internal", port: 5022 });
    expect(chain.proxyJump).toBe("jump,web");
  });

  it("host patterns with negation", () => {
    expect(hostMatches(["*.internal", "!secret.internal"], "db.internal")).toBe(true);
    expect(hostMatches(["*.internal", "!secret.internal"], "secret.internal")).toBe(false);
    expect(hostMatches(["a?c"], "ABC")).toBe(true);
    expect(hostMatches(["web,db"], "db")).toBe(true);
  });

  it("Include files are spliced in", () => {
    const hosts = parseSshConfig("Include conf.d/*\nHost top\n  User t\n", { readInclude: (p) => (p === "conf.d/*" ? ["Host inc\n  HostName inc.example\n  User i\n"] : []) });
    expect(hosts.map((h) => [h.alias, h.hostName, h.user])).toEqual([
      ["inc", "inc.example", "i"],
      ["top", "top", "t"],
    ]);
  });

  it("quoted arguments", () => {
    expect(splitArgs(`"a b" c 'd e'`)).toEqual(["a b", "c", "d e"]);
  });

  it("import maps ProxyJump to jumpVia, expands ~, warns on chains", () => {
    const { servers, warnings } = _test.sshConfigCandidates(CONFIG, "/tmp/.ssh");
    const by = (n: string) => servers.find((s) => s.name === n)!;
    expect(by("web").jumpVia).toBe(by("jump").id);
    expect(by("web").keyRef?.path).toBe(`${os.homedir()}/.ssh/My Key`);
    expect(by("web").auth).toBe("key");
    expect(by("chain").jumpVia).toBeUndefined();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/chain/);
  });
});

describe("export (desktop style)", () => {
  const s = (id: string, name: string, host: string, extra: Partial<ServerProfile> = {}): ServerProfile => ({ id, name, host, port: 22, user: "root", auth: "password", ...extra });
  it("same blocks as the desktop's ssh_config()", () => {
    const out = exportSshConfig([
      s("a", "Jump Box", "j.example", { port: 2200 }),
      s("b", "web", "10.0.0.5", { jumpVia: "a", auth: "key", keyRef: { path: "/home/me/My Keys/id_ed25519" }, group: "prod" }),
      s("c", "web", "10.0.0.6", { jumpVia: "missing" }),
    ]);
    expect(out).toContain("Host Jump-Box\n    HostName j.example\n    Port 2200\n    User root\n");
    expect(out).toContain("# group: prod\nHost web\n    HostName 10.0.0.5\n");
    expect(out).toContain('    IdentityFile "/home/me/My Keys/id_ed25519"\n    ProxyJump Jump-Box\n');
    expect(out).toContain("Host web-2\n    HostName 10.0.0.6\n    Port 22\n    User root\n");
    expect(out.match(/ProxyJump/g)?.length).toBe(1);
    // Parses back.
    expect(parseSshConfig(out).map((h) => h.alias)).toEqual(["Jump-Box", "web", "web-2"]);
  });
});

describe("hand-off config", () => {
  it("generates a strict block with agent, jump and pinned known_hosts", () => {
    const b = handoffBlock({
      alias: handoffAlias("1a2b3c4d-5e6f-4000-8000-000000000000"),
      host: "10.0.0.5",
      port: 2222,
      user: "deploy",
      jumpAlias: "nanotunnel-99999999",
      identityAgent: "/tmp/nanotunnel-agent-x/agent.sock",
      identityFile: "C:\\Users\\Jo Doe\\keys\\k.pub",
      identitiesOnly: true,
      knownHostsFile: "/s/known_hosts",
      comment: "web\nInjected",
    });
    expect(b).toBe(
      [
        "# web Injected",
        "Host nanotunnel-1a2b3c4d",
        "    HostName 10.0.0.5",
        "    Port 2222",
        "    User deploy",
        "    ProxyJump nanotunnel-99999999",
        '    IdentityAgent "/tmp/nanotunnel-agent-x/agent.sock"',
        '    IdentityFile "C:/Users/Jo Doe/keys/k.pub"',
        "    IdentitiesOnly yes",
        '    UserKnownHostsFile "/s/known_hosts"',
        "    GlobalKnownHostsFile none",
        "    StrictHostKeyChecking yes",
        "    UpdateHostKeys no",
        "    CheckHostIP no",
        "",
      ].join("\n"),
    );
    // Round-trips through our own parser.
    expect(parseSshConfig(b)[0]).toMatchObject({ alias: "nanotunnel-1a2b3c4d", hostName: "10.0.0.5", port: 2222, user: "deploy", proxyJump: "nanotunnel-99999999" });
  });

  it("refuses values that could inject config lines", () => {
    expect(() => assertToken("evil\n  ProxyCommand x", "host")).toThrow();
    expect(() => assertToken("a b", "user")).toThrow();
    expect(() => configPath('/x"y')).toThrow();
    expect(() => handoffBlock({ alias: "a", host: "h", port: 22, user: "u;\nProxyCommand", identitiesOnly: false, knownHostsFile: "/k" })).toThrow();
    expect(configPath("\\\\.\\pipe\\nanotunnel-agent-ab")).toBe('"//./pipe/nanotunnel-agent-ab"');
  });

  it("known_hosts lines, bracketed for non-22 ports", () => {
    expect(
      knownHostsLines([
        { host: "h", port: 22, type: "ssh-ed25519", key: "AAAAC3Nz" },
        { host: "::1", port: 2222, type: "ecdsa-sha2-nistp256", key: "AAAAE2Vj" },
      ]),
    ).toBe("h ssh-ed25519 AAAAC3Nz\n[::1]:2222 ecdsa-sha2-nistp256 AAAAE2Vj\n");
    expect(() => knownHostsLines([{ host: "h", port: 22, type: "ssh-ed25519", key: "AA AA" }])).toThrow();
  });

  it("main file includes window files first, then the user's config unconditionally", () => {
    const m = mainConfig("/g/hosts/*.conf", "~/.ssh/config");
    expect(m).toContain('Include "/g/hosts/*.conf"\n');
    expect(m.indexOf("hosts/*.conf")).toBeLessThan(m.indexOf("Match all\nInclude \"~/.ssh/config\""));
    expect(mainConfig("/g/hosts/*.conf")).not.toContain("Match all");
  });

  it("aliases are short and safe", () => {
    expect(handoffAlias("ABCDEF12-3456")).toBe("nanotunnel-abcdef12");
    expect(handoffAlias("--")).toBe("nanotunnel-server");
  });
});
