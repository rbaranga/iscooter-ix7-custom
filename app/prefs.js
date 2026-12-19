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
  if (prefs.auto === false && [0, 1, 2, 3].includes(prefs.gear) && prefs.gear !== t.speedMode) cmds.push(controls.setRidingMode(prefs.gear));
  return cmds;
}
