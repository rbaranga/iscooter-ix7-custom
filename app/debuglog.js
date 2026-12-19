// Local debug log. Off by default; switched on in Settings (flag kept in localStorage).
// Keeps a ring buffer in memory and mirrors it to localStorage (debounced) so a log
// survives a page reload or an Android tab kill. Nothing leaves the device unless the
// user downloads the file.

const FLAG_KEY = 'ix7.debug.enabled';
const DATA_KEY = 'ix7.debug.lines';
const MAX_LINES = 20000; // about 2 MB: a full ride with every changed frame
const SAVE_DELAY_MS = 3000;

function store() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

export class DebugLog {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.lines = [];
    this.enabled = false;
    this._saveTimer = null;
    this._listeners = new Set();
    const s = store();
    if (s) {
      this.enabled = s.getItem(FLAG_KEY) === '1';
      try { this.lines = JSON.parse(s.getItem(DATA_KEY) || '[]'); } catch { this.lines = []; }
    }
  }

  onChange(cb) { this._listeners.add(cb); return () => this._listeners.delete(cb); }
  _emit() { this._listeners.forEach((cb) => { try { cb(this); } catch { /* ignore */ } }); }

  setEnabled(on) {
    this.enabled = !!on;
    const s = store();
    if (s) s.setItem(FLAG_KEY, this.enabled ? '1' : '0');
    if (this.enabled) this.log('log', 'debug log enabled');
    this._emit();
  }

  // Cheap no-op while disabled, so call sites need no guard.
  log(cat, msg, data) {
    if (!this.enabled) return;
    let line = `${new Date(this.now()).toISOString()} [${cat}] ${msg}`;
    if (data !== undefined) {
      try { line += ' ' + (typeof data === 'string' ? data : JSON.stringify(data)); } catch { /* ignore */ }
    }
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
    this._scheduleSave();
    this._emit();
  }

  clear() {
    this.lines = [];
    this.flush();
    this._emit();
  }

  toText() {
    const head = [
      'iX7 Pro cockpit debug log',
      `exported ${new Date(this.now()).toISOString()}`,
      typeof navigator !== 'undefined' ? `agent ${navigator.userAgent}` : '',
      `lines ${this.lines.length}`,
      '',
    ].filter((l, i) => i !== 2 || l);
    return head.concat(this.lines).join('\n') + '\n';
  }

  download() {
    const blob = new Blob([this.toText()], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ix7-debug-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}.log`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  _scheduleSave() {
    if (this._saveTimer || !store()) return;
    this._saveTimer = setTimeout(() => this.flush(), SAVE_DELAY_MS);
    if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref();
  }

  flush() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    const s = store();
    if (!s) return;
    try { s.setItem(DATA_KEY, JSON.stringify(this.lines)); } catch { /* quota: keep memory copy */ }
  }
}

export const debugLog = new DebugLog();
