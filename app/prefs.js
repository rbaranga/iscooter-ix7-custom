// Last-used cockpit state, kept on this device so it can be restored after connecting.
// Saved (always): light, drive (0=1WD,1=2WD), cruise, ebrake (regen level 0-3), auto (A/M), gear (manual gear).
import * as controls from './controls.js';

const KEY = 'ix7.prefs';

function store() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

export function loadPrefs() {
  const s = store();
  if (!s) return {};
  try {
    const v = JSON.parse(s.getItem(KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

export function savePrefs(patch) {
  const s = store();
  if (!s) return;
  try { s.setItem(KEY, JSON.stringify({ ...loadPrefs(), ...patch })); } catch { /* storage full or blocked */ }
}

// Restoring is opt-in (default off); the choices are saved either way.
const FLAG_KEY = 'ix7.restore';
export function restoreEnabled() {
  const s = store();
  try { return !!s && s.getItem(FLAG_KEY) === '1'; } catch { return false; }
}
export function setRestoreEnabled(on) {
  const s = store();
  if (!s) return;
  try { s.setItem(FLAG_KEY, on ? '1' : '0'); } catch { /* ignore */ }
}

// Commands that bring the scooter (as reported by `t`) to the saved state. Only differences are sent.
export function restoreCommands(prefs, t) {
  const cmds = [];
  if (!prefs || !t) return cmds;
  if (typeof prefs.light === 'boolean' && prefs.light !== ((t.lights & 0x18) !== 0)) cmds.push(controls.light(prefs.light));
  if ((prefs.drive === 0 || prefs.drive === 1) && prefs.drive !== (t.twoWheelDrive ? 1 : 0)) cmds.push(controls.driveMode(prefs.drive));
  if ([0, 1, 2, 3].includes(prefs.ebrake) && prefs.ebrake !== t.ebrake) cmds.push(controls.ebrake(prefs.ebrake));
  if (typeof prefs.cruise === 'boolean' && prefs.cruise !== !!t.cruise) cmds.push(controls.cruise(prefs.cruise));
  if (typeof prefs.auto === 'boolean' && (t.unit === 0 || t.unit === 1) && prefs.auto === (t.unit === 1)) cmds.push(controls.unit(prefs.auto ? 0 : 1));
  if (prefs.auto === false && [0, 1, 2, 3].includes(prefs.gear) && prefs.gear !== t.speedMode) cmds.push(controls.setRidingMode(prefs.gear));
  return cmds;
}

// Last place the scooter link was lost (Find my scooter). One value, overwritten each time; no history.
const LAST_SEEN_KEY = 'ix7.lastSeen';
export const LAST_SEEN_MAX_AGE_MS = 60000; // a position may be this old at the moment of link loss
export const LAST_SEEN_FUTURE_SKEW_MS = 10000; // a position may be taken this long after the loss (a normal getCurrentPosition returns later)
export const LAST_SEEN_POOR_ACC_M = 50;    // shown with a "poor accuracy" note above this radius

// Accept a fix only if it was taken shortly before or just after the link loss (a request started at the loss
// returns a little later). Fixes further out in either direction are rejected.
export function lastSeenFromFix(fix, lossAt, maxAgeMs = LAST_SEEN_MAX_AGE_MS, futureSkewMs = LAST_SEEN_FUTURE_SKEW_MS) {
  if (!fix || !Number.isFinite(fix.lat) || !Number.isFinite(fix.lon) || !Number.isFinite(fix.t)) return null;
  if (fix.t - lossAt > futureSkewMs || lossAt - fix.t > maxAgeMs) return null;
  return { lat: fix.lat, lon: fix.lon, accuracy: Number.isFinite(fix.accuracy) ? fix.accuracy : null, t: fix.t };
}

export function saveLastSeen(pos, s = store()) {
  if (!s || !pos) return false;
  try {
    s.setItem(LAST_SEEN_KEY, JSON.stringify({ lat: pos.lat, lon: pos.lon, accuracy: pos.accuracy, t: pos.t }));
    return true;
  } catch { return false; }
}

export function loadLastSeen(s = store()) {
  if (!s) return null;
  try {
    const v = JSON.parse(s.getItem(LAST_SEEN_KEY) || 'null');
    if (!v || !Number.isFinite(v.lat) || !Number.isFinite(v.lon) || !Number.isFinite(v.t)) return null;
    return { lat: v.lat, lon: v.lon, accuracy: Number.isFinite(v.accuracy) ? v.accuracy : null, t: v.t };
  } catch { return null; }
}

// Map link for a saved position. Opened only when the user taps it.
export function mapLink(lat, lon) {
  const la = lat.toFixed(5);
  const lo = lon.toFixed(5);
  return `https://www.openstreetmap.org/?mlat=${la}&mlon=${lo}#map=17/${la}/${lo}`;
}

// Auto headlight after sunset (F10). Opt-in (default off). Only the day key of the last decision is stored here;
// the saved light choice (ix7.prefs.light) is never written by automation.
const AUTO_LIGHT_KEY = 'ix7.autoLight';
const AUTO_LIGHT_DAY_KEY = 'ix7.autoLightDay';
export function autoLightEnabled(s = store()) {
  try { return !!s && s.getItem(AUTO_LIGHT_KEY) === '1'; } catch { return false; }
}
export function setAutoLightEnabled(on, s = store()) {
  if (!s) return;
  try { s.setItem(AUTO_LIGHT_KEY, on ? '1' : '0'); } catch { /* ignore */ }
}
export function loadAutoLightDay(s = store()) {
  try { return s ? s.getItem(AUTO_LIGHT_DAY_KEY) : null; } catch { return null; }
}
export function saveAutoLightDay(day, s = store()) {
  if (!s) return false;
  try { s.setItem(AUTO_LIGHT_DAY_KEY, day); return true; } catch { return false; }
}

// Keeping finished rides is opt-in (default off).
const HISTORY_KEY = 'ix7.rideHistory';
export function rideHistoryEnabled(s = store()) {
  try { return !!s && s.getItem(HISTORY_KEY) === '1'; } catch { return false; }
}
export function setRideHistoryEnabled(on, s = store()) {
  if (!s) return;
  try { s.setItem(HISTORY_KEY, on ? '1' : '0'); } catch { /* ignore */ }
}
