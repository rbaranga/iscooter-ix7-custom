// Phone alerts (vibration, notification, siren).
// Limits of a web app: it can only alert while this page is open (screen on or the app in the
// foreground). It cannot watch the scooter or the phone sensors from the background.

export async function requestNotificationPermission() {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'default') {
    try { return await Notification.requestPermission(); } catch { return 'denied'; }
  }
  return Notification.permission;
}

// One alert at a time: a new alert replaces the running one; stopAlert() ends it.
let current = null; // { ctx, osc, timer }
const listeners = new Set();
export function onAlertChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function alertActive() { return current !== null; }
function emit() { for (const fn of listeners) fn(current !== null); }

export function stopAlert() {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(0);
  if (current) {
    clearTimeout(current.timer);
    try { current.osc?.stop(); current.ctx?.close?.(); } catch { /* already stopped */ }
    current = null;
  }
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.getRegistration) {
    navigator.serviceWorker.getRegistration().then((reg) => reg?.getNotifications?.({ tag: 'ix7-alert' }))
      .then((list) => (list || []).forEach((n) => n.close())).catch(() => {});
  }
  emit();
}

// Siren: alternating tones for 8 s (a tap on a button earlier lets the browser play it).
function siren() {
  const Ctx = typeof AudioContext !== 'undefined' ? AudioContext : (typeof webkitAudioContext !== 'undefined' ? webkitAudioContext : null);
  let ctx = null; let osc = null;
  if (Ctx) {
    try {
      ctx = new Ctx();
      osc = ctx.createOscillator();
      osc.type = 'square';
      osc.connect(ctx.destination);
      for (let i = 0; i < 16; i++) osc.frequency.setValueAtTime(i % 2 ? 660 : 990, ctx.currentTime + i * 0.5);
      osc.start();
    } catch { ctx = null; osc = null; }
  }
  current = { ctx, osc, timer: setTimeout(stopAlert, 8000) };
  current.timer.unref?.();
}

// title/body: shown in the notification. Returns which channels were used.
export async function alertUser(title, body = '') {
  stopAlert();
  const used = [];
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    if (navigator.vibrate([500, 200, 500, 200, 500, 200, 500, 200, 1000])) used.push('vibrate');
  }
  siren();
  used.push('beep');
  emit();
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

// ponytail: the alarm bit is not mapped yet (needs a real alarm in the debug log: "[tel] frame byte N
// changed"). Best guess until then: a non-zero fault byte (byte 7) while the scooter is locked.
export function isScooterAlarm(t) {
  return !!t && !!t.locked && t.fault !== 0;
}
