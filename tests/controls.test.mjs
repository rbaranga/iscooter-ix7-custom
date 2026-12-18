import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as controls from '../app/controls.js';

test('TYPE is 0x02 (Control TX) and QUERY_TYPE is 0x01', () => {
  assert.equal(controls.TYPE, 0x02);
  assert.equal(controls.QUERY_TYPE, 0x01);
});

test('connect 0x30 and hello (0x41 [0], 0x30 [1])', () => {
  assert.deepStrictEqual(controls.connect(true), { cmd: 0x30, type: 0x02, payload: [1] });
  assert.deepStrictEqual(controls.connect(false), { cmd: 0x30, type: 0x02, payload: [0] });
  assert.deepStrictEqual(controls.currentUserCar(0), { cmd: 0x41, type: 0x02, payload: [0] });
  assert.deepStrictEqual(controls.hello(), [
    { cmd: 0x41, type: 0x02, payload: [0] },
    { cmd: 0x30, type: 0x02, payload: [1] },
  ]);
});

test('heartbeat 0x10 uses QUERY_TYPE 0x01 with empty payload', () => {
  assert.deepStrictEqual(controls.heartbeat(), { cmd: 0x10, type: 0x01, payload: [] });
});

test('setRidingMode builds 0x35 [g,0], g 0..3 with TYPE 0x02', () => {
  assert.deepStrictEqual(controls.setRidingMode(0), { cmd: 0x35, type: 0x02, payload: [0, 0] });
  assert.deepStrictEqual(controls.setRidingMode(3), { cmd: 0x35, type: 0x02, payload: [3, 0] });
  assert.throws(() => controls.setRidingMode(4));
  assert.throws(() => controls.setRidingMode(-1));
  assert.throws(() => controls.setRidingMode(1.5));
});

test('cruise 0x38: ON [5,3] / OFF [0,3] with TYPE 0x02', () => {
  assert.deepStrictEqual(controls.cruise(true), { cmd: 0x38, type: 0x02, payload: [5, 3] });
  assert.deepStrictEqual(controls.cruise(false), { cmd: 0x38, type: 0x02, payload: [0, 3] });
});

test('ebrake 0x37 levels 0..3 with TYPE 0x02', () => {
  for (const level of [0, 1, 2, 3]) {
    assert.deepStrictEqual(controls.ebrake(level), { cmd: 0x37, type: 0x02, payload: [level] });
  }
  assert.throws(() => controls.ebrake(4));
  assert.throws(() => controls.ebrake(-1));
});

test('driveMode 0x3B: 0 = 1WD / 1 = 2WD with TYPE 0x02', () => {
  assert.deepStrictEqual(controls.driveMode(0), { cmd: 0x3b, type: 0x02, payload: [0] });
  assert.deepStrictEqual(controls.driveMode(1), { cmd: 0x3b, type: 0x02, payload: [1] });
  assert.throws(() => controls.driveMode(2));
});

test('unit 0x3C: 0 = km/h / 1 = mph with TYPE 0x02', () => {
  assert.deepStrictEqual(controls.unit(0), { cmd: 0x3c, type: 0x02, payload: [0] });
  assert.deepStrictEqual(controls.unit(1), { cmd: 0x3c, type: 0x02, payload: [1] });
});

test('speedLimit 0x36 [v] with TYPE 0x02', () => {
  assert.deepStrictEqual(controls.speedLimit(20), { cmd: 0x36, type: 0x02, payload: [20] });
  assert.deepStrictEqual(controls.speedLimit(0), { cmd: 0x36, type: 0x02, payload: [0] });
});

test('light 0x33 ch0 ON / OFF with TYPE 0x02', () => {
  assert.deepStrictEqual(controls.light(true), { cmd: 0x33, type: 0x02, payload: [0, 250, 0, 0, 0, 0] });
  assert.deepStrictEqual(controls.light(false), { cmd: 0x33, type: 0x02, payload: [0, 0, 0, 0, 0, 0] });
});

test('lock 0x32: [0x02] temp lock / [0x00] unlock with TYPE 0x02 (no PIN)', () => {
  assert.deepStrictEqual(controls.lock(true), { cmd: 0x32, type: 0x02, payload: [0x02] });
  assert.deepStrictEqual(controls.lock(false), { cmd: 0x32, type: 0x02, payload: [0x00] });
});

test('query 0x61/0x62 empty payload, 0x66 [1|2] with TYPE 0x01', () => {
  assert.deepStrictEqual(controls.query(0x61), { cmd: 0x61, type: 0x01, payload: [] });
  assert.deepStrictEqual(controls.query(0x62), { cmd: 0x62, type: 0x01, payload: [] });
  assert.deepStrictEqual(controls.query(0x66, 1), { cmd: 0x66, type: 0x01, payload: [1] });
  assert.deepStrictEqual(controls.query(0x66, 2), { cmd: 0x66, type: 0x01, payload: [2] });
  assert.throws(() => controls.query(0x66, 3));
  assert.throws(() => controls.query(0x39));
});

test('0x39 zero-start is never produced by any builder', () => {
  const builders = [
    controls.heartbeat(), controls.connect(true), controls.currentUserCar(0),
    ...controls.hello(),
    controls.setRidingMode(1), controls.cruise(true), controls.ebrake(2),
    controls.driveMode(1), controls.unit(0), controls.speedLimit(15),
    controls.light(true), controls.lock(true), controls.query(0x61), controls.query(0x62),
  ];
  for (const frame of builders) {
    assert.notEqual(frame.cmd, 0x39);
  }
  assert.equal(controls.OP.ZERO_START, 0x39);
});

test('BrakeFlash: pulses ch0 on brake while headlight OFF, suppressed when ON', () => {
  const bf = new controls.BrakeFlash();
  assert.deepStrictEqual(bf.update(true), controls.light(true));
  assert.equal(bf.update(true), null);
  assert.deepStrictEqual(bf.update(false), controls.light(false));
  assert.equal(bf.update(false), null);

  const bf2 = new controls.BrakeFlash();
  bf2.setHeadlight(true);
  assert.equal(bf2.update(true), null);
  assert.equal(bf2.update(false), null);

  const bf3 = new controls.BrakeFlash();
  assert.deepStrictEqual(bf3.update(true), controls.light(true));
  bf3.setHeadlight(true);
  assert.equal(bf3.update(false), null);
});
