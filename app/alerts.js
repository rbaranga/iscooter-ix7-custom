// Phone alerts (vibration, notification, beep) and the parked guard.
// Limits of a web app: it can only alert while this page is open (screen on or the app in the
// foreground). It cannot watch the scooter or the phone sensors from the background.

export async function requestNotificationPermission() {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'default') {
    try { return await Notification.requestPermission(); } catch { return 'denied'; }
  }
  return Notification.permission;
}

function beep() {
  try {
    const Ctx = typeof AudioContext !== 'undefined' ? AudioContext : (typeof webkitAudioContext !== 'undefined' ? webkitAudioContext : null);
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.value = 880;
    osc.connect(ctx.destination);
    osc.start();
    setTimeout(() => { osc.stop(); ctx.close?.(); }, 700);
  } catch { /* no audio */ }
}

// title/body: shown in the notification. Returns which channels were used.
export async function alertUser(title, body = '') {
  const used = [];
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    if (navigator.vibrate([400, 150, 400, 150, 800])) used.push('vibrate');
  }
  beep();
  used.push('beep');
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      const reg = typeof navigator !== 'undefined' && navigator.serviceWorker ? await navigator.serviceWorker.getRegistration() : null;
      if (reg && reg.showNotification) await reg.showNotification(title, { body, tag: 'ix7-alert', renotify: true, vibrate: [400, 150, 400] });
      else new Notification(title, { body, tag: 'ix7-alert' });
      used.push('notification');
    } catch { /* blocked */ }
  }
  return used;
}

// Parked guard: armed only while the scooter reports "locked" (parked mode) and the guard is switched on.
// It never arms by itself. When the scooter is moved while locked (phone motion or scooter speed) it
// alerts once, then waits COOLDOWN_MS. The scooter's own alarm and wheel lock are separate.
export class ParkGuard {
  constructor({ settleMs = 3000, moveMs2 = 1.2, needSamples = 3, cooldownMs = 20000, onTrigger } = {}) {
    Object.assign(this, { settleMs, moveMs2, needSamples, cooldownMs, onTrigger });
    this.enabled = false;
    this.locked = false;
    this.armed = false;
    this.speedKmh = 0;
    this._lockedSince = null;
    this._hits = 0;
    this._cooldownUntil = 0;
  }

  setEnabled(on) { this.enabled = !!on; this._reset(); }

  setLocked(locked, t = Date.now()) {
    locked = !!locked;
    if (locked === this.locked) return;
    this.locked = locked;
    this._lockedSince = locked ? t : null;
    this._reset();
  }

  _reset() { this.armed = false; this._hits = 0; }

  _update(t) {
    if (!this.enabled || !this.locked) { this.armed = false; return false; }
    // short settle time after locking: your own hands are still on the scooter
    if (!this.armed && this._lockedSince !== null && t - this._lockedSince >= this.settleMs) this.armed = true;
    return this.armed && t >= this._cooldownUntil;
  }

  _fire(t, info) {
    this._hits = 0;
    this._cooldownUntil = t + this.cooldownMs;
    if (this.onTrigger) this.onTrigger({ t, ...info });
  }

  setSpeed(kmh, t = Date.now()) {
    this.speedKmh = kmh;
    if (this._update(t) && kmh > 0.5) this._fire(t, { speed: kmh, mag: 0 });
  }

  // magnitude of the acceleration without gravity (m/s^2), t in ms
  addMotion(mag, t = Date.now()) {
    if (!this._update(t)) return;
    if (mag > this.moveMs2) {
      if (++this._hits >= this.needSamples) this._fire(t, { mag });
    } else {
      this._hits = 0;
    }
  }
}
