import { describe, expect, it } from "vitest";
import * as net from "node:net";
import { parseGreeting, parseRequest, socks5Handshake } from "../src/features/socks5";
import { formatHostPort, isLoopbackHost, validateSpec } from "../src/features/tunnelEngine";

const req = (atyp: number, addr: number[], port: number, cmd = 1): Buffer =>
  Buffer.from([5, cmd, 0, atyp, ...addr, port >> 8, port & 0xff]);

describe("SOCKS5 parsing", () => {
  it("greeting: accepts no-auth, rejects auth-only, waits for more bytes", () => {
    expect(parseGreeting(Buffer.from([5]))).toEqual({ status: "incomplete" });
    expect(parseGreeting(Buffer.from([5, 2, 2]))).toEqual({ status: "incomplete" });
    const ok = parseGreeting(Buffer.from([5, 2, 2, 0]));
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") {
      expect(ok.consumed).toBe(4);
      expect([...ok.reply]).toEqual([5, 0]);
    }
    const auth = parseGreeting(Buffer.from([5, 1, 2]));
    expect(auth.status).toBe("error");
    if (auth.status === "error") expect([...auth.reply!]).toEqual([5, 0xff]);
    expect(parseGreeting(Buffer.from([4, 1, 0])).status).toBe("error");
  });

  it("request: IPv4, domain, IPv6", () => {
    expect(parseRequest(req(1, [10, 0, 0, 1], 8080))).toMatchObject({ status: "ok", host: "10.0.0.1", port: 8080, consumed: 10 });
    const dom = Buffer.concat([Buffer.from([5, 1, 0, 3, 9]), Buffer.from("localhost"), Buffer.from([0, 80])]);
    expect(parseRequest(dom)).toMatchObject({ status: "ok", host: "localhost", port: 80, consumed: dom.length });
    const v6 = [...Array(15).fill(0), 1];
    expect(parseRequest(req(4, v6, 22))).toMatchObject({ status: "ok", host: "::1", port: 22 });
    const v6b = [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5];
    expect(parseRequest(req(4, v6b, 443))).toMatchObject({ host: "2001:db8::5" });
  });

  it("request: incomplete, unsupported command, bad address type, bad domain", () => {
    expect(parseRequest(req(1, [10, 0, 0, 1], 8080).subarray(0, 9))).toEqual({ status: "incomplete" });
    expect(parseRequest(Buffer.from([5, 1, 0, 3, 9, 0x6c]))).toEqual({ status: "incomplete" });
    const bind = parseRequest(req(1, [1, 2, 3, 4], 1, 2));
    expect(bind.status).toBe("error");
    if (bind.status === "error") expect(bind.reply![1]).toBe(7);
    const atyp = parseRequest(Buffer.from([5, 1, 0, 9, 0, 0]));
    if (atyp.status === "error") expect(atyp.reply![1]).toBe(8);
    else expect.fail("expected error");
    const ctl = Buffer.concat([Buffer.from([5, 1, 0, 3, 3]), Buffer.from("a\nb"), Buffer.from([0, 80])]);
    expect(parseRequest(ctl).status).toBe("error");
  });

  it("handshake over a socket, with pipelined data after the request", async () => {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    const got = new Promise<{ host: string; port: number; rest: Buffer }>((resolve, reject) => {
      server.once("connection", (s) => socks5Handshake(s).then(resolve, reject).finally(() => s.destroy()));
    });
    const c = net.connect(port, "127.0.0.1");
    const replies: Buffer[] = [];
    c.on("data", (d) => replies.push(d));
    // Split across writes to exercise buffering.
    c.write(Buffer.from([5, 1]));
    await new Promise((r) => setTimeout(r, 20));
    c.write(Buffer.concat([Buffer.from([0]), Buffer.from([5, 1, 0, 3, 4]), Buffer.from("host"), Buffer.from([0x1f, 0x90]), Buffer.from("GET")]));
    const r = await got;
    await new Promise((res) => setTimeout(res, 50));
    expect(r.host).toBe("host");
    expect(r.port).toBe(8080);
    expect(r.rest.toString()).toBe("GET");
    expect([...Buffer.concat(replies)].slice(0, 2)).toEqual([5, 0]);
    c.destroy();
    server.close();
  });
});

describe("tunnel helpers", () => {
  it("knows loopback addresses", () => {
    for (const h of ["127.0.0.1", "localhost", "::1", "[::1]", "127.1.2.3"]) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["0.0.0.0", "::", "192.168.1.5", "example.com"]) expect(isLoopbackHost(h)).toBe(false);
  });
  it("formats and validates", () => {
    expect(formatHostPort("::1", 80)).toBe("[::1]:80");
    expect(formatHostPort("a", 1)).toBe("a:1");
    expect(validateSpec({ id: "x", kind: "dynamic", bindHost: "127.0.0.1", bindPort: 1080 })).toBeUndefined();
    expect(validateSpec({ id: "x", kind: "local", bindHost: "127.0.0.1", bindPort: 0 })).toMatch(/target/);
    expect(validateSpec({ id: "x", kind: "local", bindHost: "127.0.0.1", bindPort: 70000, targetHost: "a", targetPort: 1 })).toMatch(/port/);
  });
});
