// Ride recorder using the phone's sensors: GPS (distance, climb) and accelerometer (smoothness).
// RideStats is pure logic (tested in Node); RideRecorder attaches the browser sensors to it.
// Nothing leaves the device.

const R_EARTH = 6371000;
const MIN_STEP_M = 3;          // GPS jitter below this is not movement
const MAX_ACC_M = 30;          // ignore fixes less accurate than this
const CLIMB_HYST_M = 3;        // altitude must move this far before it counts as climb/descent
const LP_CUTOFF_HZ = 3;        // low-pass for the accelerometer: road vibration is above this
const KICK_JERK = 8;           // m/s^3, filtered jerk above this counts as a kick
const KICK_WINDOW_MS = 1500;   // look for the kick this long after a gear shift

export function haversine(lat1, lon1, lat2, lon2) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}

export class RideStats {
  constructor() { this.reset(); }

  reset() {
    this.distanceM = 0;
    this.climbM = 0;
    this.descentM = 0;
    this.maxSpeedKmh = 0;
    this.movingMs = 0;
    this.startedAt = null;
    this.maxAccel = 0;     // m/s^2, from scooter speed
    this.maxDecel = 0;
    this.kicks = [];       // { t, jerk, shift }
    this.shiftKicks = [];  // { t, from, to, drive, peak }
    this._fix = null;
    this._altRef = null;
    this._spd = null;
    this._lp = null;       // low-passed acceleration vector
    this._jerkSq = 0;
    this._jerkN = 0;
    this._pendingShift = null;
    this._lastKickT = -Infinity;
  }

  // GPS fix: { lat, lon, alt, accuracy, t (ms) }
  addFix({ lat, lon, alt, accuracy, t }) {
    if (accuracy !== undefined && accuracy > MAX_ACC_M) return;
    if (this.startedAt === null) this.startedAt = t;
    const prev = this._fix;
    if (prev) {
      const d = haversine(prev.lat, prev.lon, lat, lon);
      if (d >= MIN_STEP_M) {
        this.distanceM += d;
        this._fix = { lat, lon, t };
      }
    } else {
      this._fix = { lat, lon, t };
    }
    if (typeof alt === 'number' && Number.isFinite(alt)) {
      if (this._altRef === null) this._altRef = alt;
      const diff = alt - this._altRef;
      if (diff >= CLIMB_HYST_M) { this.climbM += diff; this._altRef = alt; }
      else if (diff <= -CLIMB_HYST_M) { this.descentM += -diff; this._altRef = alt; }
    }
  }

  // Scooter speed sample (km/h) at time t (ms)
  addSpeed(kmh, t) {
    if (kmh > this.maxSpeedKmh) this.maxSpeedKmh = kmh;
    const p = this._spd;
    if (p) {
      const dt = (t - p.t) / 1000;
      if (dt > 0 && dt <= 1.5) {
        if (kmh > 1 || p.v > 1) this.movingMs += dt * 1000;
        const a = (kmh - p.v) / 3.6 / dt;
        if (a > this.maxAccel) this.maxAccel = a;
        if (-a > this.maxDecel) this.maxDecel = -a;
      }
    }
    this._spd = { v: kmh, t };
  }

  // A gear shift was commanded at t: the kick (if any) shows up in the next KICK_WINDOW_MS.
  noteShift(t, from, to, drive) {
    this._pendingShift = { t, from, to, drive, peak: 0 };
  }

  // Accelerometer sample: linear acceleration (m/s^2, gravity removed), t in ms.
  // Orientation-free: only the change of the vector matters.
  addMotion(ax, ay, az, t) {
    const lp = this._lp;
    if (!lp) { this._lp = { x: ax, y: ay, z: az, t }; return; }
    const dt = (t - lp.t) / 1000;
    if (dt <= 0 || dt > 0.5) { this._lp = { x: ax, y: ay, z: az, t }; return; }
    const alpha = dt / (dt + 1 / (2 * Math.PI * LP_CUTOFF_HZ));
    const nx = lp.x + alpha * (ax - lp.x);
    const ny = lp.y + alpha * (ay - lp.y);
    const nz = lp.z + alpha * (az - lp.z);
    const jerk = Math.hypot(nx - lp.x, ny - lp.y, nz - lp.z) / dt;
    this._lp = { x: nx, y: ny, z: nz, t };
    this._jerkSq += jerk * jerk;
    this._jerkN++;

    const ps = this._pendingShift;
    if (ps) {
      if (t - ps.t > KICK_WINDOW_MS) {
        this.shiftKicks.push(ps);
        this._pendingShift = null;
      } else if (jerk > ps.peak) {
        ps.peak = jerk;
      }
    }
    if (jerk > KICK_JERK && t - this._lastKickT > 800) {
      this._lastKickT = t;
      this.kicks.push({ t, jerk: Number(jerk.toFixed(1)), shift: !!(ps && t - ps.t <= KICK_WINDOW_MS) });
    }
  }

  // 0..100, higher = smoother (RMS of filtered jerk; ~0 m/s^3 -> 100, >=10 -> 0)
  get smoothness() {
    if (this._jerkN < 20) return null;
    const rms = Math.sqrt(this._jerkSq / this._jerkN);
    return Math.max(0, Math.min(100, Math.round(100 - rms * 10)));
  }

  summary(now = Date.now()) {
    return {
      distanceKm: Number((this.distanceM / 1000).toFixed(2)),
      durationMs: this.startedAt === null ? 0 : now - this.startedAt,
      movingMs: Math.round(this.movingMs),
      maxSpeedKmh: Number(this.maxSpeedKmh.toFixed(1)),
      climbM: Math.round(this.climbM),
      descentM: Math.round(this.descentM),
      maxAccel: Number(this.maxAccel.toFixed(2)),
      maxDecel: Number(this.maxDecel.toFixed(2)),
      smoothness: this.smoothness,
      kicks: this.kicks.length,
      shiftKicks: this.shiftKicks.length,
    };
  }
}

// Browser side: attaches geolocation + devicemotion to a RideStats.
export class RideRecorder {
  constructor(stats = new RideStats(), { onUpdate } = {}) {
    this.stats = stats;
    this.onUpdate = onUpdate;
    this.active = false;
    this._watch = null;
    this._onMotion = (e) => {
      const a = e.acceleration; // gravity removed; null on some devices
      if (a && a.x !== null) this.stats.addMotion(a.x, a.y, a.z, Date.now());
      if (this.onUpdate) this.onUpdate();
    };
  }

  get supported() {
    return typeof navigator !== 'undefined' && !!navigator.geolocation;
  }

  start() {
    if (this.active) return true;
    this.active = true;
    if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('devicemotion', this._onMotion);
    if (this.supported) {
      this._watch = navigator.geolocation.watchPosition(
        (p) => {
          this.stats.addFix({ lat: p.coords.latitude, lon: p.coords.longitude, alt: p.coords.altitude, accuracy: p.coords.accuracy, t: p.timestamp || Date.now() });
          if (this.onUpdate) this.onUpdate();
        },
        () => { /* permission denied or no fix: motion stats still work */ },
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
      );
    }
    return true;
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('devicemotion', this._onMotion);
    if (this._watch !== null && navigator.geolocation) navigator.geolocation.clearWatch(this._watch);
    this._watch = null;
  }
}
