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
