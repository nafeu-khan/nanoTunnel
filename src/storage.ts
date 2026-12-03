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
