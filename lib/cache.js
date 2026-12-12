'use strict';

/**
 * Small in-memory TTL cache with a hard entry limit, safe for free hosting tiers.
 * Map keeps insertion order, so the first key is always the oldest entry.
 */
function createCache({ ttlMs, max, now = Date.now }) {
  const store = new Map();
  return {
    get(key) {
      const hit = store.get(key);
      if (!hit) return undefined;
      if (now() - hit.at >= ttlMs) {
        store.delete(key);
        return undefined;
      }
      return hit.value;
    },
    set(key, value) {
      store.delete(key);
      store.set(key, { at: now(), value });
      while (store.size > max) store.delete(store.keys().next().value);
    },
    get size() {
      return store.size;
    },
  };
}

module.exports = { createCache };
