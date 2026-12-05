// Hand-off files: layout, permissions, and that real OpenSSH (`ssh -G`) resolves them as intended.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Core, VaultData } from "../src/core/types";
import { Handoff } from "../src/features/remoteSsh";

const hasSsh = (() => {
  try {
    execFileSync("ssh", ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const vault = (): VaultData => ({
  version: 1,
  servers: [
    { id: "aaaaaaaa-1", name: "jump", host: "j.example", port: 2200, user: "ops", auth: "password" },
    { id: "bbbbbbbb-2", name: "web", host: "10.0.0.5", port: 22, user: "deploy", auth: "key", keyRef: { vaultKeyId: "k1" }, jumpVia: "aaaaaaaa-1" },
    { id: "cccccccc-3", name: "other", host: "o.example", port: 22, user: "x", auth: "key", keyRef: { path: "~/.ssh/id_other" } },
  ],
  secrets: { "aaaaaaaa-1": { password: "never-written" } },
  keys: [{ id: "k1", name: "vault key", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----", publicKey: `ssh-ed25519 ${KEY} vault` }],
  hostKeys: {
    "j.example:2200": [{ type: "ssh-ed25519", fingerprint: "SHA256:x", key: KEY }],
    "10.0.0.5:22": [{ type: "ssh-ed25519", fingerprint: "SHA256:y", key: KEY }],
  },
});

describe("Remote-SSH hand-off files", () => {
  let dir = "";
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function make(): Handoff {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nt-handoff-"));
    const core = { context: { globalStorageUri: { fsPath: dir } }, log: { info() {}, warn() {}, error() {} } } as unknown as Core;
    return new Handoff(core);
  }

  it("writes only the opened server + its jump host, no secrets, owner-only", async () => {
    const h = make();
    (h as unknown as { opened: Set<string> }).opened.add("bbbbbbbb-2");
    (h as unknown as { writeMain(p: unknown): void }).writeMain({ mode: "configFile", configFile: null });
    await h.writeWindowFiles(vault(), "/tmp/nanotunnel-agent-x/agent.sock");
    const conf = fs.readFileSync(h.windowConf, "utf8");
    expect(conf).toContain("Host nanotunnel-bbbbbbbb\n");
    expect(conf).toContain("    ProxyJump nanotunnel-aaaaaaaa\n");
    expect(conf).toContain("Host nanotunnel-aaaaaaaa\n");
    expect(conf).not.toContain("o.example");
    const all = [h.mainFile, h.windowConf, h.windowKnownHosts, ...fs.readdirSync(h.keysDir).map((f) => path.join(h.keysDir, f))];
    for (const f of all) {
      const t = fs.readFileSync(f, "utf8");
      expect(t).not.toContain("never-written");
      expect(t).not.toContain("PRIVATE KEY");
      if (process.platform !== "win32") expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    }
    if (process.platform !== "win32") expect(fs.statSync(h.dir).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(h.windowKnownHosts, "utf8")).toBe(`10.0.0.5 ssh-ed25519 ${KEY}\n[j.example]:2200 ssh-ed25519 ${KEY}\n`);
    h.removeWindowFiles();
    expect(fs.existsSync(h.windowConf)).toBe(false);
  });

  it.skipIf(!hasSsh)("OpenSSH resolves the generated config (ssh -G)", async () => {
    const h = make();
    (h as unknown as { opened: Set<string> }).opened.add("bbbbbbbb-2");
    (h as unknown as { writeMain(p: unknown): void }).writeMain({ mode: "include", configFile: null });
    await h.writeWindowFiles(vault(), "/tmp/nanotunnel-agent-x/agent.sock");
    const g = execFileSync("ssh", ["-G", "-F", h.mainFile, "nanotunnel-bbbbbbbb"], { encoding: "utf8" });
    const opt = (k: string) => g.split("\n").filter((l) => l.startsWith(`${k} `)).map((l) => l.slice(k.length + 1));
    expect(opt("hostname")).toEqual(["10.0.0.5"]);
    expect(opt("user")).toEqual(["deploy"]);
    expect(opt("proxyjump")).toEqual(["nanotunnel-aaaaaaaa"]);
    expect(opt("identityagent")).toEqual(["/tmp/nanotunnel-agent-x/agent.sock"]);
    expect(opt("identitiesonly")).toEqual(["yes"]);
    expect(opt("stricthostkeychecking")).toEqual(["true"]);
    expect(opt("userknownhostsfile")[0]).toBe(h.windowKnownHosts);
    expect(opt("identityfile")[0]).toMatch(/keys\/k1\.pub$/);
    const j = execFileSync("ssh", ["-G", "-F", h.mainFile, "nanotunnel-aaaaaaaa"], { encoding: "utf8" });
    expect(j).toContain("port 2200\n");
    expect(j).toContain("hostname j.example\n");
  });

  it("refuses a jump loop", () => {
    const h = make();
    const d = vault();
    d.servers[0].jumpVia = "bbbbbbbb-2";
    expect(() => h.chain(d, d.servers[1])).toThrow(/loop/);
  });
});
