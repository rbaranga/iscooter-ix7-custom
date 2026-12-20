import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RideStats, RideRecorder, haversine } from '../app/ride.js';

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

test('smooth ride scores high; a step in forward acceleration is a kick tied to the shift', () => {
  const s = new RideStats();
  s.addSpeed(20, 0);
  let t = 0;
  for (let i = 0; i < 100; i++) { t += 20; s.addMotion(0.5 * Math.sin(i / 30), 0, 0, t); } // gentle
  assert.ok(s.smoothness >= 80, String(s.smoothness));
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

test('axes: road bumps (along gravity) are vertical jerk, not forward; forward axis follows the scooter acceleration', () => {
  const s = new RideStats();
  // phone lies rotated: gravity along device z, scooter forward along device y
  let t = 0; let v = 10;
  s.addSpeed(v, t);
  for (let i = 0; i < 300; i++) {
    t += 20;
    if (i % 25 === 0) { v += (i / 25) % 2 ? 1.5 : -1.5; s.addSpeed(v, t); } // scooter accelerates / brakes: learn forward
    const fwdAcc = ((i / 25) | 0) % 2 ? 1.5 : -1.5;
    s.addMotion(0, fwdAcc * 0.1, 0, t, 0, 0, 9.81);
  }
  const f = s._fwdAxis;
  assert.ok(Math.abs(f.y) > 10 * Math.abs(f.x) && Math.abs(f.y) > 10 * Math.abs(f.z), JSON.stringify(f));
  const before = s.kicks.length;
  for (let i = 0; i < 200; i++) { t += 20; s.addMotion(0, 0, 3 * Math.sin(i), t, 0, 0, 9.81); } // bumps along z only
  assert.equal(s.kicks.length, before, 'vertical bumps are no kicks');
  assert.ok(s.vertRms > s.fwdRms, `vert ${s.vertRms} fwd ${s.fwdRms}`);
});

test('speed samples closer than 0.3 s are ignored (no absurd acceleration from burst frames)', () => {
  const s = new RideStats();
  s.addSpeed(10, 0); s.addSpeed(10.1, 5); s.addSpeed(20, 10); // 3 frames in 10 ms
  assert.ok(s.maxAccel < 1, String(s.maxAccel));
  s.addSpeed(14, 1000);
  assert.ok(s.maxAccel > 0.5 && s.maxAccel < 1.3, String(s.maxAccel));
});

test('addSample and toCsv give one row per second with GPS and motion columns', () => {
  const s = new RideStats();
  s.addFix({ lat: 48, lon: 11, alt: 500, accuracy: 4, t: 0 });
  s.addSample({ speed: 12.3, gear: 3 }, 1000);
  const csv = s.toCsv().trim().split('\n');
  assert.equal(csv.length, 2);
  assert.match(csv[0], /^t,speed,gear,lat,lon,alt,gpsAcc,accFwd,accVert,jerkFwd,jerkVert$/);
  assert.match(csv[1], /,12.3,3,48,11,500,4,/);
});

test('raw motion recording keeps every accelerometer sample and survives a ride reset', () => {
  const s = new RideStats();
  s.addMotion(1, 2, 3, 1000);
  assert.equal(s.raw, null, 'off by default');
  s.raw = [];
  s.gear = 2;
  s.addSpeed(15, 1000);
  s.addMotion(1, 2, 3, 1016, 0, 0, 9.81);
  s.addMotion(4, 5, 6, 1033, 0, 0, 9.81);
  s.reset();
  assert.equal(s.raw.length, 2);
  assert.equal(s.rawCsv(), 't,ax,ay,az,gx,gy,gz,speed,gear,rotAlpha,rotBeta,rotGamma,gpsSpeed,gpsHeading\n1016,1,2,3,0,0,9.81,15,2,,,,,\n1033,4,5,6,0,0,9.81,15,2,,,,,\n');
});

test('raw motion rows carry gyroscope and GPS speed (km/h) and heading', () => {
  const rec = new RideRecorder(new RideStats());
  rec.stats.raw = [];
  rec.stats.addFix({ lat: 48, lon: 11, accuracy: 5, speed: 5, heading: 90, t: 0 });
  rec._onMotion({ acceleration: { x: 1, y: 2, z: 3 }, accelerationIncludingGravity: { x: 1, y: 2, z: 12 }, rotationRate: { alpha: 4, beta: 5, gamma: 6 } });
  assert.deepEqual(rec.stats.raw[0].slice(9), [4, 5, 6, 18, 90]);
});

test('route: a point is kept only when it is 10 m or more from the last kept point', () => {
  const s = new RideStats();
  s.addFix({ lat: 48, lon: 11, t: 0 });
  s.addFix({ lat: 48.00005, lon: 11, t: 1000 });   // ~5.6 m: skipped
  s.addFix({ lat: 48.0002, lon: 11, t: 2000 });    // ~22 m from the first point: kept
  assert.equal(s.track.length, 2);
  assert.equal(s.track[1].lat, 48.0002);
  assert.equal(s.track[1].seg, undefined);
});

test('route: stays at most 500 points on a long ride, and keeps the latest point', () => {
  const s = new RideStats();
  for (let i = 0; i < 3000; i++) {
    s.addFix({ lat: 48 + i * 0.000135, lon: 11, t: i * 1000 });   // ~15 m per fix
    assert.ok(s.track.length <= 500, `length ${s.track.length} at fix ${i}`);
  }
  assert.ok(s.track.length > 200);
  assert.equal(s.track[s.track.length - 1].t, 2999 * 1000);
});

test('route: a fix after a 60 s gap starts a new segment (no line across the gap)', () => {
  const s = new RideStats();
  s.addFix({ lat: 48, lon: 11, t: 0 });
  s.addFix({ lat: 48.0002, lon: 11, t: 1000 });
  s.addFix({ lat: 48.01, lon: 11, t: 200000 });    // lost GPS, then far away
  assert.equal(s.track.length, 3);
  assert.equal(s.track[2].seg, true);
});

test('route: breakTrack (recording switched on again) starts a new segment; reset clears the route', () => {
  const s = new RideStats();
  s.addFix({ lat: 48, lon: 11, t: 0 });
  s.addFix({ lat: 48.0002, lon: 11, t: 1000 });
  s.breakTrack();
  s.addFix({ lat: 48.0004, lon: 11, t: 2000 });
  assert.equal(s.track[2].seg, true);
  s.reset();
  assert.deepEqual(s.track, []);
});

test('newRide: a new ride starts with fresh figures; CSV samples and raw motion rows are kept', () => {
  const s = new RideStats();
  s.raw = [];
  s.addFix({ lat: 48, lon: 11, accuracy: 5, t: 1000 });
  s.addFix({ lat: 48.001, lon: 11, accuracy: 5, t: 2000 });
  s.samples.push({ t: 'x' });
  s.addMotion(0, 0, 0, 1000);
  assert.ok(s.distanceM > 100);
  s.newRide();
  assert.equal(s.startedAt, null);
  assert.equal(s.distanceM, 0);
  assert.deepEqual(s.track, []);
  assert.equal(s.samples.length, 1);
  assert.equal(s.raw.length, 1);
});

test('route cap: every gap stays marked after thinning (no line drawn across a gap)', () => {
  const s = new RideStats();
  const SEG_M = 0.01;            // 1.1 km between segments, points 22 m apart inside a segment
  let t = 0;
  for (let seg = 0; seg < 240; seg++) {
    for (let k = 0; k < 5; k++) {
      s.addFix({ lat: 48 + seg * SEG_M + k * 0.0002, lon: 11, accuracy: 5, t });
      t += 1000;
    }
    t += 61000;                  // no fix for over 60 s: next segment
  }
  assert.ok(s.track.length < 500, String(s.track.length));
  const segOf = (p) => Math.round((p.lat - 48) / SEG_M);
  for (let i = 1; i < s.track.length; i++) {
    if (segOf(s.track[i]) !== segOf(s.track[i - 1])) assert.equal(s.track[i].seg, true, `point ${i} starts a segment`);
  }
});

test('route cap: a gap whose start point is thinned away marks the point added at that moment', () => {
  const s = new RideStats();
  // 500 points, each odd one after a 61 s gap: the first thinning pass keeps all 500 (segment starts),
  // so the second pass runs and drops the odd segment starts, leaving a gap owed to the next point.
  let t = 0;
  for (let i = 0; i < 500; i++) {
    if (i % 2 === 1) t += 61000;  // gap before every odd index
    s.addFix({ lat: 48 + i * 0.0002, lon: 11, accuracy: 5, t });
    t += 1000;
  }
  assert.equal(s.track.length, 500);
  // 501st fix: no gap, 22 m on. Thinning drops the odd segment starts; this new point must take the owed mark.
  s.addFix({ lat: 48 + 500 * 0.0002, lon: 11, accuracy: 5, t });
  assert.equal(s.track[s.track.length - 1].seg, true, 'the point added after thinning carries the owed gap');
});
