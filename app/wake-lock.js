// Screen Wake Lock. Acquired while connected/riding (spec R9).
// No-op in environments without navigator.wakeLock (Node, non-HTTPS).

export const wakeLock = {
  lock: null,
  active: false,

  async acquire() {
    if (this.active) return;
    if (typeof navigator !== 'undefined' && navigator.wakeLock) {
      try {
        this.lock = await navigator.wakeLock.request('screen');
        this.active = true;
        this.lock.addEventListener('release', () => { this.active = false; this.lock = null; });
      } catch (err) {
        // Wake lock not available; non-fatal
        this.active = false;
      }
    }
  },

  async release() {
    if (this.lock) {
      try { await this.lock.release(); } catch (err) { /* ignore */ }
      this.lock = null;
    }
    this.active = false;
  },
};
