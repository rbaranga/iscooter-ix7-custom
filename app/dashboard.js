// DOM dashboard & controls wiring (R11, R12, R13).
// Renders parsed telemetry to the DOM and wires UI controls to BLE (connected
// mode) or Simulator (demo mode). All BLE opcodes per controls.js / spec R6/R12.
//
// Daytime coupled brake-flash: pulses 0x33 ch0 on brake while headlight OFF,
// restores OFF on brake release. Suppressed while headlight manually ON.

import { Telemetry } from './telemetry.js';
import { Gearbox } from './gearbox.js';
import * as controls from './controls.js';
import { wakeLock } from './wake-lock.js';

const GEAR_LABELS = ['Walk', 'Eco', 'Race', 'Sport'];
const GEAR_KMH = [6, 10, 15, 20];
const EBRAKE_LABELS = ['Adaptive', 'Weak', 'Medium', 'Strong'];
const COUNTRY_LABELS = { 1: 'US', 2: 'EU', 3: 'DE', 4: 'ES', 5: 'BR', 6: 'RU' };
const SUPPLIER_LABELS = { 3: 'BSW' };

function fmtVer(v) {
  return `${v >>> 5}.${String(v & 0x1f).padStart(2, '0')}`;
}

export class Dashboard {
  constructor({ ble, simulator, el = null, promptFn = null } = {}) {
    this.ble = ble || null;
    this.simulator = simulator || null;
    this.el = el || document;

    this.demoMode = false;
    this.connected = false;
    this.headlightOn = false;
    this.locked = false;
    this.cruiseOn = false;
    this.ebrakeLevel = 0;
    this.driveMode = 0;
    this.unit = 0;
    this.speedLimit = 20;
    this.speedLimitBounds = { min: 6, max: 20 };
    this.brakeFlashEnabled = false;

    this.gearbox = new Gearbox({ mode: 'Open' });
    this.brakeFlash = new controls.BrakeFlash();

    this._unsubBle = null;
    this._unsubConn = null;
    this._lastTelemetry = null;
    this._lastExtended = null;
    this._promptFn = promptFn || (typeof globalThis.prompt === 'function' ? globalThis.prompt.bind(globalThis) : null);

    // Bound handlers
    this._onTelemetry = this._onTelemetry.bind(this);
    this._onAccel = this._onAccel.bind(this);
    this._onBrake = this._onBrake.bind(this);
    this._onFrame = this._onFrame.bind(this);

    this._refs = {};
  }

  // ------------------------------------------------------------------ init

  init() {
    this._cacheRefs();
    this._wireControls();
    if (this.ble && typeof this.ble.onConnectionChange === 'function') {
      this._unsubConn = this.ble.onConnectionChange((isConn, reason) => {
        this.connected = isConn;
        this.gearbox.setConnectionState(isConn);
        this.gearbox.setWakeLock(wakeLock.active);
        if (isConn && !this.demoMode) {
          this._startBleTelemetry();
        } else if (!isConn && !this.demoMode) {
          this._stopBleTelemetry();
          this._setStatus(reason === 'link lost' ? 'Link lost — reconnecting' : 'Offline', reason === 'link lost' ? 'warn' : '');
        }
        this._updateModeUI();
      });
    }
    this._switchMode(this.demoMode);
    return this;
  }

  // ------------------------------------------------------------------ mode

  setDemoMode(on) {
    this.demoMode = !!on;
    this._switchMode(this.demoMode);
  }

  _switchMode(demo) {
    this._stopSim();
    this._stopBleTelemetry();

    if (demo) {
      this._startSim();
    } else if (this.ble && this.ble.connected) {
      this._startBleTelemetry();
    } else {
      this._setStatus('Offline', '');
    }

    this._updateModeUI();
  }

  _startSim() {
    if (!this.simulator) return;
    this.simulator.setGearboxConnection(true, true);
    this.simulator.setGearboxMode(this.gearbox.mode);
    this.simulator.onTelemetry = this._onTelemetry;
    this.simulator.start();
    this._setStatus('Demo mode — no BLE', 'demo');
  }

  _stopSim() {
    if (this.simulator) {
      this.simulator.stop();
      this.simulator.onTelemetry = null;
    }
  }

  _startBleTelemetry() {
    if (!this.ble || !this.ble.connected) return;
    this._stopBleTelemetry();
    this._unsubBle = this.ble.onFrame(this._onFrame);
    this.connected = true;
    this.gearbox.setConnectionState(true);
    this.gearbox.setWakeLock(wakeLock.active);
    this._setStatus('Connected', 'connected');
  }

  _stopBleTelemetry() {
    if (this._unsubBle) {
      this._unsubBle();
      this._unsubBle = null;
    }
  }

  // ------------------------------------------------------------------ telemetry in

  _onFrame(frame) {
    if (!frame) return;
    const len = frame.len ?? (frame.payload ? frame.payload.length : 0);
    const raw = new Uint8Array([0x1a, 0xa1, frame.cmd, frame.type, len, ...(frame.payload || [])]);

    if (frame.cmd === 0x20) {
      const t = Telemetry.parse(raw);
      if (!t) return;
      this._lastTelemetry = t;
      this._onTelemetry({ frame: raw, telemetry: t, extended: this._lastExtended });
    } else if (frame.cmd === 0x21) {
      const ext = Telemetry.parseExtended(raw);
      if (!ext) return;
      this._lastExtended = ext;
      if (this._lastTelemetry) {
        this._onTelemetry({ telemetry: this._lastTelemetry, extended: ext });
      }
    } else if (frame.cmd === 0x62 && frame.payload && frame.payload.length >= 2) {
      this.speedLimitBounds = { min: frame.payload[0], max: frame.payload[1] };
      if (this._refs.limitBounds) {
        this._refs.limitBounds.textContent = `${frame.payload[0]} - ${frame.payload[1]} km/h`;
      }
    } else if (frame.type === 0x89) {
      this._setStatus('Wrong lock PIN (0x89)', 'error');
    }
  }

  _onTelemetry({ telemetry, extended }) {
    if (!telemetry) return;
    this._lastTelemetry = telemetry;
    if (extended) this._lastExtended = extended;

    this.locked = telemetry.locked;
    this.cruiseOn = telemetry.cruise;
    this.ebrakeLevel = telemetry.ebrake;
    this.driveMode = telemetry.twoWheelDrive ? 1 : 0;
    this.unit = telemetry.unit;
    this.speedLimit = telemetry.speedLimit;

    // Do not overwrite manual headlight state while brake-flash is actively pulsing ch0
    if (!this.brakeFlash.flashing) {
      this.headlightOn = (telemetry.lights & 0x18) !== 0;
      this.brakeFlash.setHeadlight(this.headlightOn);
    }

    // Daytime coupled brake-flash: pulses ch0 on brake while headlight OFF
    if (this.brakeFlashEnabled) {
      const flashFrame = this.brakeFlash.update(telemetry.brake);
      if (flashFrame) {
        if (this.demoMode && this.simulator) {
          this.simulator.setLights(flashFrame.payload[1] > 0);
        } else if (this.ble && this.ble.connected) {
          this.ble.write(flashFrame.cmd, flashFrame.type, flashFrame.payload).catch(() => {});
        }
      }
    }

    // Open-mode Gearbox in active BLE connection (requires BLE + Wake Lock)
    if (!this.demoMode && this.ble && this.ble.connected) {
      this.gearbox.setConnectionState(true);
      this.gearbox.setWakeLock(wakeLock.active);
      if (this.gearbox.mode === 'Open') {
        const prevGear = this.gearbox.gear;
        const gb = this.gearbox.update(telemetry.speed, this.speedLimitBounds.max);
        if (gb.gear !== prevGear && this.gearbox.wakeLock) {
          this._sendControl(controls.setRidingMode(gb.gear));
        }
      }
    }

    this._render(telemetry, extended || this._lastExtended);
  }

  // ------------------------------------------------------------------ render

  _render(t, ext) {
    const r = this._refs;

    // Speed: large tabular numerals respecting unit (0=km/h, 1=mph)
    const speedDisp = t.unit === 1 ? (t.speed * 0.621371).toFixed(1) : t.speed.toFixed(1);
    if (r.speed) r.speed.textContent = speedDisp;
    if (r.speedUnit) r.speedUnit.textContent = t.unit === 1 ? 'mph' : 'km/h';

    // Gear + active riding mode button highlight + mode badge
    if (r.gear) r.gear.textContent = String(t.speedMode);
    if (r.gearLabel) r.gearLabel.textContent = GEAR_LABELS[t.speedMode] ?? '—';
    if (r.gearKmh) r.gearKmh.textContent = GEAR_KMH[t.speedMode] != null ? `${GEAR_KMH[t.speedMode]} km/h` : '—';

    for (const g of [0, 1, 2, 3]) {
      const btn = r[`mode${g}`];
      if (btn && btn.classList) {
        btn.classList.toggle('active', t.speedMode === g);
      }
    }

    this._updateModeBadge();

    // Battery / voltage / current / power
    if (r.battery) r.battery.textContent = `${t.battery} %`;
    if (r.voltage) r.voltage.textContent = ext ? ext.voltage.toFixed(2) + ' V' : '— V';
    if (r.current) r.current.textContent = ext ? ext.current.toFixed(2) + ' A' : '— A';
    if (r.power) r.power.textContent = ext ? ext.power.toFixed(1) + ' W' : '— W';

    // Trip / ODO / Motor temp (from 0x21)
    if (r.trip) r.trip.textContent = ext ? ext.trip.toFixed(1) + ' km' : '— km';
    if (r.odo) r.odo.textContent = ext ? ext.odo + ' km' : '— km';
    if (r.motorTemp) r.motorTemp.textContent = ext && ext.motorTemp !== undefined ? Math.round(ext.motorTemp) + ' °C' : '— °C';

    // Brake lever (preserve .val)
    if (r.brake) {
      r.brake.textContent = t.brake ? 'ON' : 'off';
      r.brake.className = t.brake ? 'val on' : 'val off';
    }

    // Lights (preserve .val)
    if (r.lights) {
      r.lights.textContent = t.lights ? 'ON' : 'off';
      r.lights.className = t.lights ? 'val on' : 'val off';
    }

    // Lock (preserve .val)
    if (r.lock) {
      r.lock.textContent = t.locked ? 'LOCKED' : 'unlocked';
      r.lock.className = t.locked ? 'val locked' : 'val unlocked';
    }

    // Cruise (preserve .val)
    if (r.cruise) {
      r.cruise.textContent = t.cruise ? 'ON' : 'off';
      r.cruise.className = t.cruise ? 'val on' : 'val off';
    }

    // E-brake / Drive / Unit / Speed limit / ZeroStart
    if (r.ebrake) r.ebrake.textContent = EBRAKE_LABELS[t.ebrake] ?? '—';
    if (r.drive) r.drive.textContent = t.twoWheelDrive ? '2WD' : '1WD';
    if (r.unitSel) r.unitSel.textContent = t.unit === 1 ? 'mph' : 'km/h';
    if (r.speedLimit) r.speedLimit.textContent = t.speedLimit + ' km/h';
    if (r.zeroStart) r.zeroStart.textContent = t.zeroStart ? 'off (kick)' : 'on';

    // Versions + footer summary
    const countryLabel = COUNTRY_LABELS[t.country] ?? String(t.country);
    const supplierLabel = SUPPLIER_LABELS[t.meterSupplier] ?? String(t.meterSupplier);
    if (r.versions) {
      r.versions.textContent = `proto ${fmtVer(t.protocol)} / meter ${fmtVer(t.meter)} / ctrl ${fmtVer(t.controller)} / ${countryLabel} / ${supplierLabel}`;
    }
    if (r.wakeLockStatus) r.wakeLockStatus.textContent = wakeLock.active ? 'active' : 'inactive';
  }

  _updateModeBadge() {
    const r = this._refs;
    const activeGb = this.demoMode && this.simulator ? this.simulator.gearbox : this.gearbox;
    const gbMode = activeGb.mode;

    let badge = 'Offline';
    if (this.demoMode) {
      badge = `${gbMode} (demo)`;
    } else if (this.connected || (this.ble && this.ble.connected)) {
      if (gbMode === 'Open') {
        badge = wakeLock.active ? 'Open (BLE)' : 'Open (no WakeLock)';
      } else {
        badge = 'Closed (BLE)';
      }
    }
    if (r.modeBadge) r.modeBadge.textContent = badge;
    if (r.gearboxBtn) r.gearboxBtn.textContent = `Gearbox: ${gbMode}`;
    if (r.wakeLockStatus) r.wakeLockStatus.textContent = wakeLock.active ? 'active' : 'inactive';
  }

  // ------------------------------------------------------------------ DOM refs

  _cacheRefs() {
    const ids = [
      'speed', 'speedUnit', 'gear', 'gearLabel', 'gearKmh', 'modeBadge',
      'battery', 'voltage', 'current', 'power', 'trip', 'odo', 'motorTemp',
      'brake', 'lights', 'lock', 'cruise', 'ebrake', 'drive', 'unitSel',
      'speedLimit', 'zeroStart', 'versions', 'wakeLockStatus', 'limitBounds',
      'hdrStatus', 'appStatus', 'status', 'demoPad', 'menuBtn', 'infoPanel',
      'mode0', 'mode1', 'mode2', 'mode3',
      'lightBtn', 'cruiseBtn', 'ebrakeBtn', 'driveBtn', 'unitBtn',
      'limitBtn', 'lockBtn', 'gearboxBtn', 'brakeFlashBtn',
      'demoBtn', 'connBtn', 'accelBtn', 'brakeBtn',
    ];
    for (const id of ids) {
      const el = this.el.querySelector ? this.el.querySelector(`#${id}`) : this.el.getElementById(id);
      if (el) this._refs[id] = el;
    }
  }

  _updateModeUI() {
    const r = this._refs;
    const isBleConn = !!(this.ble && this.ble.connected);
    if (r.demoBtn) r.demoBtn.textContent = this.demoMode ? 'Exit Demo' : 'Demo Mode';
    if (r.connBtn) {
      r.connBtn.disabled = this.demoMode;
      r.connBtn.textContent = isBleConn ? 'Disconnect' : 'Connect';
    }
    if (r.demoPad && r.demoPad.style) {
      r.demoPad.style.display = this.demoMode ? 'flex' : 'none';
    }
    this._updateModeBadge();
  }

  _setStatus(msg, kind) {
    const cls = kind ? `status ${kind}` : 'status';
    if (this._refs.appStatus) {
      this._refs.appStatus.textContent = msg;
      this._refs.appStatus.className = cls;
    }
    if (this._refs.status) {
      this._refs.status.textContent = msg;
      this._refs.status.className = cls;
    }
    if (this._refs.hdrStatus) {
      const hdrText = kind === 'connected' ? 'Connected' : (kind === 'demo' ? 'Demo' : (kind === 'error' ? 'Error' : (kind === 'warn' ? 'Warning' : 'Offline')));
      this._refs.hdrStatus.textContent = hdrText;
      this._refs.hdrStatus.className = cls;
    }
  }

  // ------------------------------------------------------------------ speed limit helper

  applySpeedLimit(value) {
    const currentSpeed = this.demoMode
      ? (this.simulator ? this.simulator.speed : 0)
      : (this._lastTelemetry ? this._lastTelemetry.speed : 0);
    if (currentSpeed > 0) {
      this._setStatus('Stop before changing speed limit', 'warn');
      return false;
    }

    const { min, max } = this.speedLimitBounds;
    if (!Number.isInteger(value) || value < min || value > max) {
      this._setStatus(`Speed limit must be ${min}-${max} km/h`, 'warn');
      return false;
    }

    this.speedLimit = value;
    this._sendControl(controls.speedLimit(value));
    if (this.demoMode && this.simulator) this.simulator.setSpeedLimit(value);
    return true;
  }

  // ------------------------------------------------------------------ controls wiring

  _wireControls() {
    const r = this._refs;

    // Info drawer toggle
    if (r.menuBtn && r.infoPanel) {
      r.menuBtn.addEventListener('click', () => {
        const nextHidden = !r.infoPanel.hidden;
        r.infoPanel.hidden = nextHidden;
        if (typeof r.menuBtn.setAttribute === 'function') {
          r.menuBtn.setAttribute('aria-expanded', String(!nextHidden));
        }
      });
    }

    // Riding mode buttons (0x35) -> manual override switches Gearbox to Closed (R13)
    for (const g of [0, 1, 2, 3]) {
      const btn = r[`mode${g}`];
      if (btn) {
        btn.addEventListener('click', () => {
          this.gearbox.setGear(g);
          if (this.demoMode && this.simulator) {
            this.simulator.setGear(g);
          }
          this._updateModeBadge();
          this._sendControl(controls.setRidingMode(g));
        });
      }
    }

    // Cruise toggle (0x38)
    if (r.cruiseBtn) {
      r.cruiseBtn.addEventListener('click', () => {
        this.cruiseOn = !this.cruiseOn;
        this._sendControl(controls.cruise(this.cruiseOn));
      });
    }

    // E-brake level (0x37)
    if (r.ebrakeBtn) {
      r.ebrakeBtn.addEventListener('click', () => {
        this.ebrakeLevel = (this.ebrakeLevel + 1) % 4;
        this._sendControl(controls.ebrake(this.ebrakeLevel));
      });
    }

    // Drive mode 1WD/2WD (0x3B)
    if (r.driveBtn) {
      r.driveBtn.addEventListener('click', () => {
        this.driveMode = this.driveMode === 0 ? 1 : 0;
        this._sendControl(controls.driveMode(this.driveMode));
      });
    }

    // Unit km/h/mph (0x3C)
    if (r.unitBtn) {
      r.unitBtn.addEventListener('click', () => {
        this.unit = this.unit === 0 ? 1 : 0;
        this._sendControl(controls.unit(this.unit));
      });
    }

    // Light toggle (0x33)
    if (r.lightBtn) {
      r.lightBtn.addEventListener('click', () => {
        this.headlightOn = !this.headlightOn;
        this.brakeFlash.setHeadlight(this.headlightOn);
        this._sendControl(controls.light(this.headlightOn));
      });
    }

    // Speed limit (0x36) — blocked while moving, bounded by 0x62 min/max
    if (r.limitBtn) {
      r.limitBtn.addEventListener('click', () => {
        const currentSpeed = this.demoMode
          ? (this.simulator ? this.simulator.speed : 0)
          : (this._lastTelemetry ? this._lastTelemetry.speed : 0);
        if (currentSpeed > 0) {
          this._setStatus('Stop before changing speed limit', 'warn');
          return;
        }
        if (this.ble && this.ble.connected && !this.demoMode) {
          const q = controls.query(0x62);
          this.ble.write(q.cmd, q.type, q.payload).catch(() => {});
        }
        const { min, max } = this.speedLimitBounds;
        if (!this._promptFn) return;
        const v = this._promptFn(`Speed limit (km/h, ${min}-${max}):`, String(this.speedLimit || max));
        if (v === null || v === undefined) return;
        this.applySpeedLimit(parseInt(v, 10));
      });
    }

    // Temporary lock 0x32 [0x02] / unlock [0x00] — no PIN, one tap
    if (r.lockBtn) {
      r.lockBtn.addEventListener('click', () => {
        this.locked = !this.locked;
        this._sendControl(controls.lock(this.locked));
      });
    }

    // Open/Closed gearbox toggle
    if (r.gearboxBtn) {
      r.gearboxBtn.addEventListener('click', () => {
        if (this.gearbox.mode === 'Open') {
          this.gearbox.setClosed();
          if (this.simulator) this.simulator.setGearboxMode('Closed');
        } else {
          this.gearbox.setOpen();
          if (this.simulator) this.simulator.setGearboxMode('Open');
        }
        this._updateModeBadge();
      });
    }

    // Daytime coupled brake-flash toggle (R12)
    if (r.brakeFlashBtn) {
      r.brakeFlashBtn.addEventListener('click', () => {
        this.brakeFlashEnabled = !this.brakeFlashEnabled;
        if (!this.brakeFlashEnabled && this.brakeFlash.flashing) {
          this.brakeFlash.flashing = false;
          if (!this.headlightOn) {
            this._sendControl(controls.light(false));
          }
        }
        r.brakeFlashBtn.textContent = `Daytime Brake Flash (headlight-coupled): ${this.brakeFlashEnabled ? 'ON' : 'OFF'}`;
        if (typeof r.brakeFlashBtn.setAttribute === 'function') {
          r.brakeFlashBtn.setAttribute('aria-pressed', String(this.brakeFlashEnabled));
        }
        if (r.brakeFlashBtn.classList) {
          r.brakeFlashBtn.classList.toggle('active', this.brakeFlashEnabled);
        }
      });
    }

    // Demo / connect toggle
    if (r.demoBtn) {
      r.demoBtn.addEventListener('click', () => {
        this.setDemoMode(!this.demoMode);
      });
    }

    if (r.connBtn) {
      r.connBtn.addEventListener('click', async () => {
        if (this.demoMode || !this.ble) return;
        try {
          if (!this.ble.connected) {
            const device = await this.ble.scan();
            await this.ble.connect(device);
            this._startBleTelemetry();
            // Handshake: 0x41 [0], 0x30 [1], and query 0x62 speed limit bounds
            const initCmds = [...controls.hello(), controls.query(0x62)];
            Promise.allSettled(
              initCmds.map((c) => this.ble.write(c.cmd, c.type, c.payload)),
            ).catch(() => {});
          } else {
            this._stopBleTelemetry();
            await this.ble.disconnect();
            this.connected = false;
            this.gearbox.setConnectionState(false);
            this.gearbox.setWakeLock(false);
            this._setStatus('Offline', '');
          }
        } catch (err) {
          this._setStatus('BLE error: ' + err.message, 'error');
        }
        this._updateModeUI();
      });
    }

    // Accelerate / brake buttons for demo mode
    if (r.accelBtn) {
      r.accelBtn.addEventListener('pointerdown', this._onAccel);
      r.accelBtn.addEventListener('pointerup', this._onAccel);
      r.accelBtn.addEventListener('pointerleave', this._onAccel);
    }
    if (r.brakeBtn) {
      r.brakeBtn.addEventListener('pointerdown', this._onBrake);
      r.brakeBtn.addEventListener('pointerup', this._onBrake);
      r.brakeBtn.addEventListener('pointerleave', this._onBrake);
    }
  }

  _onAccel(ev) {
    if (!this.demoMode || !this.simulator) return;
    const on = ev.type === 'pointerdown';
    this.simulator.setAccelerating(on);
  }

  _onBrake(ev) {
    if (!this.demoMode || !this.simulator) return;
    this.simulator.setBraking(ev.type === 'pointerdown');
  }

  // ------------------------------------------------------------------ send

  async _sendControl(ctl) {
    if (this.demoMode) {
      if (!this.simulator) return;
      if (ctl.cmd === controls.OP.GEAR) {
        this.simulator.setGear(ctl.payload[0]);
      } else if (ctl.cmd === controls.OP.CRUISE) {
        this.simulator.setCruise(ctl.payload[0] === 5);
      } else if (ctl.cmd === controls.OP.EBRAKE) {
        this.simulator.setEbrake(ctl.payload[0]);
      } else if (ctl.cmd === controls.OP.DRIVE) {
        this.simulator.setDriveMode(ctl.payload[0]);
      } else if (ctl.cmd === controls.OP.UNIT) {
        this.simulator.setUnit(ctl.payload[0]);
      } else if (ctl.cmd === controls.OP.SPEED_LIMIT) {
        this.simulator.setSpeedLimit(ctl.payload[0]);
      } else if (ctl.cmd === controls.OP.LIGHT) {
        this.simulator.setLights(ctl.payload[1] > 0);
        this.headlightOn = ctl.payload[1] > 0;
        this.brakeFlash.setHeadlight(this.headlightOn);
      } else if (ctl.cmd === controls.OP.LOCK) {
        this.simulator.setLocked(ctl.payload[0] === 0x02);
        this.locked = ctl.payload[0] === 0x02;
      }
      return;
    }
    if (!this.ble || !this.ble.connected) {
      this._setStatus('Not connected — switch to Demo mode', 'warn');
      return;
    }
    try {
      await this.ble.write(ctl.cmd, ctl.type, ctl.payload);
    } catch (err) {
      this._setStatus('Write failed: ' + err.message, 'error');
    }
  }
}
