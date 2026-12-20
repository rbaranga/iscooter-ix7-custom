// Ride history: finished rides kept in localStorage. Pure logic; the storage object is passed in,
// so tests can use a Map. Nothing leaves the device.
//
// The list is kept in memory by the dashboard and written with saveRides(). If a write fails
// (quota), the in-memory list is still correct and the next save writes the whole list again.
// Entry fields may be added later (F4 adds a track under its own key, keyed by entry.id).

export const HISTORY_KEY = 'ix7.rides';
export const CURRENT_KEY = 'ix7.ride.current';   // snapshot of the ride in progress (written every 30 s)
export const MAX_RIDES = 30;

// One finished (or interrupted) ride. id = start time, so a ride that is stopped and started again
// with the same stats is replaced, not duplicated.
// `summary` is RideStats.summary(); `whKm` is ride-local consumption, null when the ride is under 0.5 km.
export function makeEntry({ startedAt, endedAt, summary, whKm = null, interrupted = false }) {
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const distanceKm = num(summary.distanceKm);
  return {
    id: String(startedAt),
    startedAt: num(startedAt),
    endedAt: num(endedAt),
    distanceKm,
    durationMs: num(summary.durationMs),
    maxSpeedKmh: num(summary.maxSpeedKmh),
    climbM: num(summary.climbM),
    whKm: distanceKm >= 0.5 && Number.isFinite(whKm) ? Number(whKm.toFixed(1)) : null,
    interrupted: !!interrupted,
  };
}

function isEntry(e) {
  return !!e && typeof e === 'object' && typeof e.id === 'string' && Number.isFinite(e.startedAt);
}

// Oldest first. Corrupt JSON, a non-array, or broken entries give an empty or shorter list; nothing throws.
export function loadRides(s) {
  let raw = null;
  try { raw = s ? s.getItem(HISTORY_KEY) : null; } catch { return []; }
  let v;
  try { v = JSON.parse(raw || '[]'); } catch { return []; }
  return Array.isArray(v) ? v.filter(isEntry).sort((a, b) => a.startedAt - b.startedAt).slice(-MAX_RIDES) : [];
}

// Returns true when the list was written. Never throws.
export function saveRides(s, list) {
  try { s.setItem(HISTORY_KEY, JSON.stringify(list)); return true; } catch { return false; }
}

// Adds or replaces (same id) and drops the oldest rides above the cap. Returns a new array.
export function addRide(list, entry) {
  const rest = list.filter((r) => r.id !== entry.id);
  rest.push(entry);
  rest.sort((a, b) => a.startedAt - b.startedAt);
  return rest.slice(-MAX_RIDES);
}

export function deleteRide(list, id) {
  return list.filter((r) => r.id !== id);
}

export function saveCurrent(s, snapshot) {
  try { s.setItem(CURRENT_KEY, JSON.stringify(snapshot)); return true; } catch { return false; }
}

export function clearCurrent(s) {
  try { s.removeItem(CURRENT_KEY); } catch { /* ignore */ }
}

// On app start: a snapshot left behind means the app was closed or reloaded during a ride.
// It becomes an interrupted ride. The snapshot is removed in every case (a corrupt one too).
// Returns { list, promoted }; the caller saves the list when promoted is true.
export function promoteSnapshot(list, s) {
  let snap = null;
  try { snap = JSON.parse((s && s.getItem(CURRENT_KEY)) || 'null'); } catch { snap = null; }
  clearCurrent(s);
  const ok = snap && typeof snap === 'object' && Number.isFinite(snap.startedAt) && snap.summary && typeof snap.summary === 'object';
  if (!ok) return { list, promoted: false };
  return { list: addRide(list, makeEntry({ ...snap, interrupted: true })), promoted: true };
}
