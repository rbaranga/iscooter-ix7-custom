// Gearbox state machine per spec R13.
// Open mode: automatic upshift/downshift with hysteresis deadband, min dwell
// between shifts, emergency drop to gear 0 at standstill. Closed mode: rider
// selects the gear manually (override). Thresholds default [6,10,15,20] km/h
// for DE.1.00 (the controller caps the gears at these speeds whatever the speed limit says).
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

// Auto shift setups for experiments (Settings). Key = gears used, as the rider counts them.
export const SHIFT_SETUPS = { 1234: [0, 1, 2, 3], 124: [0, 1, 3], 134: [0, 2, 3], 14: [0, 3] };
export const DEFAULT_SETUP = { '1wd': '1234', '2wd': '124' };

export const DEFAULT_UP = [5.0, 9.0, 14.0]; // upshift from gear 0, 1, 2
const DEFAULT_DOWN = [3.5, 7.5, 10.5]; // always-on downshift points to gear 0, 1, 2 (indexed by from-1)
const SLOW_HYST = 1.0;                 // while slowing: downshift at upshift point - this (km/h).
                                       // Must stay > 0.5: with less, cruising at the upshift point
                                       // flaps down/up/down, and every upshift under load kicks.
const HYST_DECEL = 2.0;                // the early (hysteresis) downshift needs at least this deceleration, km/h per s.
                                       // Ride log 2026-12-19, 3->2 at 12-14 km/h: shifts at 1.4-1.7 km/h/s were mostly
                                       // reversed within 4 s (rider re-accelerated); at >= 2.5 the rider kept slowing.
const COAST_DECEL = 1.5;               // slowing more gently than this (km/h per s) counts as coasting ...
const COAST_BELOW = 1.0;               // ... and the always-on downshift waits until this far (km/h) below its point.
                                       // Replay of the 2026-12-19 ride: down points 3.5/7.5/10.5 + 1.5 s dwell + this
                                       // = 59 shifts (was 77), 2 reversed within 4 s (was 9).
const GEAR_CAP = [6, 10, 15, 20];      // the controller caps each gear at this speed
const REMATCH_OVER_KMH = 1.0;          // speed this far above the gear's cap: the gear is too low
const REMATCH_MS = 1000;               // ... for this long (and since the last shift): jump straight to the right gear
const UP_AFTER_DOWN_MS = 1500;         // after a downshift, no upshift before this
const DECEL_MIN = 0.4;                 // km/h per s that counts as "slowing down" 
const DWELL_MS = 700;           // min time between shifts after an upshift / emergency drop
const DOWN_DWELL_MS = 1500;     // min time before a downshift (700 ms right after an upshift)
const DECEL_TAU_MS = 300;       // time constant of the deceleration smoothing
const LOOKAHEAD_S = 0.4;        // predict speed this far ahead while decelerating
const MIN_DT_MS = 50;           // ignore decel estimates from samples closer than this
const MAX_DT_MS = 1000;         // ... or further apart than this
const EMERGENCY_KMH = 0.5;

// Speed for the display and the shift logic. The scooter never reports more than the limit of its gear (6 km/h in gear 0, even
// at 20 km/h), so a value at the limit is not valid: use the higher of scooter and GPS speed then.
export function actualSpeed(scooterKmh, scooterGear, gpsKmh) {
  const atLimit = scooterKmh >= GEAR_CAP[scooterGear];
  return atLimit && gpsKmh != null ? Math.max(scooterKmh, gpsKmh) : scooterKmh;
}

export class Gearbox {
  constructor({ mode = 'Open', now = Date.now } = {}) {
    this.mode = mode; // 'Open' | 'Closed'
    this.gear = 0;
    this.lastShift = -Infinity;
    this.emergencySince = null;
    this._prev = null; // { speed, t } of the previous sample, for the deceleration estimate
    this._decel = 0;   // smoothed deceleration, km/h per s (negative while accelerating)
    this.lastDir = 0;  // +1 last shift was up, -1 down
    this._overSince = null; // since when the speed is above the gear's cap (gear too low)
    this.connected = false;
    this.wakeLock = false;
    this.seq = SHIFT_SETUPS[1234]; // gears auto mode uses; fewer gears = fewer upshift dips
    this.now = now;
  }

  setClosed() { this.mode = 'Closed'; }
  setOpen() { this.mode = 'Open'; }
  setConnectionState(connected) { this.connected = !!connected; }
  setWakeLock(on) { this.wakeLock = !!on; }
  // Take over the gear the scooter reports (used when it keeps disagreeing with the one we sent).
  _next(g) { return this.seq.find((x) => x > g) ?? g; }
  _lower(g) { return this.seq.findLast((x) => x < g) ?? 0; }
  adopt(gear, now = this._now()) {
    this.gear = Math.max(0, Math.min(3, Math.trunc(gear)));
    this.lastShift = now;
    this.lastDir = 0;
    this._prev = null; // the speed trend before is not the rider's: the gear forced it, or GPS replaced the scooter speed
    this._decel = 0;
    this._overSince = null;
  }
  setGear(gear) {
    this.mode = 'Closed';
    this.gear = Math.max(0, Math.min(3, Math.trunc(gear)));
  }

  _now() { return typeof this.now === 'function' ? this.now() : this.now; }

  // throttle: true/false when the controller reports power/current, undefined if unknown
  update(speedKmh, now, throttle) {
    if (now === undefined) now = this._now();
    const up = DEFAULT_UP;
    const down = DEFAULT_DOWN;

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
        const alpha = 1 - Math.exp(-(now - prev.t) / DECEL_TAU_MS); // same smoothing at 10 Hz and at the real ~1-2 Hz
        this._decel += alpha * (inst - this._decel);
      } else {
        this._decel = 0;
      }
    }
    if (!prev || now - prev.t >= MIN_DT_MS) this._prev = { speed: speedKmh, t: now };
    const slowing = this._decel >= DECEL_MIN;
    const predicted = slowing ? speedKmh - this._decel * LOOKAHEAD_S : speedKmh;

    // Should the gear drop below `g` (g >= 1)?
    const coast = this._decel < COAST_DECEL ? COAST_BELOW : 0;
    const dropBelow = (g) => predicted <= down[this._lower(g)] - coast ||
      (slowing && this._decel >= HYST_DECEL && predicted <= up[this._lower(g)] - SLOW_HYST);

    if (canShift) {
      const sinceShift = now - this.lastShift;
      const downDwell = this.lastDir > 0 ? DWELL_MS : DOWN_DWELL_MS;
      // Gear too low for the speed (for example the rider selected gear 1 to end cruise control at 20 km/h):
      // the controller would pull the speed down to the cap, so go straight to the right gear after 1 s.
      const over = this.gear < 3 && speedKmh >= GEAR_CAP[this.gear] + REMATCH_OVER_KMH;
      if (!over) this._overSince = null;
      else if (this._overSince == null) this._overSince = now;
      if (over && now - this._overSince >= REMATCH_MS && sinceShift >= REMATCH_MS) {
        this._overSince = null;
        let target = this.gear;
        while (target < 3 && speedKmh >= up[target]) target = this._next(target);
        if (target > this.gear) {
          this.gear = target;
          this.lastShift = now;
          this.lastDir = 1;
          return { gear: this.gear, mode: this.mode };
        }
      }
      const wantsUp = speedKmh >= up[this.gear] && !slowing && throttle !== false;
      const upDwell = this.lastDir < 0 ? UP_AFTER_DOWN_MS : DWELL_MS;
      if (this.gear < 3 && sinceShift >= upDwell && wantsUp) {
        this.gear = this._next(this.gear);
        this.lastShift = now;
        this.lastDir = 1;
      } else if (this.gear > 0 && sinceShift >= downDwell && dropBelow(this.gear)) {
        while (this.gear > 0 && dropBelow(this.gear)) this.gear = this._lower(this.gear); // may skip gears
        this.lastShift = now;
        this.lastDir = -1;
      }
    }

    return { gear: this.gear, mode: this.mode };
  }
}
