// Gearbox state machine per spec R13.
// Open mode: automatic upshift/downshift with hysteresis deadband, min dwell
// between shifts, emergency drop to gear 0 at standstill. Closed mode: rider
// selects the gear manually (override). Thresholds default [6,10,15,20] km/h
// for DE.1.00 and scale proportionally with any positive max speed.
// Upshifts use fixed speed points. Downshifts are quicker, so the gear has already
// dropped when the rider re-accelerates (a too-high gear kicks the scooter):
//  - while the rider is slowing down, drop a gear 1.0 km/h below the upshift point
//    (always-on points are 1.5 km/h below), not only at the old, lower point;
//  - look 0.4 s ahead on the measured deceleration;
//  - short 200 ms dwell, and several gears at once.
// At steady speed or while accelerating only the old, lower points apply. An upshift
// needs throttle (positive power/current; `throttle === false` blocks it) and never
// happens while slowing - otherwise the downshift points, which lie above the upshift
// points, would make the gearbox flap down/up/down while coasting or braking.
// Open shifting requires an active BLE connection + wake lock (set via
// setConnectionState / setWakeLock); otherwise gear 0 is held.

const DEFAULT_UP = [5.0, 9.0, 14.0];   // upshift from gear 0, 1, 2
const DEFAULT_DOWN = [3.5, 7.5, 12.5]; // always-on downshift points to gear 0, 1, 2 (indexed by from-1)
const SLOW_HYST = 1.0;                 // while slowing: downshift at upshift point - this (km/h).
                                       // Must stay > 0.5: with less, cruising at the upshift point
                                       // flaps down/up/down, and every upshift under load kicks.
const UP_AFTER_DOWN_MS = 1500;         // after a downshift, no upshift before this
const DECEL_MIN = 0.4;                 // km/h per s that counts as "slowing down" 
const DWELL_MS = 700;           // min time between shifts after an upshift / emergency drop
const DOWN_DWELL_MS = 200;      // min time before a downshift (700 ms right after an upshift)
const LOOKAHEAD_S = 0.4;        // predict speed this far ahead while decelerating
const MIN_DT_MS = 50;           // ignore decel estimates from samples closer than this
const MAX_DT_MS = 1000;         // ... or further apart than this
const EMERGENCY_KMH = 0.5;

export class Gearbox {
  constructor({ mode = 'Open', now = Date.now, maxSpeed = 20 } = {}) {
    this.mode = mode; // 'Open' | 'Closed'
    this.gear = 0;
    this.lastShift = -Infinity;
    this.emergencySince = null;
    this._prev = null; // { speed, t } of the previous sample, for the deceleration estimate
    this._decel = 0;   // smoothed deceleration, km/h per s (negative while accelerating)
    this.lastDir = 0;  // +1 last shift was up, -1 down
    this.connected = false;
    this.wakeLock = false;
    this.maxSpeed = maxSpeed;
    this.now = now;
  }

  setClosed() { this.mode = 'Closed'; }
  setOpen() { this.mode = 'Open'; }
  setConnectionState(connected) { this.connected = !!connected; }
  setWakeLock(on) { this.wakeLock = !!on; }
  // Take over the gear the scooter reports (used when it keeps disagreeing with the one we sent).
  adopt(gear, now = this._now()) {
    this.gear = Math.max(0, Math.min(3, Math.trunc(gear)));
    this.lastShift = now;
    this.lastDir = 0;
  }
  setGear(gear) {
    this.mode = 'Closed';
    this.gear = Math.max(0, Math.min(3, Math.trunc(gear)));
  }

  _now() { return typeof this.now === 'function' ? this.now() : this.now; }

  // throttle: true/false when the controller reports power/current, undefined if unknown
  update(speedKmh, maxSpeed, now, throttle) {
    if (now === undefined) now = this._now();
    if (typeof maxSpeed === 'number' && maxSpeed > 0) {
      this.maxSpeed = maxSpeed;
    }
    const effectiveMax = this.maxSpeed > 0 ? this.maxSpeed : 20;
    // The per-gear speed caps (6/10/15/20) do not grow with a higher speed limit (log 2026-12-19: limit 60,
    // upshift point 15 km/h, gear 0 held at its 6 km/h cap). They only shrink for limits below 20.
    const scale = Math.min(1, effectiveMax / 20);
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
          this.lastDir = 0; // standstill: a take-off may upshift after the normal dwell
          this.emergencySince = null;
          return { gear: this.gear, mode: this.mode };
        }
        return { gear: this.gear, mode: this.mode };
      }
      this.emergencySince = null;
    } else {
      this.emergencySince = null;
    }

    // Smoothed deceleration (EMA over ~0.3 s of samples; 0.1 km/h resolution is noisy).
    const prev = this._prev;
    if (prev && now - prev.t >= MIN_DT_MS) {
      if (now - prev.t <= MAX_DT_MS) {
        const inst = (prev.speed - speedKmh) / ((now - prev.t) / 1000);
        this._decel = 0.7 * this._decel + 0.3 * inst;
      } else {
        this._decel = 0;
      }
    }
    if (!prev || now - prev.t >= MIN_DT_MS) this._prev = { speed: speedKmh, t: now };
    const slowing = this._decel >= DECEL_MIN;
    const predicted = slowing ? speedKmh - this._decel * LOOKAHEAD_S : speedKmh;

    // Should the gear drop below `g` (g >= 1)?
    const dropBelow = (g) => predicted <= down[g - 1] ||
      (slowing && predicted <= up[g - 1] - SLOW_HYST * scale);

    if (canShift) {
      const sinceShift = now - this.lastShift;
      const downDwell = this.lastDir > 0 ? DWELL_MS : DOWN_DWELL_MS;
      const wantsUp = speedKmh >= up[this.gear] && !slowing && throttle !== false;
      const upDwell = this.lastDir < 0 ? UP_AFTER_DOWN_MS : DWELL_MS;
      if (this.gear < 3 && sinceShift >= upDwell && wantsUp) {
        this.gear++;
        this.lastShift = now;
        this.lastDir = 1;
      } else if (this.gear > 0 && sinceShift >= downDwell && dropBelow(this.gear)) {
        while (this.gear > 0 && dropBelow(this.gear)) this.gear--; // may skip gears
        this.lastShift = now;
        this.lastDir = -1;
      }
    }

    return { gear: this.gear, mode: this.mode };
  }
}
