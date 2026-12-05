// localStorage keys were renamed from `ops.*` to `nanotunnel.*`. Reading a key falls back to its
// old name once and moves the value over (copy to the new key, remove the old one), so saved
// preferences survive the rename. Every access is guarded: blocked storage just means "nothing saved".

/** `localStorage.getItem(key)`, migrating a value saved under `legacyKey` by older versions. */
export function getItemMigrated(key: string, legacyKey: string): string | null {
  try {
    const v = localStorage.getItem(key);
    if (v !== null) return v;
    const old = localStorage.getItem(legacyKey);
    if (old === null) return null;
    try {
      localStorage.setItem(key, old);
      localStorage.removeItem(legacyKey);
    } catch {
      /* could not move it: keep the old key, still use its value */
    }
    return old;
  } catch {
    return null;
  }
}

/** `localStorage.getItem(key)`, or null when storage is blocked. */
export function getItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** `localStorage.setItem(key, value)`; does nothing when storage is blocked or full. */
export function setItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode etc. */
  }
}
