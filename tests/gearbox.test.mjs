import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gearbox } from '../app/gearbox.js';

test('Open: starts gear 0 at standstill and upshifts immediately on takeoff without emergency-dwell block', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  assert.deepStrictEqual(g.update(0, 20), { gear: 0, mode: 'Open' });
  now = 2000; // long standstill > 700ms
  assert.deepStrictEqual(g.update(0, 20), { gear: 0, mode: 'Open' });
  now = 2050; // immediate takeoff 50ms later
  assert.deepStrictEqual(g.update(5.0, 20), { gear: 1, mode: 'Open' });
});

test('Open: upshift sequence 0->1->2->3 with DE.1.00 thresholds', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  assert.deepStrictEqual(g.update(0, 20), { gear: 0, mode: 'Open' });
  now = 100;
  assert.deepStrictEqual(g.update(6, 20), { gear: 1, mode: 'Open' });
  now = 200;
  assert.deepStrictEqual(g.update(10, 20), { gear: 1, mode: 'Open' }); // dwell blocks 1->2
  now = 900;
  assert.deepStrictEqual(g.update(10, 20), { gear: 2, mode: 'Open' }); // 1->2 at >= 9.0
  now = 900;
  assert.deepStrictEqual(g.update(13.9, 20), { gear: 2, mode: 'Open' });
  now = 1600;
  assert.deepStrictEqual(g.update(14.0, 20), { gear: 3, mode: 'Open' }); // 2->3 at >= 14.0
});

test('Open: full up/down sequence with hysteresis deadband', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  const step = (speed, ms) => { now += ms; return g.update(speed, 20); };
  step(0, 100);
  assert.deepStrictEqual(step(6, 0), { gear: 1, mode: 'Open' });
  assert.deepStrictEqual(step(10, 600), { gear: 1, mode: 'Open' });
  assert.deepStrictEqual(step(10, 700), { gear: 2, mode: 'Open' });
  assert.deepStrictEqual(step(14, 700), { gear: 3, mode: 'Open' });
  assert.deepStrictEqual(step(13, 700), { gear: 3, mode: 'Open' }); // above 12.5
  assert.deepStrictEqual(step(12.5, 700), { gear: 2, mode: 'Open' }); // 3->2 <= 12.5
  assert.deepStrictEqual(step(8, 700), { gear: 2, mode: 'Open' }); // above 7.5
  assert.deepStrictEqual(step(7.5, 700), { gear: 1, mode: 'Open' }); // 2->1 <= 7.5
  assert.deepStrictEqual(step(4, 700), { gear: 1, mode: 'Open' }); // above 3.5
  assert.deepStrictEqual(step(3.5, 700), { gear: 0, mode: 'Open' }); // 1->0 <= 3.5
});

test('Open: emergency drop to gear 0 at <= 0.5 km/h after dwell', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  g.update(20, 20); now = 900;
  assert.deepStrictEqual(g.update(15, 20), { gear: 2, mode: 'Open' });
  now = 1600;
  assert.deepStrictEqual(g.update(0.3, 20), { gear: 2, mode: 'Open' }); // dwell starts
  now = 2300;
  assert.deepStrictEqual(g.update(0.3, 20), { gear: 0, mode: 'Open' }); // drop after 700ms
  assert.deepStrictEqual(g.update(6, 20), { gear: 0, mode: 'Open' }); // dwell blocks immediate re-up
  now = 3200;
  assert.deepStrictEqual(g.update(6, 20), { gear: 1, mode: 'Open' });
});

test('Open: thresholds scale when maxSpeed > 20', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  g.update(0, 25); now = 900;
  assert.deepStrictEqual(g.update(6.0, 25), { gear: 0, mode: 'Open' }); // 5.0 * 1.25 = 6.25
  assert.deepStrictEqual(g.update(6.25, 25), { gear: 1, mode: 'Open' });
});

test('Open: thresholds scale dynamically when maxSpeed < 20 (e.g. 15 km/h)', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  // maxSpeed = 15 -> scale = 0.75: up = [3.75, 6.75, 10.5], down = [2.625, 5.625, 9.375]
  g.update(0, 15);
  now = 900;
  assert.deepStrictEqual(g.update(3.7, 15), { gear: 0, mode: 'Open' });
  assert.deepStrictEqual(g.update(3.75, 15), { gear: 1, mode: 'Open' });
  now = 1600;
  assert.deepStrictEqual(g.update(6.7, 15), { gear: 1, mode: 'Open' });
  assert.deepStrictEqual(g.update(6.75, 15), { gear: 2, mode: 'Open' });
  now = 2300;
  assert.deepStrictEqual(g.update(10.5, 15), { gear: 3, mode: 'Open' });
  now = 3000;
  assert.deepStrictEqual(g.update(9.3, 15), { gear: 2, mode: 'Open' });
});

test('setGear switches mode to Closed and holds selected gear', () => {
  let now = 0;
  const g = new Gearbox({ mode: 'Open', now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  g.setGear(3);
  assert.equal(g.mode, 'Closed');
  assert.deepStrictEqual(g.update(0, 20), { gear: 3, mode: 'Closed' });
  assert.deepStrictEqual(g.update(20, 20), { gear: 3, mode: 'Closed' });
  g.setGear(1);
  assert.deepStrictEqual(g.update(15, 20), { gear: 1, mode: 'Closed' });
});

test('Open: holds gear 0 without BLE connection or wake lock', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setWakeLock(true);
  assert.deepStrictEqual(g.update(20, 20), { gear: 0, mode: 'Open' });
  g.setConnectionState(true);
  g.setWakeLock(false);
  assert.deepStrictEqual(g.update(20, 20), { gear: 0, mode: 'Open' });
  g.setWakeLock(true);
  assert.deepStrictEqual(g.update(20, 20), { gear: 1, mode: 'Open' });
});
