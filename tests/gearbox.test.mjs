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
  const step = (speed, ms) => { now += ms; g._prev = null; /* isolate pure thresholds from look-ahead */ return g.update(speed, 20); };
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
  g.update(15, 20); now = 900; // steady 15 km/h (a 20 -> 15 drop would count as slowing and block the upshift)
  assert.deepStrictEqual(g.update(15, 20), { gear: 2, mode: 'Open' });
  now = 1600;
  assert.deepStrictEqual(g.update(0.3, 20), { gear: 2, mode: 'Open' }); // dwell starts
  now = 2300;
  assert.deepStrictEqual(g.update(0.3, 20), { gear: 0, mode: 'Open' }); // drop after 700ms
  assert.deepStrictEqual(g.update(6, 20), { gear: 0, mode: 'Open' }); // dwell blocks immediate re-up
  now = 3200;
  assert.deepStrictEqual(g.update(6, 20), { gear: 1, mode: 'Open' });
});

test('Open: thresholds do not scale up when maxSpeed > 20 (gear caps stay 6/10/15/20)', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  g.update(0, 25); now = 900;
  assert.deepStrictEqual(g.update(5.0, 25), { gear: 1, mode: 'Open' });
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

// Feed speed samples every 100 ms (10 Hz like the scooter), return the gear after each.
function ride(g, startMs, samples) {
  let now = startMs;
  return samples.map((v) => { now += 100; return { v, gear: g.update(v, 20, now).gear }; });
}
function gearboxInGear(gear) {
  const g = new Gearbox({ now: () => 0 });
  g.setConnectionState(true); g.setWakeLock(true);
  g.gear = gear; g.lastShift = -Infinity; g.lastDir = 0;
  return g;
}

test('Open: while slowing, downshift happens 1 km/h below the upshift point (earlier than the old 7.5)', () => {
  // gear 2 slowing from 12 km/h at 2 km/h/s
  const g = gearboxInGear(2);
  const out = ride(g, 1000, [12, 11.8, 11.6, 11.4, 11.2, 11, 10.8, 10.6, 10.4, 10.2, 10, 9.8, 9.6, 9.4, 9.2, 9, 8.8, 8.6, 8.4, 8.2, 8]);
  const drop = out.find((o) => o.gear === 1);
  assert.ok(drop, 'downshifts to gear 1');
  assert.ok(drop.v >= 8.3 && drop.v <= 9, `dropped at ${drop.v}, expected ~8.8 (upshift 9 - 1.0 + look-ahead); old logic waited for 7.5`);
});

test('Open: cruising at the upshift point does not flap (log 2026-12-19: 14.5 km/h, gear 2<->3 every 3 s)', () => {
  const g = gearboxInGear(3);
  let now = 0, shifts = 0, prev = 3;
  // 40 s around 14-15.3 km/h, wobbling, partly slowing, partly with throttle
  for (let i = 0; i < 400; i++) {
    now += 100;
    const v = 14.6 + 0.7 * Math.sin(i / 8);
    const gear = g.update(v, 20, now, Math.cos(i / 8) > 0).gear;
    if (gear !== prev) { shifts++; prev = gear; }
  }
  assert.ok(shifts <= 1, `shifts: ${shifts}`);
});

test('Open: steady speed and acceleration keep the old low downshift points (no flapping after upshift)', () => {
  const g = gearboxInGear(1);
  // steady 9 km/h in gear 1... and slowly accelerating 5.0 -> 5.6 in gear 1 never drops to 0
  for (const o of ride(g, 1000, [5.0, 5.1, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.6, 5.6])) assert.equal(o.gear, 1);
  const h = gearboxInGear(2);
  for (const o of ride(h, 1000, Array(15).fill(9.5))) assert.equal(o.gear, 2); // steady inside gear-1 range: hold
});

test('Open: hard braking skips gears and is not blocked by the upshift dwell for long', () => {
  const g = gearboxInGear(3);
  const out = ride(g, 1000, [10, 8, 6, 4, 3, 2.5, 2]);
  assert.equal(out[out.length - 1].gear, 0);
  // right after an upshift a downshift waits the full 700 ms dwell
  const h = new Gearbox({ now: () => 0 });
  h.setConnectionState(true); h.setWakeLock(true);
  h.update(0, 20, 0);
  assert.equal(h.update(6, 20, 800).gear, 1); // up
  assert.equal(h.update(3, 20, 1000).gear, 1); // 200 ms after upshift: held
  assert.equal(h.update(3, 20, 1600).gear, 0); // >= 700 ms: drops
});

test('Open: never upshifts without throttle (coasting/regen), upshifts with throttle', () => {
  const g = gearboxInGear(1);
  // speed above the 9 km/h upshift point but coasting: throttle=false -> stays in gear 1
  for (const v of [9.5, 9.6, 9.7, 9.8, 9.9, 10, 10]) {
    assert.equal(g.update(v, 20, 1000 + v * 1000, false).gear, 1);
  }
  assert.equal(g.update(10.2, 20, 20000, true).gear, 2); // throttle applied -> up
  const h = gearboxInGear(1);
  assert.equal(h.update(9.6, 20, 1000).gear, 2); // unknown throttle (undefined): old behaviour
});

test('Open: no down/up/down flapping while braking from 20 to 0 (log 2026-12-19 case)', () => {
  const g = gearboxInGear(3);
  let now = 0;
  const gears = [];
  for (let v = 20; v >= 0.6; v -= 0.1) { // 1 km/h per s at 10 Hz, no throttle
    now += 100;
    gears.push(g.update(v, 20, now, false).gear);
  }
  for (let i = 1; i < gears.length; i++) assert.ok(gears[i] <= gears[i - 1], `gear rose at sample ${i}`);
  assert.equal(gears[gears.length - 1], 0);
});

test('Open: a speed limit above 20 km/h does not move the upshift points (log 2026-12-19: limit 60 held gear 0)', () => {
  const g = new Gearbox({ maxSpeed: 60 });
  g.setConnectionState(true); g.setWakeLock(true);
  let now = 0, gear = 0;
  for (let i = 0; i < 30; i++) { now += 100; gear = g.update(5.6, 60, now, true).gear; }
  assert.equal(gear, 1, 'upshifts at 5 km/h, not at 15');
});

test('adopt() takes the scooter gear and restarts the shift dwell', () => {
  const g = new Gearbox();
  g.setConnectionState(true); g.setWakeLock(true);
  g.adopt(2, 1000);
  assert.equal(g.gear, 2);
  assert.equal(g.lastShift, 1000);
});
