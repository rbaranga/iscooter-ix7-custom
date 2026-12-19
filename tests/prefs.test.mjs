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
