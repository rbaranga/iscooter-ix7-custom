import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Simulator } from '../app/simulator.js';
import { parseFrame } from '../app/crc.js';
import { Telemetry } from '../app/telemetry.js';

test('Simulator emits valid §5 0x20 and 0x21 frames with zero BLE calls', () => {
  let last = null;
  let now = 0;
  const sim = new Simulator({ onTelemetry: (ev) => { last = ev; }, now: () => now });
  sim.setGearboxConnection(true, true);
  sim.step(0.1, now);

  assert.ok(last);
  const p20 = parseFrame(last.frame);
  const p21 = parseFrame(last.frame21);
  assert.equal(p20.cmd, 0x20);
  assert.equal(p20.type, 0x03);
  assert.equal(p21.cmd, 0x21);
  assert.equal(p21.type, 0x03);

  const t = Telemetry.parse(last.frame);
  const ext = Telemetry.parseExtended(last.frame21);
  assert.equal(t.country, 0x03);
  assert.equal(t.meterSupplier, 0x03);
  assert.equal(t.protocol, 0x21);
  assert.equal(ext.odo, 19); // not double-scaled
  assert.equal(ext.voltage, 53.2);
});

test('Simulator Accel raises targetSpeed to speedLimit and shifts Open gearbox; release coasts', () => {
  let now = 0;
  const sim = new Simulator({ onTelemetry: () => {}, now: () => now });
  sim.setGearboxConnection(true, true);

  sim.setAccelerating(true);
  assert.equal(sim.targetSpeed, 20);

  // Step 4 seconds in 1s chunks so gearbox dwell (700ms) advances across gears
  for (let i = 0; i < 4; i++) {
    now += 1000;
    sim.step(1.0, now);
  }
  assert.equal(sim.speed, 20);
  assert.equal(sim.gear, 3);

  // Release Accel -> coasts down
  sim.setAccelerating(false);
  now += 1000;
  sim.step(1.0, now);
  assert.ok(sim.speed < 20);
});

test('Simulator locked bit does not clobber zeroStart bit, and Closed gear is preserved on tick', () => {
  let last = null;
  let now = 0;
  const sim = new Simulator({ onTelemetry: (ev) => { last = ev; }, now: () => now });
  sim.setGearboxConnection(true, true);

  sim.setLocked(true);
  sim.step(0.1, now);
  assert.equal(last.telemetry.locked, true);
  assert.equal(last.telemetry.zeroStart, true); // DE.1.00 kick-start remains 1

  sim.setLocked(false);
  sim.step(0.1, now);
  assert.equal(last.telemetry.locked, false);
  assert.equal(last.telemetry.zeroStart, true); // independent of locked!

  // Manual gear switches to Closed and is not overwritten on tick at standstill
  sim.setGear(2);
  assert.equal(sim.gearbox.mode, 'Closed');
  now += 1000;
  sim.step(0.5, now);
  assert.equal(sim.gear, 2);
  assert.equal(last.telemetry.speedMode, 2);
});

test('Simulator thermal physics: holding Accel at full speed heats motorTemp > 80 °C, releasing cools down', () => {
  let now = 0;
  const sim = new Simulator({ onTelemetry: () => {}, now: () => now });
  sim.setGearboxConnection(true, true);
  assert.equal(sim.motorTemp, 25);

  sim.setAccelerating(true);
  // First 3s accelerates toward cap (20 km/h) -> gentle warm-up below 40 °C
  for (let i = 0; i < 3; i++) {
    now += 1000;
    sim.step(1.0, now);
  }
  assert.ok(sim.motorTemp > 25 && sim.motorTemp < 40, `expected gentle warm-up, got ${sim.motorTemp}`);

  // Continue holding Accel at full speed (cap=20 km/h) -> heats above 80 °C (capped at 100 °C)
  for (let i = 0; i < 12; i++) {
    now += 1000;
    sim.step(1.0, now);
  }
  assert.equal(sim.speed, 20);
  assert.ok(sim.motorTemp > 80, `expected motorTemp > 80 at sustained full speed, got ${sim.motorTemp}`);
  const peakTemp = sim.motorTemp;

  // Release Accel -> motorTemp decreases toward 25 °C floor
  sim.setAccelerating(false);
  for (let i = 0; i < 5; i++) {
    now += 1000;
    sim.step(1.0, now);
  }
  assert.ok(sim.motorTemp < peakTemp, `expected motorTemp < ${peakTemp}, got ${sim.motorTemp}`);
  assert.ok(sim.motorTemp >= 25);
});

test('Simulator Closed-mode _speedCap scales with speedLimit / 20', () => {
  const sim = new Simulator();
  sim.setSpeedLimit(40);
  sim.setAccelerating(true);
  sim.setGear(1); // base cap 10 -> scaled 20
  assert.equal(sim._speedCap(), 20);

  sim.setSpeedLimit(15);
  sim.setAccelerating(true);
  sim.setGear(2); // base cap 15 -> scaled 11.25
  assert.equal(sim._speedCap(), 11.25);
});

function regenSim(speed, { ebrake = 0, braking = false, accel = false } = {}) {
  let last = null;
  const sim = new Simulator({ onTelemetry: (ev) => { last = ev; }, now: () => 0 });
  sim.speed = speed;
  sim.setEbrake(ebrake);
  sim.setAccelerating(accel);
  sim.setBraking(braking);
  return { sim, get last() { return last; } };
}

test('Simulator accelerating reports positive power', () => {
  const h = regenSim(10, { accel: true });
  h.sim.step(0.1, 0);
  assert.ok(h.last.extended.power > 0);
});

test('Simulator release at speed reports negative power and current', () => {
  const h = regenSim(15);
  h.sim.step(0.1, 0);
  assert.ok(h.last.extended.power < 0);
  assert.ok(h.last.extended.current < 0);
});

test('Simulator braking regen exceeds coasting regen', () => {
  const a = regenSim(15); a.sim.step(0, 0);
  const b = regenSim(15, { braking: true }); b.sim.step(0, 0);
  assert.ok(Math.abs(b.last.extended.power) > Math.abs(a.last.extended.power));
});

test('Simulator ebrake level 3 regen exceeds level 1', () => {
  const a = regenSim(15, { ebrake: 1 }); a.sim.step(0, 0);
  const b = regenSim(15, { ebrake: 3 }); b.sim.step(0, 0);
  assert.ok(Math.abs(b.last.extended.power) > Math.abs(a.last.extended.power));
});

test('Simulator standstill after release reports zero power', () => {
  const h = regenSim(0);
  h.sim.step(0.1, 0);
  assert.equal(h.last.extended.power, 0);
});

test('Simulator regen never exceeds 100% battery and does not drain', () => {
  const h = regenSim(15, { braking: true });
  h.sim.battery = 99.99999;
  let prev = h.sim.battery;
  for (let i = 0; i < 5; i++) {
    h.sim.speed = 15;
    h.sim.step(0.1, 0);
    assert.ok(h.sim.battery <= 100);
    assert.ok(h.sim.battery >= prev);
    prev = h.sim.battery;
  }
});
