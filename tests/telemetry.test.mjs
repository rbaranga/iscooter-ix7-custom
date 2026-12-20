import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Telemetry, faultText } from '../app/telemetry.js';
import { buildFrame } from '../app/crc.js';

test('faultText: 0 means no fault; any other code shows the number only', () => {
  assert.equal(faultText(0), null);
  assert.equal(faultText(undefined), null);
  assert.equal(faultText(12), 'Fault code 12');
});

function hexToBytes(hex) {
  return Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16)));
}

test('Telemetry.parse: live §5 0x20 frame (standstill, lights ON, DE.1.00)', () => {
  const frame = hexToBytes('1aa120031218000062000000140000008021202003030dd3031ff1');
  const t = Telemetry.parse(frame);
  assert.ok(t);
  assert.equal(t.lights, 0x18); // rear (b3) + head (b4)
  assert.equal(t.brake, false);
  assert.equal(t.lockHasPwd, false);
  assert.equal(t.locked, false);
  assert.equal(t.charging, false);
  assert.equal(t.fault, 0);
  assert.equal(t.battery, 98); // 0x62
  assert.equal(t.speed, 0);
  assert.equal(t.currentSpeedLimit, 20); // b[12] = 0x14
  assert.equal(t.speedLimit, 20);
  assert.equal(t.speedMode, 0);
  assert.equal(t.unit, 0);
  assert.equal(t.twoWheelDrive, false);
  assert.equal(t.ebrake, 0);
  assert.equal(t.zeroStart, true); // b[16] = 0x80 -> kick-start
  assert.equal(t.cruise, false);
  assert.equal(t.protocol, 0x21); // 1.01
  assert.equal(t.meter, 0x20); // 1.00
  assert.equal(t.controller, 0x20); // 1.00
  assert.equal(t.country, 0x03); // DE
  assert.equal(t.meterSupplier, 0x03); // BSW
  assert.equal(t.controllerSupplier, 0x0d);
});

test('Telemetry.parse: riding 10-bit speed, brake, lock, 2WD, e-brake, cruise', () => {
  // speed = 25.8 km/h -> raw 258 = (0x01 << 8) | 0x02
  const payload = [
    0x18,       // [5] lights ON (head+rear)
    0x28,       // [6] brake 0x08 + lock 0x20
    0x00,       // [7] fault
    87,         // [8] battery 87%
    0x02,       // [9] speed lo
    0x00,       // [10] avgSpeed lo
    0x00,       // [11] remCharge lo
    20,         // [12] currentSpeedLimit = 20
    0x01,       // [13] speed hi bits 0..1 = 1 -> 258 * 0.1 = 25.8
    0x00,       // [14] bmsData
    0x7a,       // [15] mode=2 | unit=1 (0x08) | 2WD (0x10) | ebrake=3 (0x60)
    0xc0,       // [16] zeroStart (1=kick) + cruise
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d, // [17..22]
  ];
  const frame = buildFrame(0x20, 0x03, new Uint8Array(payload));
  const t = Telemetry.parse(frame);
  assert.ok(t);
  assert.equal(t.speed, 25.8);
  assert.equal(t.currentSpeedLimit, 20);
  assert.equal(t.brake, true);
  assert.equal(t.locked, true);
  assert.equal(t.speedMode, 2);
  assert.equal(t.unit, 1);
  assert.equal(t.twoWheelDrive, true);
  assert.equal(t.ebrake, 3);
  assert.equal(t.zeroStart, true);
  assert.equal(t.cruise, true);
});

test('R8 iX4 bug fix: b[15] b4 sets 2WD (never locked); b[6] b4 lockHasPwd != locked', () => {
  const payload = [
    0x00, // [5]
    0x10, // [6] b4 lockHasPwd=1, b5 lockStatus=0
    0x00, // [7]
    90,   // [8]
    0, 0, 0, 20, 0, 0,
    0x10, // [15] b4 = 2WD
    0x00, // [16]
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ];
  const t = Telemetry.parse(buildFrame(0x20, 0x03, new Uint8Array(payload)));
  assert.equal(t.twoWheelDrive, true);
  assert.equal(t.lockHasPwd, true);
  assert.equal(t.locked, false);
});

test('Telemetry.parse rejects short, malformed, or wrong-cmd frames', () => {
  assert.equal(Telemetry.parse(new Uint8Array([0x1a, 0xa1])), null);
  assert.equal(Telemetry.parse(new Uint8Array(22)), null);
  assert.equal(Telemetry.parse(hexToBytes('1aa12103120000c814000000001300000000000b0f030d31cf1ff1')), null);
});

test('Telemetry.parseExtended: live §5 0x21 frame', () => {
  const frame = hexToBytes('1aa12103120000c814000000001300000000000b0f030d31cf1ff1');
  const ext = Telemetry.parseExtended(frame);
  assert.ok(ext);
  assert.equal(ext.power, 0);
  assert.equal(ext.voltage, 53.2);
  assert.equal(ext.current, 0);
  assert.equal(ext.trip, 0);
  assert.equal(ext.odo, 19);
  assert.equal(ext.motorTemp, 11);
  assert.equal(ext.gearsMask, 0x0f);
});

test('Telemetry.parseExtended: signed regen power/current and raw payload support', () => {
  const payload = new Uint8Array(18);
  // power = -25.5 W (-255 = 0xFF01)
  payload[0] = 0x01; payload[1] = 0xff;
  // voltage = 53.20 V (5320 = 0x14C8)
  payload[2] = 0xc8; payload[3] = 0x14;
  // current = -0.48 A (-48 = 0xFFD0)
  payload[4] = 0xd0; payload[5] = 0xff;
  // trip = 3.4 km (34 = 0x0022)
  payload[6] = 0x22; payload[7] = 0x00;
  // odo = 42 km
  payload[8] = 42; payload[9] = 0;
  payload[14] = 28; // motorTemp
  payload[15] = 0x0f; // gearsMask
  const ext = Telemetry.parseExtended(payload);
  assert.equal(ext.power, -25.5);
  assert.equal(ext.voltage, 53.2);
  assert.equal(ext.current, -0.48);
  assert.equal(ext.trip, 3.4);
  assert.equal(ext.odo, 42);
  assert.equal(ext.motorTemp, 28);
  assert.equal(ext.gearsMask, 0x0f);
  assert.equal(Telemetry.parseExtended(new Uint8Array([1, 2, 3])), null);
});
