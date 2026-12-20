// Ride recorder using the phone's sensors: GPS (distance, climb) and accelerometer (smoothness).
// RideStats is pure logic (tested in Node); RideRecorder attaches the browser sensors to it.
// Nothing leaves the device.

const R_EARTH = 6371000;
const MIN_STEP_M = 3;          // GPS jitter below this is not movement
const MAX_ACC_M = 30;          // ignore fixes less accurate than this
const CLIMB_HYST_M = 3;        // altitude must move this far before it counts as climb/descent
const LP_CUTOFF_HZ = 3;        // low-pass for the accelerometer: road vibration is above this
const KICK_JERK_FWD = 8;       // m/s^3, FORWARD jerk above this (and above 3x the steady baseline) counts as a kick
const SPEED_MIN_DT_MS = 300;   // scooter speed samples closer than this are skipped (frames can arrive in bursts)
const STEADY_ACC = 0.3;        // m/s^2: below this the ride is steady (baseline for the jerk)
const STEADY_MIN_KMH = 12;
const JERK_REF = 4;            // m/s^3 forward-jerk RMS that scores 37 (100/e); calibrate with real rides
const KICK_WINDOW_MS = 1500;   // look for the kick this long after a gear shift
const RAW_MAX = 200000;        // raw motion rows kept in memory (~55 min at 60 Hz)
const TRACK_STEP_M = 10;       // route points closer than this to the last kept point are skipped
const TRACK_MAX = 500;         // route points kept; when full, every other point is dropped (keeps the shape)
const TRACK_GAP_MS = 60000;    // no fix for this long (lost GPS): the next point starts a new segment, no line across

export function haversine(lat1, lon1, lat2, lon2) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}

export class RideStats {
  constructor() {
    this.raw = null;  // raw accelerometer rows while recording; not cleared by reset()
    this.gear = '';   // scooter gear, set by the dashboard, for the raw rows
    this.reset();
  }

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
    this.samples = [];     // 1 Hz rows for the CSV export (see addSample)
    this.track = [];       // route: { lat, lon, t, seg? } (seg = starts a new segment; no line is drawn to it)
    this._trackBreak = false;
    this._fwdAxis = null;  // { x, y, z } accumulated correlation of horizontal phone accel with scooter accel
    this._accScooter = 0;  // m/s^2, from scooter speed
    this._rms = { all: { f: 0, v: 0, n: 0 }, steady: { f: 0, v: 0, n: 0 }, win: { f: 0, v: 0, n: 0, af: 0, av: 0 } };
    this.shiftKicks = [];  // { t, from, to, drive, peak }
    this._fix = null;
    this._gps = null;    // { speed (km/h), heading } of the latest accepted fix, for the raw rows
    this.rot = null;     // latest gyroscope reading, for the raw rows
    this._altRef = null;
    this._spd = null;
    this._lp = null;       // low-passed forward / vertical acceleration
    this._lastAcc = undefined; this._lastAlt = undefined;
    this._pendingShift = null;
    this._lastKickT = -Infinity;
  }

  // GPS fix: { lat, lon, alt, accuracy, t (ms) }
  addFix({ lat, lon, alt, accuracy, speed, heading, t }) {
    if (accuracy !== undefined && accuracy > MAX_ACC_M) return;
    if (this.startedAt === null) this.startedAt = t;
    this._gps = { speed: typeof speed === 'number' ? Number((speed * 3.6).toFixed(1)) : '', heading: heading ?? '' };
    this._lastAcc = accuracy; this._lastAlt = typeof alt === 'number' ? alt : this._lastAlt;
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
    this._addTrack(lat, lon, t);
    if (typeof alt === 'number' && Number.isFinite(alt)) {
      if (this._altRef === null) this._altRef = alt;
      const diff = alt - this._altRef;
      if (diff >= CLIMB_HYST_M) { this.climbM += diff; this._altRef = alt; }
      else if (diff <= -CLIMB_HYST_M) { this.descentM += -diff; this._altRef = alt; }
    }
  }

  // Route points for the map and GPX. A point is kept when it is TRACK_STEP_M from the last kept point.
  // A point after a gap (no fix for TRACK_GAP_MS, or recording was switched off and on) starts a new segment.
  _addTrack(lat, lon, t) {
    const last = this.track[this.track.length - 1];
    const brk = this._trackBreak || (!!last && t - last.t > TRACK_GAP_MS);
    if (last && !brk && haversine(last.lat, last.lon, lat, lon) < TRACK_STEP_M) return;
    this._trackBreak = false;
    let owed = false;
    if (this.track.length >= TRACK_MAX) {
      // First pass keeps segment starts. Second pass (extreme case, many gaps) keeps every other point only.
      let thin = this._thinTrack((p, i) => i % 2 === 0 || p.seg);
      if (thin.out.length >= TRACK_MAX) thin = this._thinTrack((_, i) => i % 2 === 0);
      this.track = thin.out;
      owed = thin.pending;
    }
    const p = { lat, lon, t };
    if ((brk && last) || owed) p.seg = true;
    this.track.push(p);
  }

  // Keeps the points where keep() is true. A dropped segment start hands its flag to the next kept point,
  // so no line is drawn across the gap. pending = the flag is still owed to a point not yet recorded.
  _thinTrack(keep) {
    const out = [];
    let pending = false;
    this.track.forEach((p, i) => {
      if (keep(p, i)) {
        out.push(pending ? { ...p, seg: true } : p);
        pending = false;
      } else if (p.seg) {
        pending = true;
      }
    });
    return { out, pending };
  }

  // Next point starts a new segment (recording was switched on again).
  breakTrack() { this._trackBreak = true; }

  // A new ride (recording switched on after a saved ride): all figures start again. The CSV samples and the
  // raw motion rows already collected are kept until Reset.
  newRide() {
    const samples = this.samples;
    this.reset();
    this.samples = samples;
  }

  // Scooter speed sample (km/h) at time t (ms). Samples closer than 0.3 s are skipped: frames can arrive
  // in bursts, and a 0.1 km/h step over a few ms would look like a huge acceleration.
  addSpeed(kmh, t) {
    if (kmh > this.maxSpeedKmh) this.maxSpeedKmh = kmh;
    const p = this._spd;
    if (p && t - p.t < SPEED_MIN_DT_MS) return;
    if (p) {
      const dt = (t - p.t) / 1000;
      if (dt > 0 && dt <= 1.5) {
        if (kmh > 1 || p.v > 1) this.movingMs += dt * 1000;
        const a = (kmh - p.v) / 3.6 / dt;
        this._accScooter = a;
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

  // Accelerometer sample: linear acceleration (m/s^2, gravity removed) and gravity (m/s^2, device frame), t in ms.
  // The phone sits on the handlebar in an unknown orientation, so the axes are found from the data:
  //   vertical = along gravity (road bumps);
  //   forward  = the horizontal direction that moves with the scooter's own acceleration (smooth riding
  //              should keep it quiet; a shift kick shows up here).
  addMotion(ax, ay, az, t, gx = 0, gy = 0, gz = 9.81) {
    if (this.raw && this.raw.length < RAW_MAX) this.raw.push([t, ax, ay, az, gx, gy, gz, this._spd ? this._spd.v : '', this.gear,
      this.rot?.alpha ?? '', this.rot?.beta ?? '', this.rot?.gamma ?? '', this._gps?.speed ?? '', this._gps?.heading ?? '']);
    const gl = Math.hypot(gx, gy, gz) || 1;
    const ux = gx / gl; const uy = gy / gl; const uz = gz / gl;
    const vert = ax * ux + ay * uy + az * uz;
    const hx = ax - vert * ux; const hy = ay - vert * uy; const hz = az - vert * uz;
    if (Math.abs(this._accScooter) >= STEADY_ACC) {
      const s = this._fwdAxis || (this._fwdAxis = { x: 0, y: 0, z: 0 });
      s.x += hx * this._accScooter; s.y += hy * this._accScooter; s.z += hz * this._accScooter;
    }
    const fa = this._fwdAxis;
    const fl = fa ? Math.hypot(fa.x, fa.y, fa.z) : 0;
    const fwd = fl > 0 ? (hx * fa.x + hy * fa.y + hz * fa.z) / fl : Math.hypot(hx, hy, hz);

    const lp = this._lp;
    if (!lp) { this._lp = { f: fwd, v: vert, t }; return; }
    const dt = (t - lp.t) / 1000;
    if (dt <= 0 || dt > 0.5) { this._lp = { f: fwd, v: vert, t }; return; }
    const alpha = dt / (dt + 1 / (2 * Math.PI * LP_CUTOFF_HZ));
    const nf = lp.f + alpha * (fwd - lp.f);
    const nv = lp.v + alpha * (vert - lp.v);
    const jf = Math.abs(nf - lp.f) / dt;
    const jv = Math.abs(nv - lp.v) / dt;
    this._lp = { f: nf, v: nv, t };

    const moving = this._spd && this._spd.v > 3;
    const add = (o) => { o.f += jf * jf; o.v += jv * jv; o.n++; };
    if (moving) {
      add(this._rms.all);
      if (Math.abs(this._accScooter) < STEADY_ACC && this._spd.v >= STEADY_MIN_KMH) add(this._rms.steady);
    }
    const w = this._rms.win; w.f += jf * jf; w.v += jv * jv; w.n++; w.af += nf; w.av += nv;

    const ps = this._pendingShift;
    if (ps) {
      if (t - ps.t > KICK_WINDOW_MS) {
        this.shiftKicks.push(ps);
        this._pendingShift = null;
      } else if (jf > ps.peak) {
        ps.peak = jf;
      }
    }
    const base = this.steadyFwdRms;
    if (jf > KICK_JERK_FWD && (base === null || jf > 3 * base) && t - this._lastKickT > 800) {
      this._lastKickT = t;
      this.kicks.push({ t, jerk: Number(jf.toFixed(1)), shift: !!(ps && t - ps.t <= KICK_WINDOW_MS) });
    }
  }

  // RMS of forward / vertical jerk (m/s^3) while riding; steady = at constant speed >= 12 km/h (the baseline)
  get fwdRms() { return this._rms.all.n >= 20 ? Math.sqrt(this._rms.all.f / this._rms.all.n) : null; }
  get vertRms() { return this._rms.all.n >= 20 ? Math.sqrt(this._rms.all.v / this._rms.all.n) : null; }
  get steadyFwdRms() { return this._rms.steady.n >= 50 ? Math.sqrt(this._rms.steady.f / this._rms.steady.n) : null; }
  get steadyVertRms() { return this._rms.steady.n >= 50 ? Math.sqrt(this._rms.steady.v / this._rms.steady.n) : null; }

  // One CSV row per call (the dashboard calls it once a second): scooter data + latest GPS + motion window.
  addSample(row, t = Date.now()) {
    const w = this._rms.win;
    const m = w.n ? { jf: Math.sqrt(w.f / w.n), jv: Math.sqrt(w.v / w.n), af: w.af / w.n, av: w.av / w.n } : null;
    this._rms.win = { f: 0, v: 0, n: 0, af: 0, av: 0 };
    const fx = this._fix;
    this.samples.push({
      t: new Date(t).toISOString(), ...row,
      lat: fx ? fx.lat : '', lon: fx ? fx.lon : '', alt: this._lastAlt ?? '', gpsAcc: this._lastAcc ?? '',
      accFwd: m ? Number(m.af.toFixed(3)) : '', accVert: m ? Number(m.av.toFixed(3)) : '',
      jerkFwd: m ? Number(m.jf.toFixed(2)) : '', jerkVert: m ? Number(m.jv.toFixed(2)) : '',
    });
    if (this.samples.length > 20000) this.samples.splice(0, this.samples.length - 20000);
  }

  toCsv() {
    if (!this.samples.length) return '';
    const cols = Object.keys(this.samples[0]);
    return [cols.join(','), ...this.samples.map((s) => cols.map((c) => s[c]).join(','))].join('\n') + '\n';
  }

  rawCsv() {
    return ['t,ax,ay,az,gx,gy,gz,speed,gear,rotAlpha,rotBeta,rotGamma,gpsSpeed,gpsHeading', ...(this.raw || []).map((r) => r.join(','))].join('\n') + '\n';
  }

  // 0..100, higher = smoother: forward-jerk RMS while riding (JERK_REF m/s^3 scores 37)
  get smoothness() {
    const f = this.fwdRms;
    return f === null ? null : Math.max(0, Math.min(100, Math.round(100 * Math.exp(-f / JERK_REF))));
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
      fwdRms: this.fwdRms === null ? null : Number(this.fwdRms.toFixed(2)),
      vertRms: this.vertRms === null ? null : Number(this.vertRms.toFixed(2)),
      steadyFwdRms: this.steadyFwdRms === null ? null : Number(this.steadyFwdRms.toFixed(2)),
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
    this.lastFix = null; // latest GPS fix while recording: { lat, lon, accuracy, t }
    this._onMotion = (e) => {
      const a = e.acceleration; // gravity removed; null on some devices
      const ag = e.accelerationIncludingGravity;
      if (a && a.x !== null) {
        // gravity = with-gravity minus without (device frame)
        const gx = ag && ag.x !== null ? ag.x - a.x : 0; const gy = ag && ag.y !== null ? ag.y - a.y : 0; const gz = ag && ag.z !== null ? ag.z - a.z : 9.81;
        this.stats.rot = e.rotationRate;
        this.stats.addMotion(a.x, a.y, a.z, Date.now(), gx, gy, gz);
      }
      if (this.onUpdate) this.onUpdate();
    };
  }

  get supported() {
    return typeof navigator !== 'undefined' && !!navigator.geolocation;
  }

  start() {
    if (this.active) return true;
    this.active = true;
    this.stats.breakTrack();
    if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('devicemotion', this._onMotion);
    if (this.supported) {
      this._watch = navigator.geolocation.watchPosition(
        (p) => {
          // Kept even when the stats reject the fix (poor accuracy), so Find my scooter can judge it.
          this.lastFix = { lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, t: p.timestamp || Date.now() };
          this.stats.addFix({ lat: p.coords.latitude, lon: p.coords.longitude, alt: p.coords.altitude, accuracy: p.coords.accuracy, speed: p.coords.speed, heading: p.coords.heading, t: p.timestamp || Date.now() });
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
