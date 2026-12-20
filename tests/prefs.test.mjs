import assert from 'node:assert/strict';
import { test } from 'node:test';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
const { loadPrefs, savePrefs, restoreEnabled, setRestoreEnabled, restoreCommands } = await import('../app/prefs.js');

const tel = (o = {}) => ({ lights: 0, twoWheelDrive: false, ebrake: 0, cruise: false, speedMode: 0, ...o });

test('prefs: save merges and load reads; restore flag defaults to off', () => {
  mem.clear();
  assert.deepEqual(loadPrefs(), {});
  assert.equal(restoreEnabled(), false);
  setRestoreEnabled(true);
  assert.equal(restoreEnabled(), true);
  setRestoreEnabled(false);
  assert.equal(restoreEnabled(), false);
  savePrefs({ light: true });
  savePrefs({ drive: 1 });
  assert.deepEqual(loadPrefs(), { light: true, drive: 1 });
  mem.set('ix7.prefs', '{broken');
  assert.deepEqual(loadPrefs(), {});
});

test('restoreCommands: nothing saved -> nothing sent', () => {
  assert.deepEqual(restoreCommands({}, tel()), []);
});

test('restoreCommands: sends only what differs from the scooter', () => {
  const prefs = { light: true, drive: 1, ebrake: 2, cruise: true };
  const cmds = restoreCommands(prefs, tel());
  assert.deepEqual(cmds.map((c) => c.cmd).sort(), [0x33, 0x37, 0x38, 0x3b].sort());
  // scooter already in the saved state
  assert.deepEqual(restoreCommands(prefs, tel({ lights: 0x18, twoWheelDrive: true, ebrake: 2, cruise: true })), []);
});

test('restoreCommands: manual gear only in manual mode', () => {
  assert.equal(restoreCommands({ auto: false, gear: 2 }, tel({ speedMode: 0 })).length, 1);
  assert.equal(restoreCommands({ auto: true, gear: 2 }, tel({ speedMode: 0 })).length, 0);
  assert.equal(restoreCommands({ auto: false, gear: 2 }, tel({ speedMode: 2 })).length, 0);
});

// Find my scooter: last seen position
const ls = await import('../app/prefs.js');
test('last seen: save and load round trip with fake storage; invalid data loads as null', () => {
  const store = new Map();
  const fake = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  assert.equal(ls.loadLastSeen(fake), null);
  assert.equal(ls.saveLastSeen({ lat: 52.52, lon: 13.405, accuracy: 12.5, t: 1000 }, fake), true);
  assert.deepEqual(ls.loadLastSeen(fake), { lat: 52.52, lon: 13.405, accuracy: 12.5, t: 1000 });
  store.set('ix7.lastSeen', '{"lat":"x","lon":1,"t":2}');
  assert.equal(ls.loadLastSeen(fake), null);
  store.set('ix7.lastSeen', 'not json');
  assert.equal(ls.loadLastSeen(fake), null);
});

test('last seen: a quota error does not throw and reports false', () => {
  const fake = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } };
  assert.equal(ls.saveLastSeen({ lat: 1, lon: 2, accuracy: 5, t: 3 }, fake), false);
});

test('last seen: only a fix taken at or shortly before the loss is accepted', () => {
  const lossAt = 100000;
  assert.equal(ls.lastSeenFromFix({ lat: 1, lon: 2, accuracy: 5, t: lossAt - 30000 }, lossAt).lat, 1);
  assert.equal(ls.lastSeenFromFix({ lat: 1, lon: 2, accuracy: 5, t: lossAt - 60001 }, lossAt), null, 'too old');
  assert.equal(ls.lastSeenFromFix({ lat: 1, lon: 2, accuracy: 5, t: lossAt + 1000 }, lossAt).lat, 1, 'a normal request returns a little after the loss');
  assert.equal(ls.lastSeenFromFix({ lat: 1, lon: 2, accuracy: 5, t: lossAt + ls.LAST_SEEN_FUTURE_SKEW_MS }, lossAt).lat, 1, 'skew limit is inclusive');
  assert.equal(ls.lastSeenFromFix({ lat: 1, lon: 2, accuracy: 5, t: lossAt + ls.LAST_SEEN_FUTURE_SKEW_MS + 1 }, lossAt), null, 'taken too long after the loss');
  assert.equal(ls.lastSeenFromFix(null, lossAt), null);
  assert.equal(ls.lastSeenFromFix({ lat: NaN, lon: 2, t: lossAt }, lossAt), null);
  assert.equal(ls.lastSeenFromFix({ lat: 1, lon: 2, t: lossAt }, lossAt).accuracy, null, 'unknown accuracy kept as null');
});

test('last seen: map link has the documented format with 5 decimals', () => {
  assert.equal(
    ls.mapLink(52.5, 13.405),
    'https://www.openstreetmap.org/?mlat=52.50000&mlon=13.40500#map=17/52.50000/13.40500',
  );
});
