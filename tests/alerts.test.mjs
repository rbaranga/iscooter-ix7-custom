import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isScooterAlarm, alertUser, stopAlert, alertActive } from '../app/alerts.js';

test('isScooterAlarm: only a scooter flag counts, never phone motion', () => {
  assert.equal(isScooterAlarm({ locked: true, fault: 0 }), false);
  assert.equal(isScooterAlarm({ locked: true, fault: 4 }), true);
  assert.equal(isScooterAlarm({ locked: false, fault: 4 }), false);
  assert.equal(isScooterAlarm(null), false);
});

test('alerts do not stack: a new alert replaces the running one, stopAlert ends it', async () => {
  await alertUser('a'); assert.equal(alertActive(), true);
  await alertUser('b'); assert.equal(alertActive(), true);
  stopAlert(); assert.equal(alertActive(), false);
});
