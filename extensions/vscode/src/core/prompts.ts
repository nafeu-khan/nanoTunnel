// Interactive auth prompts (injectable so the connection core is testable without VS Code UI).
import * as vscode from "vscode";
import type { ServerProfile } from "./types";

export interface SecretAnswer {
  secret: string;
  /** Store it in the encrypted vault after a successful login. */
  remember: boolean;
}

export interface AuthPrompts {
  password(server: ServerProfile, opts: { retry: boolean }): Promise<SecretAnswer | undefined>;
  passphrase(server: ServerProfile, keyLabel: string, opts: { retry: boolean }): Promise<SecretAnswer | undefined>;
  keyboardInteractive(
    server: ServerProfile,
    name: string,
    instructions: string,
    prompts: { prompt: string; echo: boolean }[],
  ): Promise<string[] | undefined>;
}

/**
 * Password input with a "remember in vault" toggle (a checkbox-like button on the input box,
 * since a QuickPick cannot mask what is typed).
 */
function askSecret(title: string, prompt: string): Promise<SecretAnswer | undefined> {
  return new Promise((resolve) => {
    const box = vscode.window.createInputBox();
    let remember = false;
    let done = false;
    const btn = (): vscode.QuickInputButton => ({
      iconPath: new vscode.ThemeIcon(remember ? "pass-filled" : "circle-large-outline"),
      tooltip: remember ? "Remember in vault: ON (click to turn off)" : "Remember in vault: OFF (click to turn on)",
    });
    const refresh = () => {
      box.buttons = [btn()];
      box.prompt = `${prompt} — remember in encrypted vault: ${remember ? "yes" : "no"} (toggle with the button)`;
    };
    box.title = title;
    box.password = true;
    box.ignoreFocusOut = true;
    refresh();
    const subs = [
      box.onDidTriggerButton(() => {
        remember = !remember;
        refresh();
      }),
      box.onDidAccept(() => {
        done = true;
        const v = box.value;
        box.hide();
        resolve(v ? { secret: v, remember } : undefined);
      }),
      box.onDidHide(() => {
        subs.forEach((s) => s.dispose());
        box.dispose();
        if (!done) resolve(undefined);
      }),
    ];
    box.show();
  });
}

const who = (s: ServerProfile) => `${s.user}@${s.host}${s.port !== 22 ? `:${s.port}` : ""}`;

export const vscodeAuthPrompts: AuthPrompts = {
  password: (s, o) => askSecret(`Password for ${who(s)}`, o.retry ? "Authentication failed, try again" : "Password"),
  passphrase: (s, label, o) =>
    askSecret(`Passphrase for key ${label} (${s.name})`, o.retry ? "Wrong passphrase, try again" : "Key passphrase"),
  keyboardInteractive: async (s, name, instructions, prompts) => {
    const answers: string[] = [];
    for (const p of prompts) {
      const v = await vscode.window.showInputBox({
        title: name || `Login to ${who(s)}`,
        prompt: [instructions, p.prompt].filter(Boolean).join(" — "),
        password: !p.echo,
        ignoreFocusOut: true,
      });
      if (v === undefined) return undefined;
      answers.push(v);
    }
    return answers;
  },
};
