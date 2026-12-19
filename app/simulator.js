// Demo / Simulator mode (R10): zero BLE calls, simulates accel / brake /
// telemetry / gearbox shifts. Drives the dashboard via onTelemetry(frame).
// Runs entirely offline; no Web Bluetooth, no navigator.

import { buildFrame } from './crc.js';
import { Telemetry } from './telemetry.js';
import { Gearbox } from './gearbox.js';

const ACCEL_KMH_S = 6.0;     // km/h per second when accelerating
const BRAKE_KMH_S = 10.0;    // km/h per second when braking
const ROLLOFF_KMH_S = 1.0;   // natural decel when neither accel nor brake
const TICK_MS = 100;         // simulation tick interval

function writeS16LE(arr, offset, value) {
  const v = Math.trunc(value) & 0xffff;
  arr[offset] = v & 0xff;
  arr[offset + 1] = (v >>> 8) & 0xff;
}

export class Simulator {
  constructor({ onTelemetry, now = Date.now } = {}) {
    this.onTelemetry = onTelemetry || null;
    this.now = now;

    this.running = false;
    this.timer = null;
    this.lastTick = 0;

    this.speed = 0;          // km/h
    this.targetSpeed = 0;    // km/h (what rider wants)
    this.braking = false;
    this.accelerating = false;

    this.battery = 100;
    this.voltage = 53.2;     // V
    this.current = 0;        // A
    this.power = 0;          // W
    this.trip = 0;           // km
    this.odo = 19;           // km
    this.motorTemp = 25;     // C

    this.gearbox = new Gearbox({ mode: 'Open', now });
    this.gear = 0;
    this.lights = false;
    this.locked = false;
    this.cruise = false;
    this.zeroStart = true;   // DE.1.00 kick-start always 1 (0x80)
    this.ebrakeLevel = 0;
    this.unit = 0;           // 0 km/h / 1 mph
    this.driveMode = 0;      // 0 1WD / 1 2WD
    this.speedLimit = 20;

    // Protocol / version bytes (DE.1.00 per §5)
    this.protocol = 0x21;    // 1.01
    this.meter = 0x20;       // 1.00
    this.controller = 0x20;  // 1.00
    this.country = 0x03;     // DE
    this.meterSupplier = 0x03; // BSW
    this.controllerSupplier = 0x0d;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastTick = this.now();
    this._tick();
  }

  stop() {
    this.running = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  setAccelerating(on) {
    this.accelerating = !!on;
    if (this.accelerating) {
      this.targetSpeed = this.speedLimit;
    } else if (this.cruise) {
      this.targetSpeed = this.speed;
    } else {
      this.targetSpeed = 0;
    }
  }

  setBraking(on) { this.braking = !!on; }
  setTargetSpeed(v) { this.targetSpeed = Math.max(0, Math.min(this.speedLimit, v)); }
  setLights(on) { this.lights = !!on; }
  setLocked(locked) { this.locked = !!locked; }
  setCruise(on) {
    this.cruise = !!on;
    if (this.cruise && this.targetSpeed === 0 && this.speed > 0) {
      this.targetSpeed = this.speed;
    }
  }
  setEbrake(level) { this.ebrakeLevel = Math.max(0, Math.min(3, level)); }
  setUnit(unit) { this.unit = unit ? 1 : 0; }
  setDriveMode(mode) { this.driveMode = mode ? 1 : 0; }
  setSpeedLimit(v) {
    this.speedLimit = Math.max(0, Math.min(255, v));
    this.targetSpeed = Math.min(this.targetSpeed, this.speedLimit);
  }
  setGear(gear) {
    this.gearbox.setGear(gear);
    this.gear = this.gearbox.gear;
  }
  setGearboxMode(mode) {
    if (mode === 'Closed') this.gearbox.setClosed();
    else this.gearbox.setOpen();
  }
  setGearboxConnection(connected, wakeLock) {
    this.gearbox.setConnectionState(connected);
    this.gearbox.setWakeLock(wakeLock);
  }

  _speedCap() {
    if (this.gearbox.mode !== 'Closed') return this.targetSpeed;
    const baseCap = [6, 10, 15, 20][this.gear];
    if (baseCap == null) return this.targetSpeed;
    const scale = this.speedLimit > 0 ? this.speedLimit / 20 : 1;
    return Math.min(this.targetSpeed, baseCap * scale);
  }

  step(dtSeconds, now = this.now()) {
    const dt = Math.max(0, dtSeconds);

    // Update speed toward target
    if (this.braking) {
      this.speed = Math.max(0, this.speed - BRAKE_KMH_S * dt);
    } else if (this.accelerating) {
      const cap = this._speedCap();
      this.speed = Math.min(cap, this.speed + ACCEL_KMH_S * dt);
    } else if (this.cruise && this.targetSpeed > 0) {
      if (this.speed < this.targetSpeed) {
        this.speed = Math.min(this.targetSpeed, this.speed + ACCEL_KMH_S * dt * 0.5);
      } else if (this.speed > this.targetSpeed) {
        this.speed = Math.max(this.targetSpeed, this.speed - BRAKE_KMH_S * dt * 0.5);
      }
    } else {
      const drag = ROLLOFF_KMH_S + this.ebrakeLevel * 0.5;
      this.speed = Math.max(0, this.speed - drag * dt);
    }

    // Gearbox shifts only in Open mode (never overwrite manual Closed gear)
    if (this.gearbox.mode === 'Open') {
      const gb = this.gearbox.update(this.speed, this.speedLimit, now, this._currentPower() > 0);
      this.gear = gb.gear;
    } else {
      this.gear = this.gearbox.gear;
    }

    // Power / battery drain
    const p = this._currentPower();
    this.power = p;
    this.current = this.voltage > 0 ? p / this.voltage : 0;
    this.battery = Math.min(100, Math.max(0, this.battery - p * 0.00005 * dt));

    // Distance (km)
    const distKm = this.speed * (dt / 3600);
    this.trip += distKm;
    this.odo += distKm;

    // Motor temp
    const cap = this._speedCap();
    if (this.accelerating && !this.braking && cap > 0 && this.speed >= cap - 0.01) {
      this.motorTemp = Math.min(100, this.motorTemp + 6.0 * dt);
    } else if (this.accelerating && !this.braking) {
      if (this.motorTemp < 40) this.motorTemp = Math.min(40, this.motorTemp + 1.5 * dt);
    } else {
      this.motorTemp = Math.max(25, this.motorTemp - 4.0 * dt);
    }

    this._emit();
  }

  _tick() {
    if (!this.running) return;
    const now = this.now();
    const dt = (now - this.lastTick) / 1000;
    this.lastTick = now;

    this.step(dt, now);
    this.timer = setTimeout(() => this._tick(), TICK_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  _currentPower() {
    if (this.accelerating && !this.braking) {
      if (this.speed <= 0) return 0;
      return Math.round((this.speed / 20) ** 2 * (this.gear + 1) * 200 * (this.driveMode ? 2 : 1)); // max 800 W 1WD, 1600 W 2WD
    }
    if (!this.braking && this.cruise && this.speed > 0 && this.speed >= this.targetSpeed - 0.05) {
      return Math.round((this.speed / 20) ** 2 * 120);
    }
    if (this.speed > 0.3) {
      const factor = [1.0, 0.6, 1.2, 1.8][this.ebrakeLevel] ?? 1.0;
      const base = (this.speed / 20) * 300 * (this.braking ? 1.5 : 1);
      return -Math.round(base * factor);
    }
    return 0;
  }

  _emit() {
    if (!this.onTelemetry) return;

    const speedRaw = Math.round(this.speed * 10); // speed * 0.1 km/h -> int tenths
    const payload20 = new Uint8Array([
      this.lights ? 0x18 : 0x00, // [5] lights (b3 rear + b4 head)
      (this.braking ? 0x08 : 0x00) | (this.locked ? 0x20 : 0x00) | (this.cruise ? 0x40 : 0x00), // [6] status1
      0x00,                       // [7] fault
      Math.round(this.battery) & 0xff, // [8] battery %
      speedRaw & 0xff,            // [9] speed lo
      0x00,                       // [10] avgSpeed lo
      0x00,                       // [11] remCharge lo
      this.speedLimit & 0xff,     // [12] currentSpeedLimit
      (speedRaw >>> 8) & 0x03,    // [13] speed hi bits 0..1
      0x00,                       // [14] bmsData
      (this.gear & 0x07) | ((this.unit & 0x01) << 3) | ((this.driveMode & 0x01) << 4) | ((this.ebrakeLevel & 0x07) << 5), // [15]
      (this.zeroStart ? 0x80 : 0x00) | (this.cruise ? 0x40 : 0x00), // [16] zeroStart b7 (1=kick), cruise b6
      this.protocol, this.meter, this.controller, this.country, // [17..20]
      this.meterSupplier, this.controllerSupplier, // [21..22]
    ]);

    const frame = buildFrame(0x20, 0x03, payload20);
    const t = Telemetry.parse(frame);

    // Extended telemetry (0x21): §5 Meter2 layout (18B payload)
    const power = this._currentPower();
    const amps = this.voltage > 0 ? power / this.voltage : 0;
    const payload21 = new Uint8Array(18);
    writeS16LE(payload21, 0, Math.round(power * 10));         // [5..6] power * 0.1 W
    writeS16LE(payload21, 2, Math.round(this.voltage * 100)); // [7..8] voltage * 0.01 V
    writeS16LE(payload21, 4, Math.round(amps * 100));         // [9..10] current * 0.01 A
    writeS16LE(payload21, 6, Math.round(this.trip * 10));    // [11..12] trip * 0.1 km
    writeS16LE(payload21, 8, Math.round(this.odo));          // [13..14] odo km
    payload21[10] = Math.max(0, Math.min(255, Math.round((this.battery / 100) * 50))); // [15] range
    payload21[11] = Math.max(0, Math.min(255, Math.round(amps * 10)));     // [16] avg current * 0.1
    payload21[12] = 100;                                      // [17] gauge brightness
    payload21[13] = 22;                                       // [18] battery temp
    payload21[14] = Math.round(this.motorTemp) & 0xff;        // [19] motor temp
    payload21[15] = 0x0f;                                     // [20] gearsMask (Walk..Sport)
    payload21[16] = 0x03;                                     // [21] motorTemp2
    payload21[17] = 0x0d;                                     // [22]

    const frame21 = buildFrame(0x21, 0x03, payload21);
    const ext = Telemetry.parseExtended(frame21);

    this.onTelemetry({ frame, frame21, telemetry: t, extended: ext });
  }
}
