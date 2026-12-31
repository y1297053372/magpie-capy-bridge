export const DEFAULT_MAX_ENTRIES = 128;

export class MemoryCache {
  entries = new Map;
  now;
  maxEntries;
  constructor(now = Date.now, maxEntries = DEFAULT_MAX_ENTRIES) {
    this.now = now;
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.max(1, Math.floor(maxEntries)) : DEFAULT_MAX_ENTRIES;
  }
  get(key) {
    const hit = this.entries.get(key);
    if (!hit)
      return;
    const now = this.now();
    if (!Number.isFinite(now) || hit.expiresAt <= now) {
      this.entries.delete(key);
      return;
    }
    return hit.value;
  }
  set(key, value, ttlMs) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0)
      return;
    const now = this.now();
    const expiresAt = now + ttlMs;
    if (!Number.isFinite(now) || !Number.isFinite(expiresAt))
      return;
    this.sweep(now);
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries)
      this.entries.delete(this.entries.keys().next().value);
    this.entries.set(key, { value, expiresAt });
  }
  delete(key) {
    this.entries.delete(key);
  }
  clear() {
    this.entries.clear();
  }
  sweep(now) {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now)
        this.entries.delete(key);
    }
  }
}
