import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isScooterAlarm } from '../app/alerts.js';

test('isScooterAlarm: only a scooter flag counts, never phone motion', () => {
  assert.equal(isScooterAlarm({ locked: true, fault: 0 }), false);
  assert.equal(isScooterAlarm({ locked: true, fault: 4 }), true);
  assert.equal(isScooterAlarm({ locked: false, fault: 4 }), false);
  assert.equal(isScooterAlarm(null), false);
});
