import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RideStats, haversine } from '../app/ride.js';

test('haversine: 0.001 deg latitude is about 111 m', () => {
  const d = haversine(48, 11, 48.001, 11);
  assert.ok(d > 110 && d < 112, String(d));
});

test('distance sums fixes, ignores GPS jitter and inaccurate fixes', () => {
  const s = new RideStats();
  s.addFix({ lat: 48, lon: 11, accuracy: 5, t: 0 });
  s.addFix({ lat: 48.000005, lon: 11, accuracy: 5, t: 1000 });   // ~0.5 m: jitter
  s.addFix({ lat: 48.001, lon: 11, accuracy: 5, t: 2000 });      // 111 m
  s.addFix({ lat: 48.01, lon: 11, accuracy: 80, t: 3000 });      // bad fix
  s.addFix({ lat: 48.002, lon: 11, accuracy: 5, t: 4000 });      // +111 m
  assert.ok(Math.abs(s.distanceM - 222) < 2, String(s.distanceM));
});

test('climb and descent need 3 m hysteresis', () => {
  const s = new RideStats();
  const fix = (alt, t) => s.addFix({ lat: 48, lon: 11, alt, accuracy: 5, t });
  fix(100, 0); fix(101, 1000); fix(102, 2000); fix(104, 3000); // +4 -> climb
  fix(103, 4000); fix(99, 5000);                               // -5 -> descent
  assert.equal(Math.round(s.climbM), 4);
  assert.equal(Math.round(s.descentM), 5);
});

test('speed samples give max speed, moving time, max accel and decel', () => {
  const s = new RideStats();
  s.addSpeed(0, 0); s.addSpeed(3.6, 1000); s.addSpeed(7.2, 2000); s.addSpeed(0, 3000);
  assert.equal(s.maxSpeedKmh, 7.2);
  assert.ok(Math.abs(s.maxAccel - 1) < 1e-9);
  assert.ok(Math.abs(s.maxDecel - 2) < 1e-9);
  assert.equal(Math.round(s.movingMs), 3000);
});

test('smooth ride scores high, a step in acceleration is a kick tied to the shift', () => {
  const s = new RideStats();
  let t = 0;
  for (let i = 0; i < 100; i++) { t += 20; s.addMotion(0.5 * Math.sin(i / 30), 0, 0, t); } // gentle
  assert.ok(s.smoothness >= 90, String(s.smoothness));
  assert.equal(s.kicks.length, 0);
  s.noteShift(t, 2, 3, '2wd');
  for (let i = 0; i < 10; i++) { t += 20; s.addMotion(0, 0, 0, t); }
  for (let i = 0; i < 40; i++) { t += 20; s.addMotion(4, 0, 0, t); } // sudden +4 m/s^2 step
  for (let i = 0; i < 100; i++) { t += 20; s.addMotion(4, 0, 0, t); }
  assert.ok(s.kicks.length >= 1, 'kick detected');
  assert.equal(s.kicks[0].shift, true);
  assert.equal(s.shiftKicks.length, 1);
  assert.ok(s.shiftKicks[0].peak > 8, String(s.shiftKicks[0].peak));
});
