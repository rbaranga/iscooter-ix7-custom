import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AlarmDetector, alertUser, stopAlert, alertActive } from '../app/alerts.js';

test('AlarmDetector: locked + power draw in 2 frames within 5 s (values from the 2026-12-19 alarm log)', () => {
  const d = new AlarmDetector();
  assert.equal(d.update(true, { power: 0, current: 0 }, 0), false);
  assert.equal(d.update(true, { power: 5.3, current: 0.1 }, 1000), false, 'one frame is not enough');
  assert.equal(d.update(true, { power: 10.6, current: 0.2 }, 3000), true);
});

test('AlarmDetector: unlocked or isolated blips do not alarm', () => {
  const d = new AlarmDetector();
  assert.equal(d.update(false, { power: 400, current: 8 }, 0), false);
  assert.equal(d.update(false, { power: 400, current: 8 }, 100), false);
  d.update(true, { power: 5.3, current: 0.1 }, 1000);
  assert.equal(d.update(true, { power: 5.3, current: 0.1 }, 9000), false, '8 s apart');
});

test('alerts do not stack: a new alert replaces the running one, stopAlert ends it', async () => {
  await alertUser('a'); assert.equal(alertActive(), true);
  await alertUser('b'); assert.equal(alertActive(), true);
  stopAlert(); assert.equal(alertActive(), false);
});
