// The ssh-agent listener: a unix socket (mode 0600) in a fresh 0700 directory under the
// temp dir, or a Windows named pipe with a random name. Pure module (no vscode import);
// key lookup, confirmation and logging are supplied by the backend (agent.ts).
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  FAILURE,
  FrameDecoder,
  MSG,
  SUCCESS,
  decodeExtension,
  decodeSignRequest,
  encodeIdentitiesAnswer,
  encodeSignResponse,
  userFromSignData,
  type Identity,
} from "./agentProtocol";

export interface SignContext {
  blob: Buffer;
  data: Buffer;
  flags: number;
  /** Username from the userauth request being signed. */
  user?: string;
  /** Server host key from session-bind@openssh.com, when the client sent it. */
  hostKey?: Buffer;
}

export interface AgentBackend {
  identities(): Promise<Identity[]>;
  /** Signature blob, or undefined to answer FAILURE (refused, unknown key, ...). */
  sign(req: SignContext): Promise<Buffer | undefined>;
  onError?(err: unknown): void;
}

export class AgentServer {
  private server: net.Server | undefined;
  private dir: string | undefined;
  private readonly sockets = new Set<net.Socket>();
  /** Path to give to ssh (IdentityAgent) / SSH_AUTH_SOCK. */
  path = "";

  constructor(private readonly backend: AgentBackend) {}

  get listening(): boolean {
    return !!this.server?.listening;
  }

  async listen(): Promise<string> {
    if (this.server) return this.path;
    let p: string;
    if (process.platform === "win32") {
      p = `\\\\.\\pipe\\nanotunnel-agent-${crypto.randomBytes(16).toString("hex")}`;
    } else {
      // mkdtemp creates the directory with mode 0700; chmod again in case of an odd umask.
      this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "nanotunnel-agent-"));
      fs.chmodSync(this.dir, 0o700);
      p = path.join(this.dir, "agent.sock");
    }
    const server = net.createServer({ allowHalfOpen: false }, (sock) => this.onClient(sock));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(p, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") fs.chmodSync(p, 0o600);
    server.on("error", (e) => this.backend.onError?.(e));
    this.server = server;
    this.path = p;
    return p;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (this.dir) {
      try {
        fs.rmSync(this.dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
      this.dir = undefined;
    }
    this.path = "";
  }

  private onClient(sock: net.Socket): void {
    this.sockets.add(sock);
    const decoder = new FrameDecoder();
    let hostKey: Buffer | undefined;
    // Requests are answered strictly in order (the protocol has no request ids).
    let chain: Promise<void> = Promise.resolve();
    const reply = (b: Buffer) => {
      if (!sock.destroyed) sock.write(b);
    };
    sock.on("data", (chunk) => {
      let msgs;
      try {
        msgs = decoder.push(chunk);
      } catch (e) {
        this.backend.onError?.(e);
        sock.destroy();
        return;
      }
      for (const m of msgs) {
        chain = chain.then(async () => {
          try {
            switch (m.type) {
              case MSG.REQUEST_IDENTITIES:
                reply(encodeIdentitiesAnswer(await this.backend.identities()));
                return;
              case MSG.SIGN_REQUEST: {
                const req = decodeSignRequest(m.body);
                const sig = await this.backend.sign({ ...req, user: userFromSignData(req.data), hostKey });
                reply(sig ? encodeSignResponse(sig) : FAILURE);
                return;
              }
              case MSG.EXTENSION: {
                const ext = decodeExtension(m.body);
                if (ext.name === "session-bind@openssh.com" && ext.hostKey) {
                  hostKey = Buffer.from(ext.hostKey);
                  reply(SUCCESS);
                } else reply(FAILURE);
                return;
              }
              default:
                reply(FAILURE);
            }
          } catch (e) {
            this.backend.onError?.(e);
            reply(FAILURE);
          }
        });
      }
    });
    sock.on("error", () => sock.destroy());
    sock.on("close", () => this.sockets.delete(sock));
  }
}
