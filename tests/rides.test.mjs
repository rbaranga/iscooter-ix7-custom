import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRides, saveRides, addRide, deleteRide, makeEntry, saveCurrent, promoteSnapshot, HISTORY_KEY, CURRENT_KEY, MAX_RIDES } from '../app/rides.js';

// Fake localStorage. `full` makes setItem throw like a quota error.
function fakeStore({ full = false } = {}) {
  const m = new Map();
  return {
    m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) { if (full) throw new Error('QuotaExceededError'); m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

const summary = (o = {}) => ({ distanceKm: 3.2, durationMs: 600000, maxSpeedKmh: 19.5, climbM: 12, ...o });
const ride = (startedAt, o = {}) => makeEntry({ startedAt, endedAt: startedAt + 600000, summary: summary(), whKm: 14.26, ...o });

test('makeEntry: id is the start time, Wh/km is kept for rides of 0.5 km or more only', () => {
  const e = ride(1000);
  assert.equal(e.id, '1000');
  assert.equal(e.whKm, 14.3);
  assert.equal(e.interrupted, false);
  assert.equal(makeEntry({ startedAt: 1, endedAt: 2, summary: summary({ distanceKm: 0.3 }), whKm: 14 }).whKm, null);
});

test('addRide: same id replaces, does not duplicate (stop, start, stop of one ride)', () => {
  let list = addRide([], ride(1000));
  list = addRide(list, ride(1000, { distanceKm: 5 }));
  assert.equal(list.length, 1);
});

test('addRide: keeps the newest MAX_RIDES rides, oldest first in the list', () => {
  let list = [];
  for (let i = 0; i < MAX_RIDES + 5; i++) list = addRide(list, ride(1000 + i));
  assert.equal(list.length, MAX_RIDES);
  assert.equal(list[0].startedAt, 1000 + 5);
  assert.equal(list[list.length - 1].startedAt, 1000 + MAX_RIDES + 4);
});

test('deleteRide removes only that ride', () => {
  const list = addRide(addRide([], ride(1)), ride(2));
  assert.deepEqual(deleteRide(list, '1').map((r) => r.id), ['2']);
});

test('save and load round trip', () => {
  const s = fakeStore();
  const list = addRide([], ride(5));
  assert.equal(saveRides(s, list), true);
  assert.deepEqual(loadRides(s), list);
});

test('loadRides: corrupt JSON, non-array, or broken entries give a safe list, never a throw', () => {
  const s = fakeStore();
  s.m.set(HISTORY_KEY, '{not json');
  assert.deepEqual(loadRides(s), []);
  s.m.set(HISTORY_KEY, '{"a":1}');
  assert.deepEqual(loadRides(s), []);
  s.m.set(HISTORY_KEY, JSON.stringify([null, 'x', { id: 3 }, ride(7)]));
  assert.deepEqual(loadRides(s).map((r) => r.id), ['7']);
  assert.deepEqual(loadRides(null), []);
});

test('saveRides: quota error returns false and does not throw', () => {
  assert.equal(saveRides(fakeStore({ full: true }), [ride(1)]), false);
  assert.equal(saveRides(null, [ride(1)]), false);
});

test('promoteSnapshot: a snapshot from a reload becomes an interrupted ride and is removed', () => {
  const s = fakeStore();
  saveCurrent(s, { startedAt: 500, endedAt: 900000, summary: summary(), whKm: 13 });
  const { list, promoted } = promoteSnapshot([], s);
  assert.equal(promoted, true);
  assert.equal(list.length, 1);
  assert.equal(list[0].interrupted, true);
  assert.equal(list[0].id, '500');
  assert.equal(s.m.has(CURRENT_KEY), false);
});

test('promoteSnapshot: no snapshot changes nothing', () => {
  const list = [ride(1)];
  const r = promoteSnapshot(list, fakeStore());
  assert.equal(r.promoted, false);
  assert.equal(r.list, list);
});

test('promoteSnapshot: corrupt snapshot is removed and does not throw', () => {
  const s = fakeStore();
  s.m.set(CURRENT_KEY, '[broken');
  assert.equal(promoteSnapshot([], s).promoted, false);
  assert.equal(s.m.has(CURRENT_KEY), false);
  s.m.set(CURRENT_KEY, JSON.stringify({ startedAt: 'x' }));
  assert.equal(promoteSnapshot([], s).promoted, false);
});

test('promoteSnapshot: an already saved ride with the same id is not duplicated', () => {
  const s = fakeStore();
  const saved = addRide([], ride(500));
  saveCurrent(s, { startedAt: 500, endedAt: 900000, summary: summary(), whKm: null });
  assert.equal(promoteSnapshot(saved, s).list.length, 1);
});

import { saveTrack, loadTrack, forgetTracks, trackToSvgPath, toGpx, trackKey } from '../app/rides.js';

const pts = [
  { lat: 48, lon: 11, t: Date.UTC(2026, 0, 1, 10) },
  { lat: 48.001, lon: 11.001, t: Date.UTC(2026, 0, 1, 10, 0, 30) },
  { lat: 48.002, lon: 11.002, t: Date.UTC(2026, 0, 1, 10, 5), seg: true },
  { lat: 48.003, lon: 11.002, t: Date.UTC(2026, 0, 1, 10, 5, 30) },
];

test('saveTrack / loadTrack: round trip, a quota error returns false, corrupt data gives []', () => {
  const s = fakeStore();
  assert.equal(saveTrack(s, '7', pts), true);
  assert.deepEqual(loadTrack(s, '7'), pts);
  assert.equal(saveTrack(fakeStore({ full: true }), '7', pts), false);
  s.m.set(trackKey('8'), '{bad');
  assert.deepEqual(loadTrack(s, '8'), []);
});

test('makeEntry: hasTrack defaults to false', () => {
  assert.equal(makeEntry({ startedAt: 1, endedAt: 2, summary: summary() }).hasTrack, false);
  assert.equal(makeEntry({ startedAt: 1, endedAt: 2, summary: summary(), hasTrack: true }).hasTrack, true);
});

test('trackToSvgPath: one M per segment start, one L for every other point; null under 2 points', () => {
  const d = trackToSvgPath(pts);
  assert.equal((d.match(/M/g) || []).length, 2);
  assert.equal((d.match(/L/g) || []).length, 2);
  assert.equal(trackToSvgPath([pts[0]]), null);
  assert.equal(trackToSvgPath([]), null);
  const nums = d.match(/-?\d+(\.\d+)?/g).map(Number);
  assert.ok(nums.every((n) => Number.isFinite(n) && n >= -0.01 && n <= 120.01), d);
});

test('trackToSvgPath: two identical points do not divide by zero', () => {
  const d = trackToSvgPath([pts[0], pts[0]]);
  assert.ok(!/NaN|Infinity/.test(d), d);
});

test('toGpx: GPX 1.1 root, one trkpt per point, a new trkseg at each segment start, escaped name', () => {
  const x = toGpx('a & <b>', pts);
  assert.ok(x.startsWith('<?xml version="1.0"'));
  assert.ok(x.includes('<gpx version="1.1" creator="iX7 custom PWA" xmlns="http://www.topografix.com/GPX/1/1">'));
  assert.equal((x.match(/<trkpt /g) || []).length, pts.length);
  assert.equal((x.match(/<trkseg>/g) || []).length, 2);
  assert.equal((x.match(/<\/trkseg>/g) || []).length, 2);
  assert.ok(x.includes('<name>a &amp; &lt;b&gt;</name>'));
  assert.ok(x.includes('<time>2026-01-01T10:00:00.000Z</time>'));
  assert.equal((x.match(/<\/gpx>/g) || []).length, 1);
});

test('toGpx: an empty route is still a valid GPX document with no points', () => {
  const x = toGpx('empty', []);
  assert.equal((x.match(/<trkpt/g) || []).length, 0);
  assert.ok(x.includes('</gpx>'));
});

test('forgetTracks: removes the route of a deleted or capped ride, keeps the others', () => {
  const s = fakeStore();
  saveTrack(s, '1', pts); saveTrack(s, '2', pts);
  forgetTracks(s, [ride(1), ride(2)], [ride(2)]);
  assert.equal(s.m.has(trackKey('1')), false);
  assert.equal(s.m.has(trackKey('2')), true);
});

test('promoteSnapshot: the route in the reload snapshot is kept with the interrupted ride', () => {
  const s = fakeStore();
  s.m.set(CURRENT_KEY, JSON.stringify({ startedAt: 500, endedAt: 900, summary: summary(), track: pts }));
  const { list, promoted } = promoteSnapshot([], s);
  assert.equal(promoted, true);
  assert.equal(list[0].hasTrack, true);
  assert.equal(list[0].interrupted, true);
  assert.deepEqual(loadTrack(s, '500'), pts);
});

test('promoteSnapshot: a full storage keeps the ride without its route', () => {
  const s = fakeStore({ full: true });
  s.m.set(CURRENT_KEY, JSON.stringify({ startedAt: 500, endedAt: 900, summary: summary(), track: pts }));
  const { list, promoted } = promoteSnapshot([], s);
  assert.equal(promoted, true);
  assert.equal(list.length, 1);
  assert.equal(list[0].hasTrack, false);
});
