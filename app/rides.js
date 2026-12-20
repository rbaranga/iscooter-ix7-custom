// Ride history: finished rides kept in localStorage. Pure logic; the storage object is passed in,
// so tests can use a Map. Nothing leaves the device.
//
// The list is kept in memory by the dashboard and written with saveRides(). If a write fails
// (quota), the in-memory list is still correct and the next save writes the whole list again.
// The route (F4) is stored under its own key per ride (trackKey), so the list stays small.

export const HISTORY_KEY = 'ix7.rides';
export const CURRENT_KEY = 'ix7.ride.current';   // snapshot of the ride in progress (written every 30 s)
export const MAX_RIDES = 30;

// One finished (or interrupted) ride. id = start time, so a ride that is stopped and started again
// with the same stats is replaced, not duplicated.
// `summary` is RideStats.summary(); `whKm` is ride-local consumption, null when the ride is under 0.5 km.
export function makeEntry({ startedAt, endedAt, summary, whKm = null, interrupted = false, hasTrack = false }) {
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
    hasTrack: !!hasTrack,   // a route is stored under trackKey(id); false when the write failed (quota)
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
  const id = String(snap.startedAt);
  const hasTrack = Array.isArray(snap.track) && snap.track.length >= 2 && saveTrack(s, id, snap.track);
  const next = addRide(list, makeEntry({ ...snap, interrupted: true, hasTrack }));
  forgetTracks(s, list, next);
  return { list: next, promoted: true };
}

// Route (F4): { lat, lon, t, seg? } points, one key per ride. A failed write returns false (ride saved without route).
export const trackKey = (id) => `ix7.ride.track.${id}`;

export function saveTrack(s, id, track) {
  try { s.setItem(trackKey(id), JSON.stringify(track)); return true; } catch { return false; }
}

// Never throws. Broken points are dropped.
export function loadTrack(s, id) {
  let v;
  try { v = JSON.parse((s && s.getItem(trackKey(id))) || '[]'); } catch { return []; }
  return Array.isArray(v) ? v.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon)) : [];
}

// Removes the route of every ride that is in `before` but not in `after` (deleted, or dropped by the cap).
export function forgetTracks(s, before, after) {
  const keep = new Set(after.map((r) => r.id));
  for (const r of before) {
    if (keep.has(r.id)) continue;
    try { s.removeItem(trackKey(r.id)); } catch { /* ignore */ }
  }
}

// SVG path data for a route, fitted and centred in width x height. Longitude is scaled by cos(latitude)
// so the shape is not stretched. Null for fewer than 2 points. A segment start is a move, not a line.
export function trackToSvgPath(track, width = 120, height = 72, pad = 4) {
  if (!Array.isArray(track) || track.length < 2) return null;
  const k = Math.cos((track[0].lat * Math.PI) / 180);
  const xs = track.map((p) => p.lon * k);
  const ys = track.map((p) => -p.lat);
  const minX = Math.min(...xs); const minY = Math.min(...ys);
  const spanX = Math.max(...xs) - minX; const spanY = Math.max(...ys) - minY;
  const sx = spanX > 0 ? (width - 2 * pad) / spanX : Infinity;
  const sy = spanY > 0 ? (height - 2 * pad) / spanY : Infinity;
  const scale = Number.isFinite(Math.min(sx, sy)) ? Math.min(sx, sy) : 1;
  const offX = (width - spanX * scale) / 2; const offY = (height - spanY * scale) / 2;
  return track.map((p, i) => {
    const x = (xs[i] - minX) * scale + offX; const y = (ys[i] - minY) * scale + offY;
    return `${i === 0 || p.seg ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join('');
}

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

// GPX 1.1 text for a route. Each segment start opens a new <trkseg>, so gaps are not drawn across.
export function toGpx(name, track) {
  const segs = [];
  let cur = null;
  for (const p of track || []) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    if (!cur || p.seg) { cur = []; segs.push(cur); }
    cur.push(p);
  }
  const pt = (p) => {
    const time = Number.isFinite(p.t) && Math.abs(p.t) < 8.64e15 ? `<time>${new Date(p.t).toISOString()}</time>` : '';
    return `      <trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">${time}</trkpt>`;
  };
  const body = segs.map((seg) => `    <trkseg>\n${seg.map(pt).join('\n')}\n    </trkseg>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="iX7 custom PWA" xmlns="http://www.topografix.com/GPX/1/1">\n  <trk>\n    <name>${esc(name)}</name>\n${body}\n  </trk>\n</gpx>\n`;
}
