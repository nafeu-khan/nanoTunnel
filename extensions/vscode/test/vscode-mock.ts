// Minimal stand-in for the `vscode` module under vitest (aliased in vitest.config.ts).
// Only what core/ needs at import/runtime; UI calls are no-ops unless a test overrides them.
type Listener<T> = (e: T) => unknown;

export class EventEmitter<T> {
  private listeners = new Set<Listener<T>>();
  event = (l: Listener<T>) => {
    this.listeners.add(l);
    return { dispose: () => this.listeners.delete(l) };
  };
  fire(e: T): void {
    for (const l of [...this.listeners]) l(e);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export class Disposable {
  constructor(private readonly fn: () => void) {}
  dispose(): void {
    this.fn();
  }
}

export class ThemeIcon {
  constructor(
    readonly id: string,
    readonly color?: unknown,
  ) {}
}
export class ThemeColor {
  constructor(readonly id: string) {}
}

export const Uri = {
  file: (fsPath: string) => ({ fsPath, scheme: "file", path: fsPath }),
  joinPath: (u: { fsPath: string }, ...p: string[]) => ({ fsPath: [u.fsPath, ...p].join("/"), scheme: "file" }),
};
export class RelativePattern {
  constructor(
    readonly base: unknown,
    readonly pattern: string,
  ) {}
}

const noopDisposable = { dispose: () => undefined };
export const workspace = {
  getConfiguration: () => ({ get: <T>(_k: string, d: T) => d }),
  onDidChangeConfiguration: () => noopDisposable,
  createFileSystemWatcher: () => {
    throw new Error("no watcher in tests");
  },
};

export const window = {
  showWarningMessage: async () => undefined,
  showErrorMessage: async () => undefined,
  showInformationMessage: async () => undefined,
  showInputBox: async () => undefined,
  showQuickPick: async () => undefined,
  setStatusBarMessage: () => noopDisposable,
  createOutputChannel: () => ({ appendLine: () => undefined, dispose: () => undefined }),
};

export const commands = {
  registerCommand: () => noopDisposable,
  executeCommand: async () => undefined,
};

export const env = { clipboard: { writeText: async () => undefined } };
