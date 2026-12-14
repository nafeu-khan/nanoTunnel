// authorizeKeyCommand runs in the user's login shell on the server: check it for real in sh
// against a throwaway $HOME (missing files, a file without a final newline, duplicates, modes).
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authorizeKeyCommand, keyComment } from "../src/features/keySetup";

const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIO3BB0r6PEcu4JJD5KIUFEMVsBrbvxyATXNOT1z70ioI nanotunnel-web-1";
let home: string;
const run = (cmd: string) => execFileSync("sh", ["-c", cmd], { env: { ...process.env, HOME: home }, encoding: "utf8" });
const ak = () => path.join(home, ".ssh", "authorized_keys");

beforeEach(() => (home = fs.mkdtempSync(path.join(os.tmpdir(), "nt-ak-"))));
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("authorizeKeyCommand", () => {
  it("creates ~/.ssh and authorized_keys with owner-only modes", () => {
    expect(run(authorizeKeyCommand(PUB))).toContain("NT_KEY_OK");
    expect(fs.readFileSync(ak(), "utf8")).toBe(`${PUB}\n`);
    expect(fs.statSync(path.join(home, ".ssh")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(ak()).mode & 0o777).toBe(0o600);
  });

  it("never glues onto a last line without newline, and adds the key only once", () => {
    fs.mkdirSync(path.join(home, ".ssh"));
    fs.writeFileSync(ak(), "ssh-ed25519 AAAAexisting me@laptop");
    run(authorizeKeyCommand(PUB));
    run(authorizeKeyCommand(PUB));
    expect(fs.readFileSync(ak(), "utf8")).toBe(`ssh-ed25519 AAAAexisting me@laptop\n${PUB}\n`);
  });

  it("refuses anything that is not a plain ed25519 public key line", () => {
    expect(() => authorizeKeyCommand(`${PUB}'; rm -rf ~; echo '`)).toThrow();
    expect(() => authorizeKeyCommand("ssh-rsa AAAAB3 x")).toThrow();
    expect(() => authorizeKeyCommand(`${PUB}\nssh-ed25519 AAAA y`)).toThrow();
  });

  it("key comments are safe for the check above", () => {
    expect(keyComment("web 1 (prod)")).toBe("nanotunnel-web-1-prod");
    expect(keyComment("'; rm -rf /")).toBe("nanotunnel-rm-rf");
    expect(keyComment("***")).toBe("nanotunnel-server");
  });
});
