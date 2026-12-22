import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gearbox, SHIFT_SETUPS, actualSpeed } from '../app/gearbox.js';

test('Open: starts gear 0 at standstill and upshifts immediately on takeoff without emergency-dwell block', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  assert.deepStrictEqual(g.update(0), { gear: 0, mode: 'Open' });
  now = 2000; // long standstill > 700ms
  assert.deepStrictEqual(g.update(0), { gear: 0, mode: 'Open' });
  now = 2050; // immediate takeoff 50ms later
  assert.deepStrictEqual(g.update(5.0), { gear: 1, mode: 'Open' });
});

test('Open: upshift sequence 0->1->2->3 with DE.1.00 thresholds', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  assert.deepStrictEqual(g.update(0), { gear: 0, mode: 'Open' });
  now = 100;
  assert.deepStrictEqual(g.update(6), { gear: 1, mode: 'Open' });
  now = 200;
  assert.deepStrictEqual(g.update(10), { gear: 1, mode: 'Open' }); // dwell blocks 1->2
  now = 900;
  assert.deepStrictEqual(g.update(10), { gear: 2, mode: 'Open' }); // 1->2 at >= 9.0
  now = 900;
  assert.deepStrictEqual(g.update(13.9), { gear: 2, mode: 'Open' });
  now = 1600;
  assert.deepStrictEqual(g.update(14.0), { gear: 3, mode: 'Open' }); // 2->3 at >= 14.0
});

test('Open: full up/down sequence with hysteresis deadband', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  const step = (speed, ms) => { now += ms; g._prev = null; /* isolate pure thresholds from look-ahead */ return g.update(speed); };
  step(0, 100);
  assert.deepStrictEqual(step(6, 0), { gear: 1, mode: 'Open' });
  assert.deepStrictEqual(step(10, 600), { gear: 1, mode: 'Open' });
  assert.deepStrictEqual(step(10, 700), { gear: 2, mode: 'Open' });
  assert.deepStrictEqual(step(14, 700), { gear: 3, mode: 'Open' });
  // downshift points 10.5 / 7.5 / 3.5, each 1 km/h lower while coasting gently (no deceleration seen here)
  assert.deepStrictEqual(step(10, 1500), { gear: 3, mode: 'Open' }); // above 9.5
  assert.deepStrictEqual(step(9.5, 1500), { gear: 2, mode: 'Open' }); // 3->2 <= 10.5 - 1
  assert.deepStrictEqual(step(7, 1500), { gear: 2, mode: 'Open' }); // above 6.5
  assert.deepStrictEqual(step(6.5, 1500), { gear: 1, mode: 'Open' }); // 2->1 <= 7.5 - 1
  assert.deepStrictEqual(step(3, 1500), { gear: 1, mode: 'Open' }); // above 2.5
  assert.deepStrictEqual(step(2.5, 1500), { gear: 0, mode: 'Open' }); // 1->0 <= 3.5 - 1
});

test('Open: emergency drop to gear 0 at <= 0.5 km/h after dwell', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  g.update(15); now = 900; // steady 15 km/h (a 20 -> 15 drop would count as slowing and block the upshift)
  assert.deepStrictEqual(g.update(15), { gear: 2, mode: 'Open' });
  now = 1600;
  assert.deepStrictEqual(g.update(0.3), { gear: 2, mode: 'Open' }); // dwell starts
  now = 2300;
  assert.deepStrictEqual(g.update(0.3), { gear: 0, mode: 'Open' }); // drop after 700ms
  assert.deepStrictEqual(g.update(6), { gear: 0, mode: 'Open' }); // dwell blocks immediate re-up
  now = 3200;
  assert.deepStrictEqual(g.update(6), { gear: 1, mode: 'Open' });
});

test('setGear switches mode to Closed and holds selected gear', () => {
  let now = 0;
  const g = new Gearbox({ mode: 'Open', now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  g.setGear(3);
  assert.equal(g.mode, 'Closed');
  assert.deepStrictEqual(g.update(0), { gear: 3, mode: 'Closed' });
  assert.deepStrictEqual(g.update(20), { gear: 3, mode: 'Closed' });
  g.setGear(1);
  assert.deepStrictEqual(g.update(15), { gear: 1, mode: 'Closed' });
});

test('Open: holds gear 0 without BLE connection or wake lock', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setWakeLock(true);
  assert.deepStrictEqual(g.update(20), { gear: 0, mode: 'Open' });
  g.setConnectionState(true);
  g.setWakeLock(false);
  assert.deepStrictEqual(g.update(20), { gear: 0, mode: 'Open' });
  g.setWakeLock(true);
  assert.deepStrictEqual(g.update(20), { gear: 1, mode: 'Open' });
});

// Feed speed samples every 100 ms (10 Hz like the scooter), return the gear after each.
function ride(g, startMs, samples) {
  let now = startMs;
  return samples.map((v) => { now += 100; return { v, gear: g.update(v, now).gear }; });
}
function gearboxInGear(gear) {
  const g = new Gearbox({ now: () => 0 });
  g.setConnectionState(true); g.setWakeLock(true);
  g.gear = gear; g.lastShift = -Infinity; g.lastDir = 0;
  return g;
}

test('Open: while slowing, downshift happens 1 km/h below the upshift point (earlier than the old 7.5)', () => {
  // gear 2 slowing from 12 km/h at 2.5 km/h/s (the early downshift needs >= 2)
  const g = gearboxInGear(2);
  const out = ride(g, 1000, [12, 11.75, 11.5, 11.25, 11, 10.75, 10.5, 10.25, 10, 9.75, 9.5, 9.25, 9, 8.75, 8.5, 8.25, 8, 7.75, 7.5]);
  const drop = out.find((o) => o.gear === 1);
  assert.ok(drop, 'downshifts to gear 1');
  assert.ok(drop.v >= 8.0 && drop.v <= 9.2, `dropped at ${drop.v}, expected ~8.8 (upshift 9 - 1.0 + look-ahead); old logic waited for 7.5`);
});

test('Open: cruising at the upshift point does not flap (log 2026-12-19: 14.5 km/h, gear 2<->3 every 3 s)', () => {
  const g = gearboxInGear(3);
  let now = 0, shifts = 0, prev = 3;
  // 40 s around 14-15.3 km/h, wobbling, partly slowing, partly with throttle
  for (let i = 0; i < 400; i++) {
    now += 100;
    const v = 14.6 + 0.7 * Math.sin(i / 8);
    const gear = g.update(v, now, Math.cos(i / 8) > 0).gear;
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
  const out = ride(g, 1000, [10, 8, 6, 4, 3, 2.5, 2, 1.5, 1, ...Array(20).fill(1)]) // the 1.5 s downshift dwell needs time;
  assert.equal(out[out.length - 1].gear, 0);
  // right after an upshift a downshift waits the full 700 ms dwell
  const h = new Gearbox({ now: () => 0 });
  h.setConnectionState(true); h.setWakeLock(true);
  h.update(0, 0);
  assert.equal(h.update(6, 800).gear, 1); // up
  assert.equal(h.update(3, 1000).gear, 1); // 200 ms after upshift: held
  assert.equal(h.update(2, 1600).gear, 0); // >= 700 ms: drops (below 3.5 - 1 coasting margin)
});

test('Open: never upshifts without throttle (coasting/regen), upshifts with throttle', () => {
  const g = gearboxInGear(1);
  // speed above the 9 km/h upshift point but coasting: throttle=false -> stays in gear 1
  for (const v of [9.5, 9.6, 9.7, 9.8, 9.9, 10, 10]) {
    assert.equal(g.update(v, 1000 + v * 1000, false).gear, 1);
  }
  assert.equal(g.update(10.2, 20000, true).gear, 2); // throttle applied -> up
  const h = gearboxInGear(1);
  assert.equal(h.update(9.6, 1000).gear, 2); // unknown throttle (undefined): old behaviour
});

test('Open: no down/up/down flapping while braking from 20 to 0 (log 2026-12-19 case)', () => {
  const g = gearboxInGear(3);
  let now = 0;
  const gears = [];
  for (let v = 20; v >= 0.6; v -= 0.1) { // 1 km/h per s at 10 Hz, no throttle
    now += 100;
    gears.push(g.update(v, now, false).gear);
  }
  for (let i = 1; i < gears.length; i++) assert.ok(gears[i] <= gears[i - 1], `gear rose at sample ${i}`);
  assert.equal(gears[gears.length - 1], 0);
});

test('adopt() takes the scooter gear and restarts the shift dwell', () => {
  const g = new Gearbox();
  g.setConnectionState(true); g.setWakeLock(true);
  g.adopt(2, 1000);
  assert.equal(g.gear, 2);
  assert.equal(g.lastShift, 1000);
});

test('Open: gear far too low for the speed jumps straight to the right gear after 1 s (no throttle, slowing)', () => {
  let now = 0;
  const g = new Gearbox({ now: () => now });
  g.setConnectionState(true); g.setWakeLock(true);
  g.gear = 1; g.lastShift = 0;
  now = 500;  assert.equal(g.update(20, undefined, false).gear, 1, 'not at once');
  now = 1100; assert.equal(g.update(19.5, undefined, false).gear, 1, 'not before 1 s above the cap');
  now = 1600; assert.equal(g.update(19.5, undefined, false).gear, 3, 'straight to gear 3 after 1 s');
});

test('Open: the early downshift needs 2 km/h/s of deceleration; gentle slowing waits for the normal point', () => {
  const run = (decelKmhS) => {
    let now = 0;
    const g = new Gearbox({ now: () => now });
    g.setConnectionState(true); g.setWakeLock(true);
    g.gear = 3; g.lastShift = -1e9;
    let v = 16;
    for (let i = 0; i < 100; i++) { now += 100; v -= decelKmhS * 0.1; g.update(v, undefined, false); if (g.gear < 3) break; }
    return { gear: g.gear, speed: v };
  };
  const gentle = run(1.0); const hard = run(3.0);
  assert.equal(gentle.gear, 2);
  assert.ok(gentle.speed < 10.2, `gentle slowing waits for the always-on point (10.5 - 1 coasting), left at ${gentle.speed}`);
  assert.ok(hard.gear === 2 && hard.speed > gentle.speed + 0.5, `hard braking shifts earlier: ${hard.speed} vs ${gentle.speed}`);
});

test('actualSpeed: GPS counts only when the scooter speed sits at the limit of its gear', () => {
  assert.equal(actualSpeed(6, 0, 19.5), 19.5);
  assert.equal(actualSpeed(6.5, 0, 19.5), 19.5, 'mph mode reports a slightly higher limit');
  assert.equal(actualSpeed(10, 1, 14), 14);
  assert.equal(actualSpeed(15, 2, 13), 15, 'the higher value wins');
  assert.equal(actualSpeed(5.8, 0, 19.5), 5.8, 'below the limit the scooter value is right');
  assert.equal(actualSpeed(20, 3, 24), 24, 'downhill in the top gear');
  assert.equal(actualSpeed(6, 0, null), 6, 'no GPS');
});

test('Open, 2WD (skip3): 1 -> 2 -> 4 and back without gear 3', () => {
  let now = 0;
  const gb = new Gearbox({ now: () => now });
  gb.setConnectionState(true);
  gb.setWakeLock(true);
  gb.seq = SHIFT_SETUPS[124];
  const at = (speed) => { now += 2000; return gb.update(speed, undefined, true).gear; };
  assert.equal(at(5), 1);
  assert.equal(at(9), 3);
  assert.equal(at(8), 3);   // above the drop point of gear 2
  assert.equal(at(6), 1);
  assert.equal(at(9), 3);
});

test('Open: setups 1 -> 4 and 1 -> 3 -> 4 use only their gears, up and down', () => {
  for (const [setup, steps] of [[14, [[5, 3], [9, 3], [4, 3], [2, 0]]], [134, [[5, 2], [9, 2], [14, 3], [9, 2], [2, 0]]]]) {
    let now = 0;
    const gb = new Gearbox({ now: () => now });
    gb.setConnectionState(true);
    gb.setWakeLock(true);
    gb.seq = SHIFT_SETUPS[setup];
    for (const [speed, gear] of steps) { now += 2000; assert.equal(gb.update(speed, undefined, true).gear, gear, `${setup} at ${speed}`); }
  }
});
