function clone(value) {
  return value == null ? value : structuredClone(value);
}

class TtlCache {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.entries = new Map();
    this.inflight = new Map();
  }

  clear() {
    this.entries.clear();
    this.inflight.clear();
  }

  async getOrLoad(key, loader, { ttlMs = 15_000, staleTtlMs = 60_000 } = {}) {
    const now = this.now();
    const cached = this.entries.get(key);

    if (cached && cached.expiresAt > now) {
      return {
        data: clone(cached.data),
        fetchedAt: cached.fetchedAt,
        cacheState: 'fresh'
      };
    }

    if (this.inflight.has(key)) {
      return this.inflight.get(key);
    }

    const request = (async () => {
      try {
        const loaded = await loader();
        const fetchedAt = Number.isFinite(loaded?.fetchedAt) ? loaded.fetchedAt : this.now();
        const data = loaded && Object.hasOwn(loaded, 'data') ? loaded.data : loaded;
        this.entries.set(key, {
          data: clone(data),
          fetchedAt,
          expiresAt: this.now() + Math.max(0, ttlMs),
          staleUntil: this.now() + Math.max(0, ttlMs) + Math.max(0, staleTtlMs)
        });
        return { data: clone(data), fetchedAt, cacheState: 'fresh' };
      } catch (error) {
        const failedAt = this.now();
        if (cached && cached.staleUntil > failedAt) {
          return {
            data: clone(cached.data),
            fetchedAt: cached.fetchedAt,
            cacheState: 'stale',
            warning: {
              code: 'stale_cache_used',
              provider: error.provider || 'unknown'
            }
          };
        }
        throw error;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, request);
    return request;
  }
}

module.exports = { TtlCache };
