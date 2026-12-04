import { invoke } from "@tauri-apps/api/core";
import { promptText } from "./promptText";

/**
 * sudo for admin actions. The password is checked on the server and then held
 * by the Rust side for this connection only (memory, zeroized on disconnect or
 * "Forget"); it never comes back to the webview and is never stored.
 */

export type SudoMode = "root" | "no_password" | "password" | "missing";
export type SudoStatus = { mode: SudoMode; hasPassword: boolean };

export const sudoApi = {
  status: (serverId: string) => invoke<SudoStatus>("sudo_status", { serverId }),
  setPassword: (serverId: string, password: string) => invoke<void>("sudo_set_password", { serverId, password }),
  forget: (serverId: string) => invoke<void>("sudo_forget", { serverId }),
};

const NEED = "SUDO_PASSWORD_REQUIRED:";
const WRONG = "SUDO_WRONG_PASSWORD:";

/** Thrown when the user cancels the password prompt; callers can ignore it. */
export class SudoCancelled extends Error {
  constructor() {
    super("cancelled");
  }
}
export const isSudoCancelled = (e: unknown) => e instanceof SudoCancelled;

const text = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e));
/** Error text without the internal SUDO_* markers. */
export const sudoErrText = (e: unknown) => text(e).replace(/^SUDO_[A-Z_]+:\s*/, "");

/** Ask for the password until the server accepts it (or the user cancels). */
async function askPassword(serverId: string, why?: string): Promise<boolean> {
  let msg = `${why ? `${why} ` : ""}Enter the sudo password for this server (kept in memory only, until you disconnect):`;
  for (;;) {
    const pw = await promptText(msg, { title: "sudo", ok: "Continue", password: true, validate: (v) => (v ? null : "Enter the password") });
    if (pw == null) return false;
    try {
      await sudoApi.setPassword(serverId, pw);
      return true;
    } catch (e) {
      if (!text(e).startsWith(WRONG)) throw new Error(sudoErrText(e));
      msg = "Wrong password, try again:";
    }
  }
}

/**
 * Run `fn` (which calls a command that uses sudo on the server). Asks for the
 * sudo password only when the server needs one and none is held; root users
 * and NOPASSWD rules never see a prompt. A password that stopped working is
 * forgotten by the backend and asked for again.
 */
export async function withSudo<T>(serverId: string, fn: () => Promise<T>, why?: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const st = await sudoApi.status(serverId);
    if (st.mode === "missing") throw new Error("sudo is not installed on this server (log in as root, or install sudo)");
    if (st.mode === "password" && !st.hasPassword && !(await askPassword(serverId, why))) throw new SudoCancelled();
    try {
      return await fn();
    } catch (e) {
      const t = text(e);
      if (attempt < 2 && (t.startsWith(NEED) || t.startsWith(WRONG))) continue;
      throw new Error(sudoErrText(e));
    }
  }
}

/** "Forget sudo password" action. */
export async function forgetSudo(serverId: string): Promise<void> {
  await sudoApi.forget(serverId);
}
