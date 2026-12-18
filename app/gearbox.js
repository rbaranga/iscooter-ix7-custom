// Gearbox state machine per spec R13.
// Open mode: automatic upshift/downshift with hysteresis deadband, min dwell
// between shifts, emergency drop to gear 0 at standstill. Closed mode: rider
// selects the gear manually (override). Thresholds default [6,10,15,20] km/h
// for DE.1.00 and scale with max speed (> 20 km/h).
// Open shifting requires an active BLE connection + wake lock (set via
// setConnectionState / setWakeLock); otherwise gear 0 is held.

const DEFAULT_UP = [5.0, 9.0, 14.0];   // upshift from gear 0, 1, 2
const DEFAULT_DOWN = [3.5, 7.5, 12.5]; // downshift to gear 0, 1, 2 (indexed by from-1)
const DWELL_MS = 700;
const EMERGENCY_KMH = 0.5;

export class Gearbox {
  constructor({ mode = 'Open', now = Date.now, maxSpeed = 20 } = {}) {
    this.mode = mode; // 'Open' | 'Closed'
    this.gear = 0;
    this.lastShift = -Infinity;
    this.emergencySince = null;
    this.connected = false;
    this.wakeLock = false;
    this.maxSpeed = maxSpeed;
    this.now = now;
  }

  setClosed() { this.mode = 'Closed'; }
  setOpen() { this.mode = 'Open'; }
  setConnectionState(connected) { this.connected = !!connected; }
  setWakeLock(on) { this.wakeLock = !!on; }
  setGear(gear) {
    this.mode = 'Closed';
    this.gear = Math.max(0, Math.min(3, Math.trunc(gear)));
  }

  _now() { return typeof this.now === 'function' ? this.now() : this.now; }

  update(speedKmh, maxSpeed, now) {
    if (now === undefined) now = this._now();
    if (typeof maxSpeed === 'number' && maxSpeed > 0) {
      this.maxSpeed = maxSpeed;
    }
    const effectiveMax = this.maxSpeed > 0 ? this.maxSpeed : 20;
    const scale = effectiveMax > 20 ? effectiveMax / 20 : 1;
    const up = DEFAULT_UP.map((t) => t * scale);
    const down = DEFAULT_DOWN.map((t) => t * scale);

    const canShift = this.mode === 'Open' && this.connected && this.wakeLock;

    // Emergency drop to gear 0 at <= 0.5 km/h after brief dwell; takes
    // precedence over gradual downshifts only when currently above gear 0.
    if (speedKmh <= EMERGENCY_KMH) {
      if (this.gear !== 0) {
        if (this.emergencySince === null) this.emergencySince = now;
        if (canShift && now - this.emergencySince >= DWELL_MS) {
          this.gear = 0;
          this.lastShift = now;
          this.emergencySince = null;
          return { gear: this.gear, mode: this.mode };
        }
        return { gear: this.gear, mode: this.mode };
      }
      this.emergencySince = null;
    } else {
      this.emergencySince = null;
    }

    if (canShift && now - this.lastShift >= DWELL_MS) {
      if (this.gear < 3 && speedKmh >= up[this.gear]) {
        this.gear++;
        this.lastShift = now;
      } else if (this.gear > 0 && speedKmh <= down[this.gear - 1]) {
        this.gear--;
        this.lastShift = now;
      }
    }

    return { gear: this.gear, mode: this.mode };
  }
}
