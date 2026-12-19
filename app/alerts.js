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

// Parked guard: arms after the phone has been still for ARM_AFTER_MS (and the scooter, if known, is
// standing), triggers when it is moved or shaken, then waits COOLDOWN_MS before it can trigger again.
export class ParkGuard {
  constructor({ armAfterMs = 15000, moveMs2 = 1.2, stillMs2 = 0.3, needSamples = 3, cooldownMs = 20000, onTrigger } = {}) {
    Object.assign(this, { armAfterMs, moveMs2, stillMs2, needSamples, cooldownMs, onTrigger });
    this.enabled = false;
    this.armed = false;
    this.speedKmh = 0;
    this._stillSince = null;
    this._hits = 0;
    this._cooldownUntil = 0;
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!on) { this.armed = false; this._stillSince = null; this._hits = 0; }
  }

  setSpeed(kmh) { this.speedKmh = kmh; if (kmh > 0.5) { this.armed = false; this._stillSince = null; } }

  // magnitude of the acceleration without gravity (m/s^2), t in ms
  addMotion(mag, t) {
    if (!this.enabled || t < this._cooldownUntil) return;
    if (this.armed) {
      if (mag > this.moveMs2) {
        if (++this._hits >= this.needSamples) {
          this.armed = false;
          this._hits = 0;
          this._stillSince = null;
          this._cooldownUntil = t + this.cooldownMs;
          if (this.onTrigger) this.onTrigger({ t, mag });
        }
      } else {
        this._hits = 0;
      }
      return;
    }
    if (mag <= this.stillMs2 && this.speedKmh <= 0.5) {
      if (this._stillSince === null) this._stillSince = t;
      if (t - this._stillSince >= this.armAfterMs) { this.armed = true; this._hits = 0; }
    } else {
      this._stillSince = null;
    }
  }
}
