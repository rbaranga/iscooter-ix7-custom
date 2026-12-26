// DOM dashboard & controls wiring (R11, R12, R13).
// Renders parsed telemetry to the DOM and wires UI controls to BLE (connected
// mode) or Simulator (demo mode). All BLE opcodes per controls.js / spec R6/R12.

import { APP_VERSION } from './version.js';
import { RideStats, RideRecorder } from './ride.js';
import { loadRides, saveRides, addRide, deleteRide, makeEntry, saveCurrent, clearCurrent, promoteSnapshot, saveTrack, loadTrack, forgetTracks, trackToSvgPath, toGpx } from './rides.js';
import { estimateRange, makeConsumption, plausibleAmbient } from './range.js';
import { alertUser, stopAlert, onAlertChange, requestNotificationPermission, AlarmDetector } from './alerts.js';
import { loadPrefs, savePrefs, restoreEnabled, setRestoreEnabled, restoreCommands } from './prefs.js';
import { saveLastSeen, loadLastSeen, lastSeenFromFix, mapLink, LAST_SEEN_MAX_AGE_MS, LAST_SEEN_POOR_ACC_M } from './prefs.js';
import { rideHistoryEnabled, setRideHistoryEnabled, autoLightEnabled, setAutoLightEnabled, loadAutoLightDay, saveAutoLightDay } from './prefs.js';
import { isDark, darkPeriodKey, localDateKey } from './sun.js';
import { Telemetry, faultText } from './telemetry.js';
import { loadPlan, storePlan, saveDone } from './testplan.js';
import { Gearbox, DEFAULT_UP, actualSpeed } from './gearbox.js';
import * as controls from './controls.js';
import { wakeLock } from './wake-lock.js';
import { debugLog } from './debuglog.js';
import { t as tr, tEn, getLocale } from './i18n.js';

const GEAR_KMH = [6, 10, 15, 20];
const EBRAKE_KEYS = ['ebrake.adaptive', 'ebrake.weak', 'ebrake.medium', 'ebrake.strong'];
const COUNTRY_LABELS = { 1: 'US', 2: 'EU', 3: 'DE', 4: 'ES', 5: 'BR', 6: 'RU' };
const SUPPLIER_LABELS = { 3: 'BSW' };
// Electron speed, 1 = the CSS duration. Consume: by power, 0.5x at 0 W to 2.5x at 1800 W.
// Regen: by deceleration, 0.5x to 2.5x from 5 km/h per s; 1x when there is no deceleration value.
export function flowRate(flow, powerW, decelKmhS) {
  let x;
  if (flow === 'consume' && powerW > 0) x = powerW / 1800;
  else if (flow === 'regen' && decelKmhS > 0) x = decelKmhS / 5;
  else return 1;
  return Math.round((0.5 + 2 * Math.min(1, x)) * 10) / 10;
}

// Knob rest points, relative to the gate centre. Legs at x = +-48, crossbar at y = 0, gears at y = +-48.
const H_GATE_COORDS = [
  { x: -48, y: -48 }, // 0: Gear 1 (top-left)
  { x: -48, y: 48 },  // 1: Gear 2 (bottom-left)
  { x: 48, y: -48 },  // 2: Gear 3 (top-right)
  { x: 48, y: 48 },   // 3: Gear 4 (bottom-right)
];
const GATE_CX = 112;          // gate centre in px (224 x 152)
const GATE_CY = 76;
const SHIFT_TRAVEL_MS = 300;  // knob moves through the slots
const SHIFT_BOUNCE_MS = 420;  // knob bounces in the gear, flash and ring
const SHIFT_TOTAL_MS = SHIFT_TRAVEL_MS + SHIFT_BOUNCE_MS;
const SHIFT_LIGHTS = 7;

// Knob route through the H-gate: same slot = direct; otherwise up/down to the crossbar, across, into the gear.
// Every segment is vertical or horizontal (no diagonal).
export function shifterRoute(from, to) {
  if (Math.abs(from.x - to.x) < 0.5) return [from, to];
  return [from, { x: from.x, y: 0 }, { x: to.x, y: 0 }, to];
}

// Point after `dist` px along the route (clamped to its end).
export function shifterPointAt(route, dist) {
  let rem = dist;
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1];
    const b = route[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > 0 && rem <= len) {
      const k = rem / len;
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    }
    rem -= len;
  }
  return { ...route[route.length - 1] };
}

export function shifterLength(route) {
  let total = 0;
  for (let i = 1; i < route.length; i++) total += Math.hypot(route[i].x - route[i - 1].x, route[i].y - route[i - 1].y);
  return total;
}

// Points of the route travelled so far (trail), ending at the knob.
export function shifterTrail(route, dist) {
  const pts = [route[0]];
  let rem = dist;
  for (let i = 1; i < route.length; i++) {
    const len = Math.hypot(route[i].x - route[i - 1].x, route[i].y - route[i - 1].y);
    if (rem < len) break;
    pts.push(route[i]);
    rem -= len;
  }
  pts.push(shifterPointAt(route, dist));
  return pts;
}

const TOP_KMH = 20;            // gear 3 cap; the controller never goes faster (tested with a limit of 60)

// Lit shift lights for a speed inside the gear's auto-shift range: gear 1 0-5, gear 2 5-9, gear 3 9-14, gear 4 14-20 km/h.
export function speedLights(gear, speedKmh) {
  const g = Math.max(0, Math.min(3, gear));
  const lo = g === 0 ? 0 : DEFAULT_UP[g - 1];
  const hi = g < 3 ? DEFAULT_UP[g] : TOP_KMH;
  const f = Math.max(0, Math.min(1, (speedKmh - lo) / (hi - lo)));
  return Math.round(f * SHIFT_LIGHTS);
}

const reduceMotion = () => typeof matchMedia === 'function' && !!matchMedia('(prefers-reduced-motion: reduce)')?.matches;
// Idle readings from the real scooter are about 0.1 A / 5 W, so "throttle" needs clearly more.
const THROTTLE_W = 20;
const THROTTLE_A = 0.5;
const CRUISE_REPEAT_MS = 3000; // the scooter can take 2.4 s to show "cruise off" (ride 2026-12-23); an earlier repeat gets no reply
const MARK_TEXT_MS = 3000;    // the marker text field closes after this time without focus
const GPS_MAX_ACC_M = 30;     // ignore GPS speed from less accurate fixes
const GPS_MAX_AGE_MS = 2000;  // ... and older ones (median age on the 2026-12-21 ride: 0.5 s)

// Temperature gauge gradient stops (must match .subSpeedFill in styles.css): [% of 0-80 °C, r, g, b]
const TEMP_STOPS = [[0, 0, 212, 255], [35, 0, 245, 160], [70, 255, 210, 31], [100, 255, 68, 68]];

// Battery bar segment colours (3 segments per band, 4 in the last), lowest first
const BATTERY_BANDS = ['#ff3b30', '#ff6224', '#ff8f1f', '#f2c01d', '#9de036', '#3ce068', '#00f59b'];

function batteryColor(pct) {
  const active = Math.round((Math.max(0, Math.min(100, pct || 0)) / 100) * 22); // lit segments of 22
  return BATTERY_BANDS[Math.min(BATTERY_BANDS.length - 1, Math.floor((Math.max(active, 1) - 1) / 3))];
}

function tempColor(pct) {
  let k = 1;
  while (k < TEMP_STOPS.length - 1 && pct > TEMP_STOPS[k][0]) k++;
  const [p0, ...a] = TEMP_STOPS[k - 1];
  const [p1, ...b] = TEMP_STOPS[k];
  const t = Math.max(0, Math.min(1, (pct - p0) / (p1 - p0)));
  return `rgb(${a.map((v, n) => Math.round(v + (b[n] - v) * t)).join(',')})`;
}

// localStorage can be missing or throw (sandboxed frames); the ride history treats null as "cannot save".
function storeOrNull() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}
const GATE_H = 152;           // natural height of the H-gate in px (see .hGate)
const ACC_FULL_KMH_S = 5;      // acceleration indicator: full scale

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
    this.braking = false;
    this.driveMode = 0;

    this.gearbox = new Gearbox({ mode: 'Open' });

    this._unsubBle = null;
    this._unsubConn = null;
    this._lastTelemetry = null;
    this._lastExtended = null;
    this._lastGaugeKey = null;
    this._shifterPos = null;
    this._shifterTargetGear = null;
    this._shifterRaf = null;
    this._shifterAnim = null; // running gear-change animation: { route, total, start, gear, manual }
    this._shiftSpeed = 0;     // last speed (km/h) for the speed-position shift lights
    this._promptFn = promptFn || (typeof globalThis.prompt === 'function' ? globalThis.prompt.bind(globalThis) : null);

    // Bound handlers
    this._onTelemetry = this._onTelemetry.bind(this);
    this._faultShown = 0;
    this._onAccel = this._onAccel.bind(this);
    this._onBrake = this._onBrake.bind(this);
    this._onFrame = this._onFrame.bind(this);

    this._refs = {};
  }

  // ------------------------------------------------------------------ init

  init() {
    this._cacheRefs();
    if (this._refs.settingsView) this._refs.settingsView.hidden = true;
    if (this._refs.mainView) this._refs.mainView.hidden = true;
    if (this._refs.connectView) this._refs.connectView.hidden = false;
    if (this._refs.tempColdIcon) this._refs.tempColdIcon.hidden = true;
    if (this._refs.tempWarnIcon) this._refs.tempWarnIcon.hidden = true;
    this._wireControls();
    this._wireDebug();
    if (this._refs.appVersion) this._refs.appVersion.textContent = APP_VERSION;
    this._wireRide();
    this._wireAlerts();
    this._wireFit();
    this._wireViewport();
    this._wireHistory();
    this._setHGateGear(this.gearbox.gear);
    this._updateDrivePills();
    this._updateTopButtons();
    if (this.ble && typeof this.ble.onConnectionChange === 'function') {
      this._unsubConn = this.ble.onConnectionChange((isConn, reason) => {
        this._lastSeenGen = (this._lastSeenGen || 0) + 1; // any change cancels a pending "last seen" position
        this.connected = isConn;
        if (!isConn && reason === 'link lost' && !this.demoMode && !this.ble.intentionalDisconnect) this._captureLastSeen();
        this.gearbox.setConnectionState(isConn);
        this.gearbox.setWakeLock(wakeLock.active);
        debugLog.log('ui', `connection change connected=${isConn} reason=${reason}`);
        if (!isConn) this._showFault(0); // no telemetry without a link: do not keep a stale fault
        if (isConn && !this.demoMode) {
          this._startBleTelemetry();
        } else if (!isConn && !this.demoMode) {
          this._stopBleTelemetry();
          this._stopGps();
          this._setStatus(reason === 'link lost' ? 'status.linkLost' : 'status.offline', reason === 'link lost' ? 'warn' : '');
        }
        this._updateModeUI();
      });
    }
    this._renderLastSeen();
    this._switchMode(this.demoMode);
    return this;
  }

  // Find my scooter: remember where the link was lost. Called only for an unintended loss outside demo mode.
  // The position must be taken shortly before or after the loss (see lastSeenFromFix). A result that arrives
  // after a reconnect or a newer connection change is dropped, so no later place is stored.
  _captureLastSeen() {
    const lossAt = Date.now();
    const gen = this._lastSeenGen;
    const done = (fix) => {
      if (gen !== this._lastSeenGen || this.connected) return;
      const pos = lastSeenFromFix(fix, lossAt);
      if (pos && saveLastSeen(pos)) {
        this._lastSeenNote = '';
        debugLog.log('lastSeen', 'saved', { accuracy: pos.accuracy });
      } else {
        this._lastSeenNote = tr('lastSeen.noLoss');
        debugLog.log('lastSeen', 'no position at link loss');
      }
      this._renderLastSeen();
    };
    const rideFix = this.ride && this.ride.lastFix;
    if (rideFix && lossAt - rideFix.t <= LAST_SEEN_MAX_AGE_MS) { done(rideFix); return; }
    if (typeof navigator === 'undefined' || !navigator.geolocation) { done(null); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => done({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, t: p.timestamp || Date.now() }),
      () => done(null),
      { enableHighAccuracy: false, maximumAge: LAST_SEEN_MAX_AGE_MS, timeout: 5000 },
    );
  }

  // Shows the saved position (connect screen and Settings). Opening the map is a tap; nothing is requested on render.
  _renderLastSeen() {
    const pos = loadLastSeen();
    let text = tr('lastSeen.none');
    if (pos) {
      const acc = pos.accuracy == null ? tr('lastSeen.accUnknown') : tr('lastSeen.acc', { m: Math.round(pos.accuracy) }) + (pos.accuracy > LAST_SEEN_POOR_ACC_M ? tr('lastSeen.poor') : '');
      text = tr('lastSeen.at', { when: new Date(pos.t).toLocaleString(getLocale()), acc });
    }
    if (this._lastSeenNote) text += ` · ${this._lastSeenNote}`;
    const href = pos ? mapLink(pos.lat, pos.lon) : '';
    for (const [key, linkKey] of [['lastSeen', 'lastSeenLink'], ['lastSeenSettings', 'lastSeenSettingsLink']]) {
      const r = this._refs;
      if (r[key]) { r[key].textContent = text; r[key].hidden = false; }
      if (r[linkKey]) { r[linkKey].href = href; r[linkKey].hidden = !pos; }
    }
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
      this._stopGps();
      this._startSim();
    } else if (this.ble && this.ble.connected) {
      this._startBleTelemetry();
    } else {
      this.braking = false;
      if (this._refs.tempColdIcon) this._refs.tempColdIcon.hidden = true;
      if (this._refs.tempWarnIcon) this._refs.tempWarnIcon.hidden = true;
      this._setStatus('status.offline', '');
    }

    this._updateModeUI();
  }

  _startSim() {
    if (!this.simulator) return;
    this.simulator.setGearboxConnection(true, true);
    this.simulator.setGearboxMode(this.gearbox.mode);
    this.simulator.onTelemetry = this._onTelemetry;
    this.simulator.start();
    this._setStatus('status.demoNoBle', 'demo');
  }

  _stopSim() {
    if (this.simulator) {
      this.simulator.stop();
      this.simulator.onTelemetry = null;
    }
  }

  // After the user changes a setting, telemetry keeps reporting the old value until the scooter has
  // applied it (about a second) - the switch would jump back and forth. Hold the user's value until
  // the scooter agrees, or 3 s pass.
  _hold(key, value) { (this._holdMap ||= {})[key] = { value, until: Date.now() + 3000 }; }

  _holds(key, reported) {
    const h = this._holdMap && this._holdMap[key];
    if (!h) return false;
    if (h.value === reported || Date.now() > h.until) { delete this._holdMap[key]; return false; }
    return true;
  }

  // Remember the user's choices (real scooter only; demo mode must not change them).
  _savePref(patch) {
    if (this.demoMode) return;
    savePrefs(patch);
  }

  // After connecting: bring the scooter to the saved state. Chrome's link is flaky for the first ~2 s
  // (log 2026-12-19: 4 of 5 restore writes sent at once after connect got no confirmation), so wait,
  // send only what differs, and repeat (max 4 rounds, 2 s apart) until the telemetry matches.
  _restoreState(telemetry) {
    if (!restoreEnabled()) { this._restorePending = false; return; }
    const now = Date.now();
    const prefs = loadPrefs();
    if (this._restoreSince == null) {
      this._restoreSince = now;
      this._restoreTries = 0;
      this._restoreNext = 0;
      if (prefs.auto === false) { this.gearbox.setClosed(); this._updateModeBadge(); }
      else if (prefs.auto === true) { this.gearbox.setOpen(); this._updateModeBadge(); }
      if (prefs.auto === false && [0, 1, 2, 3].includes(prefs.gear)) this.gearbox.setGear(prefs.gear);
    }
    const delay = this._restoreDelayMs ?? 1500;
    if (now - this._restoreSince < delay || now < this._restoreNext) return;
    const cmds = restoreCommands(prefs, telemetry);
    if (!cmds.length || this._restoreTries >= 4) {
      debugLog.log('ui', cmds.length ? 'restore state gave up' : 'restore state done', { rounds: this._restoreTries });
      this._restorePending = false;
      return;
    }
    this._restoreTries++;
    this._restoreNext = now + 2000;
    debugLog.log('ui', 'restore state', { round: this._restoreTries, prefs, commands: cmds.length });
    for (const c of cmds) this._sendControl(c);
  }

  // Auto headlight after sunset (F10, opt-in). Once per dark period (see darkPeriodKey): if the light is off, send
  // "on" (never "off"). The period is marked decided only when the command was sent, or when the light was already on.
  // Not while restoring the saved state, and not in demo mode (no GPS needed there: the check returns early).
  _autoLightCheck(telemetry) {
    if (!autoLightEnabled() || this.demoMode || !this.connected || this._restorePending || this._autoLightBusy) return;
    const now = Date.now();
    if (now < (this._autoLightRetryAt || 0)) return;
    const pos = this._autoLightPosition(now);
    if (!pos || !isDark(now, pos.lat, pos.lon)) return;
    const key = darkPeriodKey(now, pos.lat, pos.lon);
    if (loadAutoLightDay() === key) return;
    if (telemetry.lights & 0x18) { saveAutoLightDay(key); return; } // already on: nothing to send, and no later override
    this._autoLightBusy = true;
    this._hold('light', true);
    this.headlightOn = true;
    this._updateTopButtons();
    this._sendControl(controls.light(true)).then((ok) => {
      this._autoLightBusy = false;
      if (ok) {
        saveAutoLightDay(key);
        debugLog.log('autoLight', 'light on sent at sunset', { key });
      } else {
        this._autoLightRetryAt = Date.now() + 30000; // do not resend every frame on a failing link
        debugLog.log('autoLight', 'light on not sent; retry in 30 s', { key });
      }
    });
  }

  // Position for the sun times: the ride's latest fix if recent, else one phone position per local day.
  // Kept in memory only. Returns null while a position is pending.
  _autoLightPosition(now) {
    const day = localDateKey(now);
    if (this._autoPos && this._autoPos.day === day) return this._autoPos;
    const fix = this.ride && this.ride.lastFix;
    if (fix && now - fix.t <= 3600000) { this._autoPos = { lat: fix.lat, lon: fix.lon, day }; return this._autoPos; }
    if (this._autoPosAsked === day || typeof navigator === 'undefined' || !navigator.geolocation) return null;
    this._autoPosAsked = day;
    navigator.geolocation.getCurrentPosition(
      (p) => {
        this._autoPos = { lat: p.coords.latitude, lon: p.coords.longitude, day: localDateKey(Date.now()) };
        debugLog.log('autoLight', 'position for sun times saved in memory');
      },
      () => debugLog.log('autoLight', 'no position: auto light skipped for this day'),
      { enableHighAccuracy: false, maximumAge: 3600000, timeout: 10000 },
    );
    return null;
  }

  // A manual light press decides the current dark period (or the coming one), so automation does not override it.
  _markManualLight() {
    const now = Date.now();
    const pos = this._autoPos;
    saveAutoLightDay(pos ? darkPeriodKey(now, pos.lat, pos.lon) : localDateKey(now));
  }

  // Debug aid for finding the scooter's alarm flag: log every change of the bytes of the 0x20 frame that
  // are not speed/battery/limit (those change all the time). Park the scooter, trigger the alarm, read the log.
  _watchFrameBytes() {
    const hex = this._rawHex20;
    if (!hex || !debugLog.enabled) return;
    const bytes = hex.match(/../g).map((x) => parseInt(x, 16));
    const prev = this._prevFrameBytes;
    this._prevFrameBytes = bytes;
    if (!prev || prev.length !== bytes.length) return;
    const skip = new Set([8, 9, 10, 11, 12, 13]); // battery, speed, avg speed, remaining charge, limit, high bits
    for (let i = 5; i < bytes.length - 2; i++) {
      if (skip.has(i) || bytes[i] === prev[i]) continue;
      debugLog.log('tel', `frame byte ${i} changed`, `0x${prev[i].toString(16).padStart(2, '0')} -> 0x${bytes[i].toString(16).padStart(2, '0')} (speed ${this._lastTelemetry ? this._lastTelemetry.speed : '?'})`);
    }
  }

  _startBleTelemetry() {
    if (!this.ble || !this.ble.connected) return;
    this._stopBleTelemetry();
    this._unsubBle = this.ble.onFrame(this._onFrame);
    this.connected = true;
    this.gearbox.setConnectionState(true);
    this.gearbox.setWakeLock(wakeLock.active);
    this._restorePending = true;
    this._restoreSince = null;
    this._litPrev = undefined; // no light switch or old cruise choice across a reconnect
    this._lightToggleAt = null;
    this._unitRetry = false;
    this._cruiseWanted = undefined;
    this._ambientC = undefined; // re-read the motor temperature on each connect
    this._setStatus('status.connected', 'connected');
    this._startGps();
  }

  // GPS speed for the display and the gearbox (see actualSpeed). The browser asks for the permission on the first connect.
  // Without GPS the app still works, but with the scooter speed only.
  _startGps() {
    if (this._gpsWatch != null) return;
    if (typeof navigator === 'undefined' || !navigator.geolocation?.watchPosition) return;
    this._gpsWatch = navigator.geolocation.watchPosition(
      (p) => {
        const { speed, accuracy } = p.coords;
        if (Number.isFinite(speed) && accuracy <= GPS_MAX_ACC_M) this._gpsSpeed = { kmh: speed * 3.6, t: Date.now() };
        if (this._gpsWarned && this.connected) this._setStatus('status.connected', 'connected');
        this._gpsWarned = false;
      },
      (err) => {
        debugLog.log('gps', 'error', { code: err.code, message: err.message });
        if (err.code !== 1) return; // no fix yet: the watch continues
        this._stopGps();
        this._gpsWarned = true;
        this._setStatus('status.noGps', 'warn');
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 },
    );
  }

  _stopGps() {
    if (this._gpsWatch != null) navigator.geolocation.clearWatch(this._gpsWatch);
    this._gpsWatch = null;
    this._gpsSpeed = null;
  }

  _speedKmh(t) { return actualSpeed(t.speed, t.speedMode, this._gpsKmh()); }

  // Latest GPS speed in km/h, or null when it is too old.
  _gpsKmh() {
    const g = this._gpsSpeed;
    return g && Date.now() - g.t <= GPS_MAX_AGE_MS ? Number(g.kmh.toFixed(1)) : null;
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
      this._rawHex20 = Array.from(raw, (x) => x.toString(16).padStart(2, '0')).join('');
      this._onTelemetry({ frame: raw, telemetry: t, extended: this._lastExtended });
    } else if (frame.cmd === 0x21) {
      const ext = Telemetry.parseExtended(raw);
      if (!ext) return;
      this._lastExtended = ext;
      this._rawHex21 = Array.from(raw, (x) => x.toString(16).padStart(2, '0')).join('');
      if (this._lastTelemetry) {
        this._onTelemetry({ telemetry: this._lastTelemetry, extended: ext });
      }
    } else if (frame.type === 0x89) {
      this._setStatus('status.wrongPin', 'error');
    }
  }

  // Fault banner: shows the scooter's fault byte; logs only when it changes. Separate from alertBanner.
  _showFault(code) {
    const c = code || 0;
    if (c === this._faultShown) return;
    this._faultShown = c;
    const r = this._refs;
    const text = faultText(c);
    if (r.faultBanner) {
      r.faultBanner.textContent = text || '';
      r.faultBanner.hidden = !text;
    }
    debugLog.log('fault', text ? `${tEn('fault.code', { code: c })} shown` : 'fault cleared', { code: c });
  }

  _onTelemetry({ telemetry, extended }) {
    if (!telemetry) return;
    this._lastTelemetry = telemetry;
    if (extended) this._lastExtended = extended;
    this._showFault(telemetry.fault);
    if (this._restorePending && !this.demoMode) this._restoreState(telemetry);

    // Smoothed deceleration of the real speed (km/h per s), used to infer regen: the scooter
    // reports 0 A / 0 W while coasting, never negative values.
    const tNow = Date.now();
    const speed = this._speedKmh(telemetry);
    // samples closer than 300 ms are skipped (frames arrive in bursts); smoothed over a few samples
    if (this._spdPrev && tNow - this._spdPrev.t >= 300 && tNow - this._spdPrev.t <= 1500) {
      const inst = (this._spdPrev.v - speed) / ((tNow - this._spdPrev.t) / 1000);
      this._decelKmhS = 0.5 * (this._decelKmhS || 0) + 0.5 * inst;
    } else if (!this._spdPrev || tNow - this._spdPrev.t > 1500) {
      this._decelKmhS = 0;
    }
    if (!this._spdPrev || tNow - this._spdPrev.t >= 300) this._spdPrev = { v: speed, t: tNow };

    if (this.ride && this.ride.active && !this.demoMode) {
      this.ride.stats.gear = telemetry.speedMode;
      this.ride.stats.addSpeed(telemetry.speed, Date.now());
    }
    if (!this.demoMode) this._checkAlarm(telemetry, extended);
    this._watchFrameBytes();
    this.locked = telemetry.locked;
    if (!this._holds('ebrake', telemetry.ebrake)) this.ebrakeLevel = telemetry.ebrake;
    this.braking = !!telemetry.brake;
    if (this._holds('drive', (telemetry.twoWheelDrive ? 1 : 0))) { /* keep the value the user just chose */ } else this.driveMode = telemetry.twoWheelDrive ? 1 : 0;
    if (!this.demoMode) this._watchLightToggle((telemetry.lights & 0x18) !== 0);
    if (!this._holds('light', (telemetry.lights & 0x18) !== 0)) this.headlightOn = (telemetry.lights & 0x18) !== 0;
    if (!this.demoMode) this._autoLightCheck(telemetry);

    // Open-mode Gearbox in active BLE connection (requires BLE + Wake Lock)
    if (!this.demoMode && this.ble && this.ble.connected) {
      this.gearbox.setConnectionState(true);
      this.gearbox.setWakeLock(wakeLock.active);
      this._syncMode(telemetry);
      if (this.gearbox.mode === 'Open') {
        // The scooter is back in our gear after a resync (gear button ended cruise control): forget the speed trend,
        // else the change from GPS to scooter speed looks like hard braking and the app shifts down (ride 2026-12-22).
        if (this._resyncCount && telemetry.speedMode === this.gearbox.gear) {
          this.gearbox.adopt(telemetry.speedMode);
          this._resyncCount = 0;
        }
        const prevGear = this.gearbox.gear;
        const ext = extended || this._lastExtended;
        const throttle = ext ? (ext.power > THROTTLE_W || ext.current > THROTTLE_A) : undefined;
        const gb = this.gearbox.update(speed, undefined, throttle);
        if (gb.gear !== prevGear && this.ride.active) this.ride.stats.noteShift(Date.now(), prevGear, gb.gear, telemetry.twoWheelDrive ? '2wd' : '1wd');
        if (gb.gear !== prevGear) {
          debugLog.log('gear', `${prevGear} -> ${gb.gear}`, { soonDown: this.gearbox.soonDown, speed: telemetry.speed, gps: this._gpsKmh(), wakeLock: this.gearbox.wakeLock, sent: this.gearbox.wakeLock });
        }
        if (gb.gear !== prevGear && this.gearbox.wakeLock) {
          this._lastGearSent = Date.now();
          this._resyncCount = 0;
          this._hold('gear', gb.gear);
          this._sendControl(controls.setRidingMode(gb.gear));
        } else if (this.gearbox.wakeLock && telemetry.speedMode !== gb.gear
          // The second try comes sooner: a command normally shows in telemetry after 0.8 s (828 writes, 19-22 Dec), and
          // the scooter can ignore one right after its gear button (3.7 s in gear 1, ride 2026-12-22).
          && Date.now() - (this._lastGearSent || 0) > (this._resyncCount === 1 ? 1200 : 2500)) {
          // The scooter reports another gear than the one we sent (a write was lost, or the controller
          // changed gear itself: ride log 2026-12-19 shows 0 <-> 1 about every 4 s at 6 km/h). Resend at
          // most twice; after that accept the scooter's gear instead of fighting it.
          this._resyncCount = (this._resyncCount || 0) + 1;
          if (this._resyncCount <= 2) {
            debugLog.log('gear', `resync ${this._resyncCount}/2: scooter mode ${telemetry.speedMode}, gearbox ${gb.gear}`);
            this._lastGearSent = Date.now();
            this._sendControl(controls.setRidingMode(gb.gear));
          } else {
            debugLog.log('gear', `resync gave up: adopting scooter mode ${telemetry.speedMode} (gearbox was ${gb.gear})`);
            this.gearbox.adopt(telemetry.speedMode);
            this._resyncCount = 0;
          }
        }
      } else if (!this._restorePending && telemetry.speedMode !== this.gearbox.gear && !this._holds('gear', telemetry.speedMode)) {
        this.gearbox.adopt(telemetry.speedMode); // manual mode: the rider used the scooter's gear button
      }
    }

    this._syncCruise(telemetry); // after the gearbox: it needs this frame's gear

    if (this._lastModeLogged !== telemetry.speedMode) {
      debugLog.log('gear', `telemetry mode ${this._lastModeLogged ?? '-'} -> ${telemetry.speedMode}`, { speed: telemetry.speed, demo: this.demoMode });
      this._lastModeLogged = telemetry.speedMode;
    }
    const nowMs = Date.now();
    if (nowMs - (this._lastTelLog || 0) >= 1000) {
      this._lastTelLog = nowMs;
      debugLog.log('tel', 'summary', {
        speed: telemetry.speed, gps: this._gpsKmh(), mode: telemetry.speedMode, limit: telemetry.speedLimit, bat: telemetry.battery,
        brake: telemetry.brake, locked: telemetry.locked, drive: telemetry.twoWheelDrive ? '2wd' : '1wd',
        gearboxGear: this.gearbox.gear, gearboxMode: this.gearbox.mode, wakeLock: wakeLock.active,
        decel: Number((this._decelKmhS || 0).toFixed(2)), raw20: this._rawHex20, raw21: this._rawHex21,
        ...(extended || this._lastExtended ? { V: (extended || this._lastExtended).voltage, A: (extended || this._lastExtended).current, W: (extended || this._lastExtended).power, tempC: (extended || this._lastExtended).motorTemp } : {}),
      });
    }

    this._feedPlan(telemetry);
    this._trackConsumption(telemetry, extended);
    this._rideSample(telemetry, extended || this._lastExtended);
    this._render(telemetry, extended || this._lastExtended);
  }

  // 1 Hz ride rows (real scooter only) for the CSV: scooter data + GPS + phone motion. Kept in localStorage.
  _rideSample(t, ext) {
    if (!this.ride || !this.ride.active || this.demoMode) return;
    const now = Date.now();
    if (now - (this._sampleAt || 0) < 1000) return;
    this._sampleAt = now;
    const st = this.ride.stats;
    st.addSample({
      speed: t.speed, gear: t.speedMode, drive: t.twoWheelDrive ? '2wd' : '1wd', locked: t.locked ? 1 : 0, brake: t.brake ? 1 : 0,
      battery: t.battery, volt: ext ? ext.voltage : '', amp: ext ? ext.current : '', watt: ext ? ext.power : '', motorC: ext ? ext.motorTemp : '',
      accScooter: Number((-(this._decelKmhS || 0)).toFixed(2)),
    }, now);
    if (now - (this._sampleSaved || 0) > 30000) {
      this._sampleSaved = now;
      try { localStorage.setItem('ix7.ride.samples', JSON.stringify(st.samples)); } catch { /* quota */ }
      this._saveRideSnapshot(now);
      const sm = st.summary();
      debugLog.log('ride', 'jerk', { fwd: sm.fwdRms, vert: sm.vertRms, steadyFwd: sm.steadyFwdRms, smooth: sm.smoothness });
    }
  }

  // The scooter's battery % sags under load (93 -> 78 % within 3 min, back to 86 % at rest). For the range use
  // the highest reading of the last 60 s, so accelerating does not make the range jump down.
  _socSteady(pct) {
    const now = Date.now();
    const h = (this._socHist ||= []);
    if (!h.length || now - h[h.length - 1].t >= 1000) h.push({ t: now, b: pct });
    while (h.length && now - h[0].t > 60000) h.shift();
    return Math.max(pct, ...h.map((x) => x.b));
  }

  // Learn Wh/km from fresh 0x21 frames (real scooter only); saved every 15 s.
  _trackConsumption(t, ext) {
    if (this.demoMode || !ext || ext === this._consExt) return;
    this._consExt = ext;
    // outside temperature = motor temperature of the first reading after connecting, if plausible (<= 30 C)
    if (this._ambientC === undefined) {
      this._ambientC = plausibleAmbient(ext.motorTemp) ? ext.motorTemp : null;
      debugLog.log('ui', 'range: ambient temperature from motor at connect', { motorTemp: ext.motorTemp, used: this._ambientC });
    }
    if (!this.cons) {
      let saved; try { saved = JSON.parse(localStorage.getItem('ix7.cons') || 'null'); } catch { /* none */ }
      this.cons = makeConsumption(saved || undefined);
    }
    const now = Date.now();
    if (this._consAt) {
      const dt = (now - this._consAt) / 1000;
      this.cons.add(ext.power, t.speed, dt);
      if (this.ride && this.ride.active && this._rideCons) this._rideCons.add(ext.power, t.speed, dt);
    }
    this._consAt = now;
    if (now - (this._consSaved || 0) > 15000) {
      this._consSaved = now;
      try { localStorage.setItem('ix7.cons', JSON.stringify(this.cons.s)); } catch { /* ignore */ }
    }
  }

  // ------------------------------------------------------------------ render

  _render(t, ext) {
    const r = this._refs;
    const speed = this._speedKmh(t);

    // Speed: large tabular numerals respecting unit (0=km/h, 1=mph)
    const { f, speedLabel, distLabel } = this._unitInfo();
    const speedDisp = (speed * f).toFixed(1);
    if (r.speed) r.speed.textContent = speedDisp;
    if (r.speedUnit) r.speedUnit.textContent = speedLabel;

    // Speedometer arc, ticks, and sub-speed pill bar
    const maxScale = TOP_KMH;
    const gaugeKey = String(maxScale);
    if (gaugeKey !== this._lastGaugeKey && r.speedTicks) {
      this._lastGaugeKey = gaugeKey;
      r.speedTicks.innerHTML = this._buildSpeedTicksSvg(maxScale * f);
    }
    const arcRatio = Math.max(0, Math.min(1, speed / maxScale));
    const dashOffset = (100 * (1 - arcRatio)).toFixed(1);
    if (r.speedArc) {
      // zero-length dash still paints a round cap at the arc end (looked like 20 km/h); hide at 0
      r.speedArc.setAttribute?.('opacity', arcRatio > 0 ? '1' : '0');
      if (r.speedArc.style) r.speedArc.style.strokeDashoffset = dashOffset;
      if (typeof r.speedArc.setAttribute === 'function') {
        r.speedArc.setAttribute('stroke-dashoffset', dashOffset);
      }
    }
    const hasTemp = !!(ext && ext.motorTemp !== undefined);
    const temp = hasTemp ? ext.motorTemp : 0;
    const tempPct = Math.max(0, Math.min(100, (temp / 80) * 100));
    if (r.subSpeedFill) {
      if (r.subSpeedFill.style) {
        r.subSpeedFill.style.clipPath = `inset(0 ${(100 - tempPct).toFixed(1)}% 0 0 round 999px)`;
      }
      r.subSpeedFill.setAttribute?.('data-temp', String(Math.round(temp)));
      r.subSpeedFill.setAttribute?.('data-pct', tempPct.toFixed(1));
    }
    if (r.motorTempNum) {
      r.motorTempNum.textContent = hasTemp ? `${Math.round(temp)}°` : '';
      if (r.motorTempNum.style) r.motorTempNum.style.color = hasTemp ? tempColor(tempPct) : ''; // colour at the gauge tip
    }
    if (r.tempColdIcon) r.tempColdIcon.hidden = !(hasTemp && temp < 10);
    if (r.tempWarnIcon) r.tempWarnIcon.hidden = !(hasTemp && temp > 80);

    // Gear + active riding mode button highlight + H-gate + mode badge.
    // A gear we just commanded is shown at once; stale telemetry must not bounce it back for ~1 s.
    const shownGear = this._holds('gear', t.speedMode) ? this._holdMap.gear.value : t.speedMode;
    GEAR_KMH.forEach((kmh, i) => {
      if (r[`gearMax${i}`]) r[`gearMax${i}`].textContent = `${Math.round(kmh * f)} ${speedLabel}`;
      r[`gearTile${i}`]?.classList?.toggle('active', i === shownGear);
    });

    this._shiftSpeed = Number(speed) || 0; // km/h
    this._setHGateGear(shownGear);
    this._paintShiftLights();
    this._updateModeBadge();
    this._updateDrivePills();
    this._updateTopButtons(!!t.brake);

    // Energy flow animation state
    let flow = 'idle';
    if (ext) {
      if (ext.power > THROTTLE_W || ext.current > THROTTLE_A) flow = 'consume';
      else if (t.speed > 0) flow = 'regen'; // rolling without drawing power: the scooter never reports negative values
    }
    if (r.energyFlow) {
      r.energyFlow.setAttribute?.('data-flow', flow);
      // playbackRate, not animation-duration: the dots keep their place when the speed changes
      const rate = flowRate(flow, ext?.power, this._decelKmhS);
      for (const a of r.energyFlow.getAnimations?.({ subtree: true }) ?? []) {
        if (a.playbackRate !== rate) a.updatePlaybackRate(rate);
      }
    }
    this._renderAccel();

    // Battery / segmented bar / voltage / current / power
    if (r.battery) {
      r.battery.textContent = `${t.battery} %`;
      if (r.battery.style) r.battery.style.color = batteryColor(t.battery); // colour of the top lit battery segment
    }
    this._renderBatterySegments(t.battery);
    if (r.voltage) r.voltage.textContent = ext ? ext.voltage.toFixed(2) + ' V' : '— V';
    if (r.current) r.current.textContent = ext ? ext.current.toFixed(2) + ' A' : '— A';
    if (r.power) r.power.textContent = ext ? ext.power.toFixed(1) + ' W' : '— W';

    // Trip / ODO / Motor temp (from 0x21)
    if (r.trip) r.trip.textContent = ext ? (ext.trip * f).toFixed(1) + ` ${distLabel}` : `— ${distLabel}`;
    if (r.range || r.mainRange || r.consumption) {
      const wk = this.cons && this.cons.whKm();
      const rg = estimateRange({ soc: this._socSteady(t.battery), whKm: wk, measuredKm: this.cons ? this.cons.s.km : 0, gear: t.speedMode, temp: this._ambientC });
      const km = (v) => Math.round(v * f);
      if (r.range) r.range.textContent = rg ? `≈ ${km(rg.lo)}–${km(rg.hi)} ${distLabel}${rg.known ? '' : tr('range.est')}${this._ambientC != null ? ` · ${Math.round(this._ambientC)} °C` : ''}` : '—';
      if (r.mainRange) r.mainRange.textContent = rg ? `${km(rg.lo)} ${distLabel}` : '—';
      if (r.consumption) r.consumption.textContent = wk && this.cons.s.km >= 0.5 ? `${(wk / f).toFixed(1)} Wh/${distLabel}` : '—';
    }
    if (r.odo) r.odo.textContent = ext ? Math.round(ext.odo * f) + ` ${distLabel}` : `— ${distLabel}`;
    if (r.motorTemp) r.motorTemp.textContent = ext && ext.motorTemp !== undefined ? Math.round(ext.motorTemp) + ' °C' : '— °C';

    // Brake lever (preserve .val)
    if (r.brake) {
      r.brake.textContent = tr(t.brake ? 'state.on' : 'state.off');
      r.brake.className = t.brake ? 'val on' : 'val off';
    }

    // Lights (preserve .val)
    if (r.lights) {
      r.lights.textContent = tr(t.lights ? 'state.on' : 'state.off');
      r.lights.className = t.lights ? 'val on' : 'val off';
    }

    // Lock (preserve .val)
    if (r.lock) {
      r.lock.textContent = tr(t.locked ? 'state.locked' : 'state.unlocked');
      r.lock.className = t.locked ? 'val locked' : 'val unlocked';
    }

    // Cruise (preserve .val)
    if (r.cruise) {
      r.cruise.textContent = tr(t.cruise ? 'state.on' : 'state.off');
      r.cruise.className = t.cruise ? 'val on' : 'val off';
    }

    // E-brake / Drive / Unit / Speed limit / ZeroStart
    if (r.ebrake) r.ebrake.textContent = EBRAKE_KEYS[t.ebrake] ? tr(EBRAKE_KEYS[t.ebrake]) : '—';
    if (r.drive) r.drive.textContent = t.twoWheelDrive ? '2WD' : '1WD';
    if (r.brakeStopSign) r.brakeStopSign.hidden = !this.braking;
    if (r.zeroStart) r.zeroStart.textContent = tr(t.zeroStart ? 'state.zeroStartOff' : 'state.zeroStartOn');

    // Versions + footer summary
    const countryLabel = COUNTRY_LABELS[t.country] ?? String(t.country);
    const supplierLabel = SUPPLIER_LABELS[t.meterSupplier] ?? String(t.meterSupplier);
    if (r.fwProtocol) r.fwProtocol.textContent = fmtVer(t.protocol);
    if (r.fwMeter) r.fwMeter.textContent = fmtVer(t.meter);
    if (r.fwController) r.fwController.textContent = fmtVer(t.controller);
    if (r.fwCountry) r.fwCountry.textContent = countryLabel;
    if (r.fwSupplier) r.fwSupplier.textContent = supplierLabel;
    if (r.wakeLockStatus) r.wakeLockStatus.textContent = wakeLock.active ? tr('wake.active') : tr('wake.inactive');
  }

  // The scooter's unit is the gearbox mode: km/h = auto, mph = manual. The app itself always shows km/h.
  _sendUnit(auto) {
    this._unitRetry = true;
    this._hold('unit', auto ? 0 : 1);
    this._sendControl(controls.unit(auto ? 0 : 1));
  }

  _setMode(auto) {
    if (auto) this.gearbox.setOpen(); else this.gearbox.setClosed();
    this._savePref(auto ? { auto } : { auto, gear: this.gearbox.gear });
    if (this.simulator) this.simulator.setGearboxMode(this.gearbox.mode);
    this._updateModeBadge();
    this._sendUnit(auto);
  }

  // The scooter's km/h-mph button switches the mode too.
  _syncMode(t) {
    const auto = t.unit !== 1;
    const agrees = auto === (this.gearbox.mode === 'Open');
    if (agrees) this._unitRetry = false;
    if (this._restorePending || this._holds('unit', t.unit) || agrees) return;
    if (this._unitRetry) { // the write was probably lost: send it once more before the scooter's unit wins
      this._sendUnit(this.gearbox.mode === 'Open');
      this._unitRetry = false;
      return;
    }
    if (auto) {
      this.gearbox.setOpen();
      this.gearbox.adopt(t.speedMode);
      this._resyncCount = 0;
    } else this.gearbox.setClosed();
    debugLog.log('gear', `scooter unit: ${auto ? 'auto' : 'manual'} mode`);
    this._savePref(auto ? { auto } : { auto, gear: this.gearbox.gear });
    this._updateModeBadge();
  }

  // Two light switches on the scooter within 5 s (off-on or on-off): next recuperation level (A-1-2-3).
  _watchLightToggle(lit) {
    const was = this._litPrev;
    this._litPrev = lit;
    if (was === undefined || was === lit) return;
    const h = this._holdMap?.light;
    const now = Date.now();
    if (this._restorePending || (h && h.value === lit && now <= h.until)) { this._lightToggleAt = null; return; } // the app switched it
    if (this._lightToggleAt == null || now - this._lightToggleAt > 5000) { this._lightToggleAt = now; return; }
    this._lightToggleAt = null;
    this.ebrakeLevel = (this.ebrakeLevel + 1) % 4;
    this._hold('ebrake', this.ebrakeLevel);
    this._savePref({ ebrake: this.ebrakeLevel });
    this._sendControl(controls.ebrake(this.ebrakeLevel));
    this._toast(tr('toast.recup', { level: this.ebrakeLevel || 'A' }));
  }

  _cruiseAllowed() {
    if (this.gearbox.mode === 'Closed') return true;
    const t = this._lastTelemetry;
    return t?.speedMode === 3 && this.gearbox.gear === 3;
  }

  _park(parked) {
    this._cruiseParked = parked;
    this._savePref({ cruiseParked: parked });
  }

  // Auto mode: the cruise feature is on in gear 4 only, else it can engage while the scooter accelerates.
  // cruiseOn (the button) is the rider's choice; "parked" means the app has switched the feature off for now.
  _syncCruise(t) {
    const on = !!t.cruise;
    if (this.demoMode || !this.ble?.connected) {
      if (!this._holds('cruise', on)) this.cruiseOn = on;
      return;
    }
    if (this._cruiseWanted === undefined) {
      this._cruiseParked = loadPrefs().cruiseParked === true;
      this._cruiseWanted = on || this._cruiseParked;
    } else if (!this._holds('cruise', on)) {
      // the scooter decides, except while the app has the feature parked
      if (on) this._cruiseWanted = true;
      else if (!this._cruiseParked) this._cruiseWanted = false;
    }
    // not before the last command has had time to show: else an old "on" unparks, and the "off" that follows is taken as the rider's
    if (on && this._cruiseParked && this._cruiseAllowed() && Date.now() - (this._cruiseSentAt || 0) > (this._cruiseSentTarget === false ? CRUISE_REPEAT_MS : 1500)) this._park(false);
    this.cruiseOn = this._cruiseWanted;
    if (!this._cruiseWanted || this._restorePending) return;
    const target = this._cruiseAllowed();
    if (on === target) return;
    const wait = target === this._cruiseSentTarget ? CRUISE_REPEAT_MS : 1500;
    if (Date.now() - (this._cruiseSentAt || 0) <= wait) return;
    if (!target) this._park(true); // at once: a scooter that drops cruise by itself now is not the rider
    // a gear command sent together with this one often gets no reply (ride 2026-12-23: 6 of 16, else 2 of 50)
    if (Date.now() - (this._lastGearSent || 0) < 500) return;
    this._cruiseSentAt = Date.now();
    this._cruiseSentTarget = target;
    debugLog.log('ui', `cruise feature ${target ? 'on' : 'off'} (gear ${t.speedMode + 1})`);
    this._sendControl(controls.cruise(target));
  }

  // The browser releases the screen wake lock when the page is hidden, and auto shift needs it.
  async _onVisible() {
    if (!this.ble || !this.ble.connected) return;
    if (!this.demoMode) this._startGps(); // the rider may have allowed location in the meantime
    await wakeLock.acquire();
    this.gearbox.setWakeLock(wakeLock.active);
    this._updateModeUI();
  }

  _unitInfo() {
    return { f: 1, speedLabel: 'km/h', distLabel: 'km' };
  }

  _updateModeBadge() {
    const r = this._refs;
    const activeGb = this.demoMode && this.simulator ? this.simulator.gearbox : this.gearbox;
    const gbMode = activeGb.mode;

    if (r.wakeLockStatus) r.wakeLockStatus.textContent = wakeLock.active ? tr('wake.active') : tr('wake.inactive');

    const isManual = gbMode === 'Closed';
    if (r.gearManualBtn) {
      r.gearManualBtn.classList?.toggle('active', isManual);
      r.gearManualBtn.setAttribute?.('aria-pressed', String(isManual));
    }
    if (r.gearAutoBtn) {
      r.gearAutoBtn.classList?.toggle('active', !isManual);
      r.gearAutoBtn.setAttribute?.('aria-pressed', String(!isManual));
    }
  }

  // gear: the gear to show. manual: true only for a tap on a gear number (adds the gate jolt).
  // The new number lights only when the animation ends; the old one goes dim at once.
  _setHGateGear(gear, { manual = false } = {}) {
    const r = this._refs;
    const g = Math.max(0, Math.min(3, Math.trunc(gear || 0)));
    if (r.hGate && typeof r.hGate.setAttribute === 'function') {
      r.hGate.setAttribute('data-gear', String(g));
    }

    if (this._shifterTargetGear === g && this._shifterPos !== null) return; // same gear: no restart
    this._shifterTargetGear = g;

    if (this._shifterRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._shifterRaf);
    }
    this._shifterRaf = null;
    // A retarget during a manual shift keeps the jolt: the tap still gets its one jolt.
    const carryManual = this._shifterAnim?.manual === true;
    this._shifterAnim = null;

    const target = H_GATE_COORDS[g];
    if (!this._shifterPos || typeof requestAnimationFrame !== 'function' || reduceMotion()) {
      this._shifterPos = { x: target.x, y: target.y };
      this._applyShifterPos(target.x, target.y);
      this._endShift(g);
      return;
    }

    const nowFn = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now());
    const route = shifterRoute(this._shifterPos, target);
    const anim = { route, total: shifterLength(route), start: nowFn(), gear: g, manual: !!manual || carryManual };
    this._shifterAnim = anim;
    this._clearActiveGear(); // previous number dims at once

    const step = () => {
      if (this._shifterAnim !== anim) return; // retargeted or cancelled
      const e = nowFn() - anim.start;
      if (e >= SHIFT_TOTAL_MS) {
        this._endShift(g);
        return;
      }
      if (e < SHIFT_TRAVEL_MS) {
        // 0-300 ms: knob through the slots, trail follows, lights sweep left to right
        const t = Math.max(0, e / SHIFT_TRAVEL_MS);
        const u = t * t * (3 - 2 * t);
        const dist = u * anim.total;
        const pos = shifterPointAt(route, dist);
        this._shifterPos = pos;
        this._applyShifterPos(pos.x, pos.y);
        this._drawShiftFx(shifterTrail(route, dist), 1, null);
        this._setShiftLights(Math.ceil(Math.min(1, t) * SHIFT_LIGHTS), '');
      } else {
        // 300-720 ms: bounce in the gear, all lights flash, ring spreads and fades, gate jolts (manual only)
        const a = Math.max(0, Math.min(1, (e - SHIFT_TRAVEL_MS) / SHIFT_BOUNCE_MS));
        const dir = target.y < 0 ? -1 : 1; // away from the gate centre
        const pos = { x: target.x, y: target.y + dir * Math.sin(a * 3 * Math.PI) * (1 - a) * 6 };
        this._shifterPos = pos;
        this._applyShifterPos(pos.x, pos.y);
        this._drawShiftFx(route, 1 - a, { x: pos.x, y: pos.y, r: 18 + a * 18, o: 1 - a });
        const flash = Math.floor(a * 6) % 2 === 0 ? '1' : '0.3';
        this._setShiftLights(SHIFT_LIGHTS, flash);
        const jolt = anim.manual && a > 0 && a < 0.2 ? `translateY(${dir * 2}px)` : '';
        if (r.hGate?.style) r.hGate.style.transform = jolt;
      }
      this._shifterRaf = requestAnimationFrame(step);
    };
    this._shifterRaf = requestAnimationFrame(step);
  }

  // Animation finished (or none ran): light the target number, clear the effects, show the speed lights.
  _endShift(g) {
    const r = this._refs;
    this._shifterAnim = null;
    this._shifterRaf = null;
    this._shifterPos = { x: H_GATE_COORDS[g].x, y: H_GATE_COORDS[g].y };
    this._applyShifterPos(this._shifterPos.x, this._shifterPos.y);
    this._drawShiftFx(null, 0, null);
    if (r.hGate?.style) r.hGate.style.transform = '';
    this._setActiveGear(g);
    this._paintShiftLights();
  }

  _setActiveGear(g) {
    const r = this._refs;
    for (const idx of [0, 1, 2, 3]) {
      const btn = r[`mode${idx}`];
      if (btn && btn.classList) btn.classList.toggle('active', idx === g);
    }
  }

  _clearActiveGear() {
    this._setActiveGear(-1);
  }

  // Speed position inside the current gear's auto-shift range. Skipped while an animation owns the lights.
  _paintShiftLights() {
    if (this._shifterAnim) return;
    this._setShiftLights(speedLights(this._shifterTargetGear ?? 0, this._shiftSpeed), '');
  }

  _setShiftLights(count, opacity) {
    const el = this._refs.shiftLights;
    if (!el) return;
    el.setAttribute?.('data-lit', String(count));
    if (el.style) el.style.opacity = opacity;
  }

  // Trail (points in gate px) and ring; null points and 0 opacity hide them.
  _drawShiftFx(route, trailOpacity, ring) {
    const r = this._refs;
    const fmt = (n) => Number(n.toFixed(2));
    if (r.shiftTrailLine) {
      const pts = route ? route.map((p) => `${fmt(GATE_CX + p.x)},${fmt(GATE_CY + p.y)}`).join(' ') : '';
      r.shiftTrailLine.setAttribute?.('points', pts);
      r.shiftTrailLine.setAttribute?.('opacity', String(trailOpacity));
    }
    if (r.shiftRing) {
      r.shiftRing.setAttribute?.('cx', String(fmt(GATE_CX + (ring ? ring.x : 0))));
      r.shiftRing.setAttribute?.('cy', String(fmt(GATE_CY + (ring ? ring.y : 0))));
      r.shiftRing.setAttribute?.('r', String(fmt(ring ? ring.r : 18)));
      r.shiftRing.setAttribute?.('opacity', String(ring ? ring.o : 0));
    }
  }

  _applyShifterPos(x, y) {
    const r = this._refs;
    const ball = r.shifterBall || r.shifterKnob?.querySelector?.('.shifterBall') || this.el?.querySelector?.('.shifterBall');
    const fmt = (n) => Number(n.toFixed(2));
    if (ball) {
      if (ball.style) ball.style.transform = `translate(${fmt(x)}px, ${fmt(y)}px)`;
      ball.setAttribute?.('data-x', String(fmt(x)));
      ball.setAttribute?.('data-y', String(fmt(y)));
    }
  }

  _updateDrivePills() {
    const r = this._refs;
    const is2wd = this.driveMode === 1;
    if (r.drive1wdBtn) {
      r.drive1wdBtn.classList?.toggle('active', !is2wd);
      r.drive1wdBtn.setAttribute?.('aria-pressed', String(!is2wd));
    }
    if (r.drive2wdBtn) {
      r.drive2wdBtn.classList?.toggle('active', is2wd);
      r.drive2wdBtn.setAttribute?.('aria-pressed', String(is2wd));
    }
    const shell = this.el?.querySelector?.('.shell');
    if (shell && shell.classList) {
      shell.classList.toggle('mode-2wd', is2wd);
    }
  }

  _updateTopButtons(isBraking = this.braking) {
    const r = this._refs;
    if (r.lightBtn) {
      r.lightBtn.classList?.toggle('active', !!this.headlightOn);
      r.lightBtn.setAttribute?.('aria-pressed', String(!!this.headlightOn));
    }
    if (r.lockBtn) {
      r.lockBtn.classList?.toggle('active', !!this.locked);
      r.lockBtn.setAttribute?.('aria-pressed', String(!!this.locked));
    }
    if (r.cruiseBtn) {
      r.cruiseBtn.classList?.toggle('active', !!this.cruiseOn);
      r.cruiseBtn.setAttribute?.('aria-pressed', String(!!this.cruiseOn));
    }
    const ebrakeLevel = Math.max(0, Math.min(3, Math.trunc(this.ebrakeLevel || 0)));
    if (r.ebrakeBtn) {
      r.ebrakeBtn.classList?.toggle('active', ebrakeLevel > 0);
      r.ebrakeBtn.setAttribute?.('aria-pressed', String(ebrakeLevel > 0));
      r.ebrakeBtn.setAttribute?.('data-ebrake', String(ebrakeLevel));
    }
    if (r.ebrakeBadge) {
      r.ebrakeBadge.textContent = ebrakeLevel === 0 ? 'A' : String(ebrakeLevel);
    }
  }

  _renderBatterySegments(batteryPct) {
    const segWrap = this._refs.batterySegments;
    if (!segWrap) return;
    const pct = Math.max(0, Math.min(100, Math.round(batteryPct || 0)));
    const children = segWrap.children;
    const total = children && children.length ? children.length : 22;
    const active = Math.round((pct / 100) * total);
    if (typeof segWrap.setAttribute === 'function') {
      segWrap.setAttribute('data-active', String(active));
      segWrap.setAttribute('data-pct', String(pct));
    }
    if (children) {
      for (let i = 0; i < children.length; i++) {
        children[i].classList?.toggle('on', i < active);
      }
    }
  }

  _buildSpeedTicksSvg(maxScale) {
    const cx = 160;
    const cy = 140;
    const rRing = 110;
    const parts = [];
    const totalSub = 40;
    for (let i = 0; i <= totalSub; i++) {
      const frac = i / totalSub;
      const deg = 150 + frac * 240;
      const rad = (deg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const isMajor = i % 4 === 0;
      const rIn = isMajor ? rRing - 11 : rRing - 5;
      const rOut = rRing;
      const x1 = (cx + rIn * cos).toFixed(1);
      const y1 = (cy + rIn * sin).toFixed(1);
      const x2 = (cx + rOut * cos).toFixed(1);
      const y2 = (cy + rOut * sin).toFixed(1);
      parts.push(`<line class="${isMajor ? 'tickMajor' : 'tickMinor'}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`);
      if (isMajor) {
        const labelVal = Math.round(frac * maxScale);
        const lx = (cx + 86 * cos).toFixed(1);
        const ly = (cy + 86 * sin).toFixed(1);
        parts.push(`<text class="tickLabel" x="${lx}" y="${ly}">${labelVal}</text>`);
      }
    }
    return parts.join('');
  }

  // ------------------------------------------------------------------ DOM refs

  _cacheRefs() {
    const ids = [
      'connectView', 'initConnBtn', 'initDemoBtn', 'initStatus',
      'mainView', 'settingsView', 'settingsBtn', 'settingsCloseBtn',
      'speed', 'speedUnit', 'speedArc', 'speedTicks', 'subSpeedFill', 'tempColdIcon', 'tempWarnIcon', 'motorTempNum', 'energyFlow', 'brakeStopSign',
      'gearTile0', 'gearTile1', 'gearTile2', 'gearTile3', 'gearMax0', 'gearMax1', 'gearMax2', 'gearMax3',
      'battery', 'batterySegments', 'voltage', 'current', 'power', 'trip', 'odo', 'motorTemp', 'range', 'mainRange', 'consumption',
      'brake', 'lights', 'lock', 'cruise', 'ebrake', 'drive',
      'zeroStart', 'fwProtocol', 'fwMeter', 'fwController', 'fwCountry', 'fwSupplier', 'appVersion', 'wakeLockStatus',
      'hdrStatus', 'appStatus', 'status', 'statusConnBtn', 'statusDot',
      'demoPad', 'infoPanel',
      'hGate', 'shiftTrail', 'shiftTrailLine', 'shiftRing', 'shiftLights', 'shifterKnob', 'shifterBall', 'gearManualBtn', 'gearAutoBtn', 'drive1wdBtn', 'drive2wdBtn',
      'mode0', 'mode1', 'mode2', 'mode3',
      'lightBtn', 'cruiseBtn', 'ebrakeBtn', 'ebrakeBadge',
      'lockBtn', 'accelBtn', 'brakeBtn', 'debugToggleBtn', 'debugDownloadBtn', 'debugClearBtn', 'debugInfo', 'planBtn', 'planPanel', 'planName', 'planList', 'planCloseBtn', 'planResetBtn', 'markBtn', 'markForm', 'markLabel', 'markText', 'restoreStateBtn', 'alertBanner', 'alertStopBtn', 'faultBanner', 'toast', 'rideCsvBtn', 'rawMotionBtn', 'rideJerk', 'accelArc', 'guardToggleBtn', 'alertTestBtn', 'guardInfo', 'rideToggleBtn', 'rideResetBtn', 'rideDist', 'rideTime', 'rideMax', 'rideClimb', 'rideAccel', 'rideSmooth', 'rideKicks', 'rideHistory', 'rideHistoryToggleBtn', 'rideHistoryEmpty', 'rideHistoryDelAllBtn', 'lastSeen', 'lastSeenLink', 'lastSeenSettings', 'lastSeenSettingsLink', 'autoLightBtn', 'soonDownBtn',
    ];
    for (const id of ids) {
      const el = this.el.querySelector ? this.el.querySelector(`#${id}`) : this.el.getElementById(id);
      if (el) this._refs[id] = el;
    }
  }

  _updateModeUI() {
    const r = this._refs;
    const isBleConn = !!(this.ble && this.ble.connected);
    const isActive = this.demoMode || isBleConn;

    if (!r.settingsView || r.settingsView.hidden) {
      if (r.connectView) r.connectView.hidden = isActive;
      if (r.mainView) r.mainView.hidden = !isActive;
    }

    if (!isActive) {
      this.braking = false;
      if (r.tempColdIcon) r.tempColdIcon.hidden = true;
      if (r.tempWarnIcon) r.tempWarnIcon.hidden = true;
      if (r.energyFlow) r.energyFlow.setAttribute?.('data-flow', 'idle');
      if (r.brakeStopSign) r.brakeStopSign.hidden = true;
      this._updateTopButtons(false);
    }

    if (r.statusDot) r.statusDot.hidden = this.demoMode;
    if (r.hdrStatus && this.demoMode) {
      r.hdrStatus.textContent = tr('status.exitDemo');
      r.hdrStatus.className = 'status demo';
    }
    if (r.statusConnBtn) {
      r.statusConnBtn.className = this.demoMode ? 'statusPill flatExit' : 'statusPill';
      if (typeof r.statusConnBtn.setAttribute === 'function') {
        r.statusConnBtn.setAttribute('aria-label', this.demoMode ? tr('status.exitDemoAria') : tr('aria.statusConn'));
      }
    }

    if (r.demoPad && r.demoPad.style) {
      r.demoPad.style.display = this.demoMode ? 'flex' : 'none';
    }
    this._updateModeBadge();
  }

  // While connecting, the Connect button turns into Cancel (a second tap aborts the attempt).
  _setConnectingUI(on) {
    const b = this._refs.initConnBtn;
    if (!b) return;
    b.textContent = on ? tr('btn.cancel') : tr('btn.connect');
    b.classList?.toggle('cancel', on);
  }

  // key: a dictionary key (or plain text, shown as is). Debug log stays English.
  _setStatus(key, kind, params) {
    debugLog.log('ui', `status: ${tEn(key, params)}`, kind || '');
    const msg = tr(key, params);
    const cls = kind ? `status ${kind}` : 'status';
    if (this._refs.appStatus) {
      this._refs.appStatus.textContent = msg;
      this._refs.appStatus.className = cls;
    }
    if (this._refs.initStatus) {
      this._refs.initStatus.textContent = msg;
      this._refs.initStatus.className = cls;
      this._refs.initStatus.hidden = !(kind === 'error' || kind === 'warn'); // "Offline" adds nothing here
    }
    if (this._refs.status) {
      this._refs.status.textContent = msg;
      this._refs.status.className = cls;
    }
    if (this._refs.hdrStatus && !this.demoMode) {
      const hdrText = kind === 'connected' ? tr('status.connected') : (kind === 'demo' ? tr('status.demo') : (kind === 'error' ? tr('status.error') : (kind === 'warn' ? tr('status.warning') : tr('status.offline'))));
      this._refs.hdrStatus.textContent = hdrText;
      this._refs.hdrStatus.className = cls;
    }
    if (this._refs.statusDot) {
      this._refs.statusDot.className = kind ? `statusDot ${kind}` : 'statusDot';
    }
  }

  // ------------------------------------------------------------------ controls wiring

  _wireControls() {
    const r = this._refs;

    // Settings screen open / close
    if (r.settingsBtn && r.settingsView && r.mainView) {
      r.settingsBtn.addEventListener('click', () => {
        r.mainView.hidden = true;
        r.settingsView.hidden = false;
        this._syncViewport();
        // one history entry for Settings: the system Back button closes it (see _wireHistory)
        try { history.pushState({ ix7: 'settings' }, ''); } catch { /* no history API */ }
      });
    }
    if (r.settingsCloseBtn && r.settingsView) {
      r.settingsCloseBtn.addEventListener('click', () => {
        if (typeof history !== 'undefined' && history.state && history.state.ix7 === 'settings') history.back();
        else this._closeSettings();
      });
    }

    // Riding mode buttons (0x35) -> manual override switches Gearbox to Closed (R13)
    for (const g of [0, 1, 2, 3]) {
      const btn = r[`mode${g}`];
      if (btn) {
        btn.addEventListener('click', () => {
          if (this.gearbox.mode === 'Open') this._sendUnit(false);
          this.gearbox.setGear(g);
          if (this.demoMode && this.simulator) {
            this.simulator.setGear(g);
          }
          this._hold('gear', g);
          this._setHGateGear(g, { manual: true });
          this._updateModeBadge();
          this._savePref({ auto: false, gear: g });
          this._sendControl(controls.setRidingMode(g));
        });
      }
    }

    // MANUAL / AUTO gearbox pills (also switch the scooter's unit)
    r.gearManualBtn?.addEventListener('click', () => this._setMode(false));
    r.gearAutoBtn?.addEventListener('click', () => this._setMode(true));

    // 1WD / 2WD drive pills (0x3B)
    if (r.drive1wdBtn) {
      r.drive1wdBtn.addEventListener('click', () => {
        if (this.driveMode === 0) return; // already 1WD: every 0x3B write briefly cuts power
        this.driveMode = 0;
        this._hold('drive', 0);
        this._updateDrivePills();
        this._savePref({ drive: 0 });
        this._sendControl(controls.driveMode(0));
      });
    }
    if (r.drive2wdBtn) {
      r.drive2wdBtn.addEventListener('click', () => {
        if (this.driveMode === 1) return; // already 2WD: every 0x3B write briefly cuts power
        this.driveMode = 1;
        this._hold('drive', 1);
        this._updateDrivePills();
        this._savePref({ drive: 1 });
        this._sendControl(controls.driveMode(1));
      });
    }

    // Cruise toggle (0x38)
    if (r.cruiseBtn) {
      r.cruiseBtn.addEventListener('click', () => {
        this.cruiseOn = !this.cruiseOn;
        this._hold('cruise', this.cruiseOn);
        this._updateTopButtons();
        if (this.demoMode && this.simulator) {
          this.simulator.setCruise(this.cruiseOn);
        }
        this._cruiseWanted = this.cruiseOn;
        this._cruiseSentAt = Date.now();
        const send = this.cruiseOn && (this.demoMode || this._cruiseAllowed());
        this._cruiseSentTarget = send;
        this._savePref({ cruise: this.cruiseOn });
        this._park(this.cruiseOn && !send);
        this._sendControl(controls.cruise(send));
      });
    }

    // E-brake level (0x37)
    if (r.ebrakeBtn) {
      r.ebrakeBtn.addEventListener('click', () => {
        this.ebrakeLevel = (this.ebrakeLevel + 1) % 4;
        this._hold('ebrake', this.ebrakeLevel);
        if (this.demoMode && this.simulator) {
          this.simulator.setEbrake(this.ebrakeLevel);
        }
        this._updateTopButtons();
        this._savePref({ ebrake: this.ebrakeLevel });
        this._sendControl(controls.ebrake(this.ebrakeLevel));
      });
    }

    // Light toggle (0x33)
    if (r.lightBtn) {
      r.lightBtn.addEventListener('click', () => {
        this.headlightOn = !this.headlightOn;
        this._hold('light', this.headlightOn);
        this._updateTopButtons();
        this._savePref({ light: this.headlightOn });
        if (!this.demoMode) this._markManualLight();
        this._sendControl(controls.light(this.headlightOn));
      });
    }

    // Temporary lock 0x32 [0x02] / unlock [0x00] — no PIN, one tap
    if (r.lockBtn) {
      r.lockBtn.addEventListener('click', () => {
        this.locked = !this.locked;
        if (this.locked && this.alarmAlertOn) requestNotificationPermission();
        this._updateTopButtons();
        this._sendControl(controls.lock(this.locked));
      });
    }

    // Initial connect screen buttons
    if (r.initConnBtn) {
      r.initConnBtn.addEventListener('click', () => this._toggleConnection());
    }
    if (r.initDemoBtn) {
      r.initDemoBtn.addEventListener('click', () => this.setDemoMode(true));
    }

    if (r.statusConnBtn) {
      r.statusConnBtn.addEventListener('click', () => {
        if (this.demoMode) {
          this.setDemoMode(false);
        } else {
          this._toggleConnection();
        }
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

  // Alerts card: the phone alerts when the SCOOTER's own alarm goes off. Phone motion plays no part.
  _wireAlerts() {
    const r = this._refs;
    let on = true; // default on: only an explicit "off" disables it
    try { on = localStorage.getItem('ix7.alarmAlert') !== '0'; } catch { /* ignore */ }
    this.alarmAlertOn = on;
    const sync = () => {
      if (!r.guardToggleBtn) return;
      r.guardToggleBtn.textContent = tr(this.alarmAlertOn ? 'toggle.alarm.on' : 'toggle.alarm.off');
      r.guardToggleBtn.setAttribute?.('aria-pressed', String(this.alarmAlertOn));
      r.guardToggleBtn.classList?.toggle('active', this.alarmAlertOn);
    };
    if (r.guardToggleBtn) {
      r.guardToggleBtn.addEventListener('click', async () => {
        this.alarmAlertOn = !this.alarmAlertOn;
        try { localStorage.setItem('ix7.alarmAlert', this.alarmAlertOn ? '1' : '0'); } catch { /* ignore */ }
        debugLog.log('alert', 'alarm alert switched', { on: this.alarmAlertOn });
        if (this.alarmAlertOn) await requestNotificationPermission();
        sync();
      });
    }
    if (r.alertStopBtn) r.alertStopBtn.addEventListener('click', () => stopAlert());
    onAlertChange((on) => { if (r.alertBanner) r.alertBanner.hidden = !on; });
    if (r.alertTestBtn) {
      r.alertTestBtn.addEventListener('click', async () => {
        await requestNotificationPermission();
        const used = await alertUser(tr('alert.testTitle'), tr('alert.testBody'));
        if (r.guardInfo) r.guardInfo.textContent = tr('alert.sentVia', { channels: used.map((c) => tr(`channel.${c}`)).join(', ') || tr('alert.nothing') });
      });
    }
    sync();
  }

  _checkAlarm(t, extended) {
    if (!this._alarm) this._alarm = new AlarmDetector();
    const now = Date.now();
    if (!!t.locked !== !!this._alarmLocked) {
      this._alarmLocked = !!t.locked;
      debugLog.log('alert', t.locked ? 'scooter locked' : 'scooter unlocked', { alarmAlert: this.alarmAlertOn });
    }
    if (extended && extended !== this._alarmExt) { this._alarmExt = extended; this._alarmOn = this._alarm.update(t.locked, extended, now); } // fresh 0x21 frames only
    else if (!t.locked) this._alarmOn = this._alarm.update(false, null, now);
    if (this._alarmOn && !this._alarmPrev && !this.alarmAlertOn) debugLog.log('alert', 'scooter alarm detected, alert is off');
    if (this._alarmOn && !this._alarmPrev && this.alarmAlertOn && now - (this._alarmAt || 0) > 15000) {
      this._alarmAt = now;
      debugLog.log('alert', 'scooter alarm (locked, moved)', { W: extended && extended.power, A: extended && extended.current });
      if (this._refs.guardInfo) this._refs.guardInfo.textContent = tr('alert.scooterAt', { time: new Date().toLocaleTimeString(getLocale()) });
      alertUser(tr('alert.scooterTitle'), tr('alert.scooterBody'));
    }
    this._alarmPrev = this._alarmOn;
  }

  // Ride recorder card (Settings). Off by default; the choice is remembered.
  _wireRide() {
    const r = this._refs;
    let kicksLogged = 0;
    this.ride = new RideRecorder(new RideStats(), {
      onUpdate: () => {
        const now = Date.now();
        if (now - (this._rideDrawn || 0) < 1000) return;
        this._rideDrawn = now;
        this._renderRide();
        syncRaw();
        const sk = this.ride.stats.shiftKicks;
        while (kicksLogged < sk.length) {
          const k = sk[kicksLogged++];
          debugLog.log('ride', 'shift kick', { shift: `${k.from}->${k.to}`, drive: k.drive, peakJerk: Number(k.peak.toFixed(1)) });
        }
      },
    });
    const sync = () => {
      if (!r.rideToggleBtn) return;
      r.rideToggleBtn.textContent = tr(this.ride.active ? 'toggle.ride.on' : 'toggle.ride.off');
      r.rideToggleBtn.setAttribute?.('aria-pressed', String(this.ride.active));
      r.rideToggleBtn.classList?.toggle('active', this.ride.active);
    };
    const setOn = (on) => {
      // OFF -> ON begins a new ride; the figures of the last saved ride stay on screen until then.
      // Already recording (e.g. raw motion started during a ride): keep the ride in progress.
      if (on) {
        if (!this.ride.active) { this.ride.stats.newRide(); this._rideCons = makeConsumption(); }
        this.ride.start();
      } else { this.ride.stop(); this._finishRide(); }
      try { localStorage.setItem('ix7.ride', on ? '1' : '0'); } catch { /* ignore */ }
      sync();
    };
    if (r.rideToggleBtn) r.rideToggleBtn.addEventListener('click', () => setOn(!this.ride.active));
    if (r.rideHistoryToggleBtn) {
      const syncHistory = () => {
        const on = rideHistoryEnabled();
        r.rideHistoryToggleBtn.textContent = tr(on ? 'toggle.rideHistory.on' : 'toggle.rideHistory.off');
        r.rideHistoryToggleBtn.setAttribute?.('aria-pressed', String(on));
        r.rideHistoryToggleBtn.classList?.toggle('active', on);
      };
      r.rideHistoryToggleBtn.addEventListener('click', () => {
        setRideHistoryEnabled(!rideHistoryEnabled());
        if (!rideHistoryEnabled()) clearCurrent(storeOrNull()); // no snapshot of an unwanted ride
        syncHistory();
      });
      syncHistory();
    }
    // Raw accelerometer capture to tune the smoothness filter: tap to start, tap again to stop and save.
    const syncRaw = () => {
      if (!r.rawMotionBtn) return;
      const raw = this.ride.stats.raw;
      r.rawMotionBtn.textContent = raw ? tr('ride.rawStop', { n: raw.length }) : tr('toggle.rawMotion.off');
      r.rawMotionBtn.setAttribute?.('aria-pressed', String(!!raw));
      r.rawMotionBtn.classList?.toggle('active', !!raw);
    };
    if (r.rawMotionBtn) r.rawMotionBtn.addEventListener('click', () => {
      const st = this.ride.stats;
      if (!st.raw) {
        st.raw = [];
        setOn(true);
      } else {
        if (st.raw.length) this._saveFile(`ix7-motion-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`, st.rawCsv());
        else this._setStatus('status.noMotion', 'warn');
        st.raw = null;
      }
      debugLog.log('ride', `raw motion ${st.raw ? 'started' : 'stopped'}`);
      syncRaw();
    });
    syncRaw();
    if (r.rideResetBtn) r.rideResetBtn.addEventListener('click', () => {
      // Reset discards the ride in progress: it is not added to the history.
      this.ride.stats.reset(); kicksLogged = 0; this._rideCons = this.ride.active ? makeConsumption() : null; this._renderRide();
      try { localStorage.removeItem('ix7.ride.samples'); } catch { /* ignore */ }
      clearCurrent(storeOrNull());
    });
    if (r.rideCsvBtn) r.rideCsvBtn.addEventListener('click', () => this._downloadRideCsv());
    // Ride history (Settings): delete one ride, or all of them after a confirm.
    if (r.rideHistory) r.rideHistory.addEventListener('click', (ev) => {
      const gpx = ev.target && ev.target.closest ? ev.target.closest('button[data-gpx]') : null;
      if (gpx) { this._exportGpx(gpx.dataset.gpx); return; }
      const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-id]') : null;
      if (!btn) return;
      const before = this._rides;
      this._rides = deleteRide(before, btn.dataset.id);
      forgetTracks(storeOrNull(), before, this._rides);
      this._persistRides('ride.delFail');
      this._renderRides();
    });
    if (r.rideHistoryDelAllBtn) r.rideHistoryDelAllBtn.addEventListener('click', () => {
      if (!this._rides.length) return;
      if (typeof confirm === 'function' && !confirm(tr('ride.confirmDelAll'))) return;
      const before = this._rides;
      this._rides = [];
      forgetTracks(storeOrNull(), before, this._rides);
      this._persistRides('ride.delAllFail');
      this._renderRides();
    });
    // A snapshot left by a reload or a closed app during a ride becomes an interrupted ride. Runs before the
    // "recording was on" restore below, so the resumed recording starts a new ride.
    this._rides = loadRides(storeOrNull());
    const promo = promoteSnapshot(this._rides, storeOrNull());
    this._rides = promo.list;
    if (promo.promoted) this._persistRides('ride.interruptedFull');
    try { const old = JSON.parse(localStorage.getItem('ix7.ride.samples') || '[]'); if (Array.isArray(old)) this.ride.stats.samples = old; } catch { /* none */ }
    let saved = false;
    try { saved = typeof localStorage !== 'undefined' && localStorage.getItem('ix7.ride') === '1'; } catch { /* ignore */ }
    if (saved && typeof window !== 'undefined') setOn(true);
    sync();
    this._renderRide();
    this._renderRides();
  }

  _rideWhKm() {
    return this._rideCons ? this._rideCons.whKm() : null;
  }

  // Record ride switched off: a ride with distance is added to the history. Zero distance is not saved.
  _finishRide(now = Date.now()) {
    const st = this.ride.stats;
    clearCurrent(storeOrNull());
    if (!rideHistoryEnabled() || !(st.distanceM > 0)) return;
    const id = String(st.startedAt ?? now);
    const hasTrack = st.track.length >= 2 && saveTrack(storeOrNull(), id, st.track);
    const entry = makeEntry({ startedAt: st.startedAt ?? now, endedAt: now, summary: st.summary(now), whKm: this._rideWhKm(), hasTrack });
    const before = this._rides;
    this._rides = addRide(before, entry);
    forgetTracks(storeOrNull(), before, this._rides);
    this._persistRides('ride.fullNotSaved');
    this._renderRides();
  }

  // Written with the 30 s sample save, so a reload mid-ride keeps the ride so far.
  _saveRideSnapshot(now) {
    const st = this.ride.stats;
    if (!rideHistoryEnabled() || !(st.distanceM > 0) || st.startedAt === null) return;
    if (!saveCurrent(storeOrNull(), { startedAt: st.startedAt, endedAt: now, summary: st.summary(now), whKm: this._rideWhKm(), track: st.track })) {
      debugLog.log('ride', 'snapshot not saved (storage full or unavailable)');
    }
  }

  _persistRides(failMsg) {
    if (saveRides(storeOrNull(), this._rides)) return true;
    this._toast(tr(failMsg));
    debugLog.log('ride', 'history not saved', { rides: this._rides.length });
    return false;
  }

  _renderRides() {
    const r = this._refs;
    if (!r.rideHistory || typeof document === 'undefined') return;
    const { f, speedLabel, distLabel } = this._unitInfo();
    const km = 1;
    const fmtDur = (ms) => { const m = Math.round(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
    r.rideHistory.textContent = '';
    const rows = [...this._rides].reverse();   // newest first
    for (const e of rows) {
      const when = new Date(e.startedAt).toLocaleString(getLocale());
      const row = document.createElement('div');
      row.className = 'rideRow';
      const info = document.createElement('span');
      info.textContent = `${when} · ${(e.distanceKm * km).toFixed(2)} ${distLabel} · ${fmtDur(e.durationMs)} · ${tr('ride.maxSpeed', { speed: (e.maxSpeedKmh * f).toFixed(1), unit: speedLabel })} · +${e.climbM} m · ${e.whKm === null ? '—' : `${e.whKm} Wh/km`}${e.interrupted ? tr('ride.interrupted') : ''}`;
      const track = e.hasTrack ? loadTrack(storeOrNull(), e.id) : [];
      const d = trackToSvgPath(track);
      const parts = [info];
      if (d) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 120 72');
        svg.setAttribute('class', 'routeSvg');
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', tr('ride.routeAria', { when }));
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        svg.append(path);
        parts.push(svg);
        const gpx = document.createElement('button');
        gpx.type = 'button';
        gpx.className = 'btn';
        gpx.dataset.gpx = e.id;
        gpx.textContent = 'GPX';
        gpx.setAttribute('aria-label', tr('ride.gpxAria', { when }));
        parts.push(gpx);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn';
      del.dataset.id = e.id;
      del.textContent = tr('btn.delete');
      del.setAttribute('aria-label', tr('ride.delAria', { when }));
      parts.push(del);
      row.append(...parts);
      r.rideHistory.append(row);
    }
    if (r.rideHistoryEmpty) r.rideHistoryEmpty.hidden = rows.length > 0;
    if (r.rideHistoryDelAllBtn) r.rideHistoryDelAllBtn.disabled = rows.length === 0;
  }

  // GPX 1.1 of one ride's route. Saved as a file (no network); a ride without a route only shows a status.
  _exportGpx(id) {
    const e = this._rides.find((r) => r.id === id);
    const track = loadTrack(storeOrNull(), id);
    if (!e || track.length < 2) { this._setStatus('status.noRoute', 'warn'); return; }
    this._saveFile(`ix7-ride-${new Date(e.startedAt).toISOString().replace(/[:.]/g, '-')}.gpx`, toGpx(`iX7 ride ${new Date(e.startedAt).toISOString()}`, track), 'application/gpx+xml');
  }

  _downloadRideCsv() {
    this.ride.stats.samples.length && localStorage.setItem?.('ix7.ride.samples', JSON.stringify(this.ride.stats.samples));
    const csv = this.ride.stats.toCsv();
    if (!csv || typeof document === 'undefined' || typeof Blob === 'undefined') { this._setStatus('status.noSamples', 'warn'); return; }
    this._saveFile(`ix7-ride-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`, csv);
  }

  _saveFile(name, text, type = 'text/csv') {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Acceleration indicator on the speedometer: an arc from the 10 mark (top) to the right in green while
  // accelerating, to the left in red while slowing down. Full deflection (120 deg = the whole half of the
  // speedometer arc) at 5 km/h per second: the peak acceleration of the 2026-12-19 ride was 5.1-5.3 km/h/s
  // (braking peaked at 12-15 km/h/s in a hard stop; that saturates).
  _renderAccel() {
    const arc = this._refs.accelArc;
    if (!arc) return;
    const a = -(this._decelKmhS || 0); // km/h per s, + = accelerating
    const frac = Math.max(-1, Math.min(1, a / ACC_FULL_KMH_S));
    if (Math.abs(frac) < 0.05) { arc.setAttribute?.('d', ''); return; }
    const R = 100; const phi = (Math.abs(frac) * 120 * Math.PI) / 180;
    const x = 160 + Math.sin(phi) * R * Math.sign(frac); const y = 140 - Math.cos(phi) * R;
    arc.setAttribute?.('d', `M 160 ${140 - R} A ${R} ${R} 0 0 ${frac > 0 ? 1 : 0} ${x.toFixed(2)} ${y.toFixed(2)}`);
    arc.setAttribute?.('stroke', frac > 0 ? '#19ff8c' : '#ff4d4d');
  }

  _renderRide() {
    const r = this._refs;
    const s = this.ride.stats.summary();
    const { f, speedLabel, distLabel } = this._unitInfo();
    const mmss = (ms) => { const m = Math.floor(ms / 60000); const sec = Math.floor((ms % 60000) / 1000); return `${m}:${String(sec).padStart(2, '0')}`; };
    const has = this.ride.stats.startedAt !== null || s.maxSpeedKmh > 0;
    if (r.rideDist) r.rideDist.textContent = has ? `${(s.distanceKm * (distLabel === 'mi' ? 0.621371 : 1)).toFixed(2)} ${distLabel}` : '—';
    if (r.rideTime) r.rideTime.textContent = has ? tr('ride.moving', { time: mmss(s.movingMs) }) : '—';
    if (r.rideMax) r.rideMax.textContent = has ? `${(s.maxSpeedKmh * f).toFixed(1)} ${speedLabel}` : '—';
    if (r.rideClimb) r.rideClimb.textContent = has ? `+${s.climbM} / −${s.descentM} m` : '—';
    if (r.rideAccel) r.rideAccel.textContent = has ? `${s.maxAccel} / ${s.maxDecel} m/s²` : '—';
    if (r.rideSmooth) r.rideSmooth.textContent = s.smoothness === null ? '—' : `${s.smoothness} / 100`;
    if (r.rideKicks) r.rideKicks.textContent = has ? tr('ride.kicks', { kicks: s.kicks, shifts: s.shiftKicks }) : '—';
    if (r.rideJerk) r.rideJerk.textContent = s.fwdRms === null ? '—' : `${s.fwdRms} / ${s.vertRms} m/s³`;
  }

  _closeSettings() {
    const r = this._refs;
    if (!r.settingsView || r.settingsView.hidden) return;
    r.settingsView.hidden = true;
    const isActive = this.demoMode || !!(this.ble && this.ble.connected);
    if (r.mainView) r.mainView.hidden = !isActive;
    if (r.connectView) r.connectView.hidden = isActive;
    this._syncViewport();
  }

  // System Back: Settings -> main screen; main screen -> ask before leaving the app.
  // History: [root] [app]; Settings adds [settings] on top.
  _toast(msg) {
    const el = this._refs && this._refs.toast;
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { el.hidden = true; }, 2000);
    this._toastTimer.unref?.();
  }

  _wireHistory() {
    if (typeof history === 'undefined' || typeof window === 'undefined' || !window.addEventListener) return;
    try {
      history.replaceState({ ix7: 'root' }, '');
      history.pushState({ ix7: 'app' }, '');
    } catch { return; }
    window.addEventListener('popstate', (e) => {
      const kind = e.state && e.state.ix7;
      const r = this._refs;
      if (kind === 'root') {
        // Double Back to exit. A confirm() dialog could not leave the app (nothing before the first
        // history entry) and re-prompted on quick repeats.
        const now = Date.now();
        if (now < (this._exitArmedUntil || 0)) {
          this._exitArmedUntil = 0;
          try { window.close(); } catch { /* not allowed */ }
          this._toast(tr('toast.backOnce'));
          return; // stay on the root entry: the next Back leaves the app
        }
        this._exitArmedUntil = now + 2000;
        this._toast(tr('toast.back'));
        history.pushState({ ix7: 'app' }, '');
      } else if (r.settingsView && !r.settingsView.hidden) {
        this._closeSettings();
      }
    });
  }

  // The visible height is sometimes stale after start / view switches in the installed app
  // (100dvh too tall, bottom buttons cut off until a rotation). Pin it to the real inner height.
  _syncViewport() {
    if (typeof document === 'undefined' || !document.documentElement || typeof window === 'undefined') return;
    const apply = () => {
      const h = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
      if (h > 0) document.documentElement.style.setProperty('--appH', `${Math.round(h)}px`);
    };
    apply();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(apply);
    setTimeout(apply, 300);
  }

  _wireViewport() {
    if (typeof window === 'undefined' || !window.addEventListener) return;
    const sync = () => this._syncViewport();
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', sync);
    window.addEventListener('pageshow', sync);
    window.addEventListener('focus', sync);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', sync);
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });
    }
    sync();
  }

  // Portrait: shrink the H-gate (zoom) when the gearbox card is shorter than the gate,
  // e.g. on phones whose screen is too short for the whole cockpit. Landscape uses CSS.
  _wireFit() {
    const g = this._refs.hGate;
    const row = g && g.parentElement;
    if (!row || typeof ResizeObserver === 'undefined' || typeof matchMedia !== 'function') return;
    const fit = () => {
      if (!matchMedia('(orientation: portrait)').matches) { g.style.zoom = ''; return; }
      const scale = Math.max(0.5, Math.min(1, row.clientHeight / GATE_H));
      g.style.zoom = scale < 1 ? scale.toFixed(3) : '';
    };
    new ResizeObserver(fit).observe(row);
    window.addEventListener('orientationchange', fit);
    fit();
  }

  // Called by tools/load-testplan.mjs over adb. Throws when the plan is not valid.
  loadTestPlan(plan) {
    this.plan = storePlan(plan);
    debugLog.log('plan', `loaded: ${this.plan.name}, ${this.plan.steps.length} steps`);
    this._renderPlan();
  }

  // Counts only real rides, and only with the debug log on: a test without a log is of no use.
  _feedPlan(t) {
    if (!this.plan || this.demoMode || !debugLog.enabled) return;
    const hits = this.plan.feed({
      t: Date.now(), speed: t.speed, gear: t.speedMode + 1, drive: t.twoWheelDrive ? '2wd' : '1wd',
      mode: this.gearbox.mode === 'Open' ? 'auto' : 'manual', cruising: !!t.cruisingStatus, brake: !!t.brake, unit: t.unit, ebrake: t.ebrake,
      soonDown: this.gearbox.soonDown,
    });
    if (!hits.length) return;
    saveDone(this.plan);
    for (const i of hits) {
      const s = this.plan.steps[i];
      debugLog.log('plan', `step ${i + 1}: ${this.plan.done[i]}/${s.count} ${s.text}`);
      if (this.plan.done[i] <= s.count) this._toast(`${tr('plan.step', { i: i + 1, done: this.plan.done[i], count: s.count })}${this.plan.done[i] === s.count ? ' ✓' : ''}`);
    }
    this._renderPlan();
  }

  _showPlan(on) {
    const r = this._refs;
    if (!r.planPanel) return;
    r.planPanel.hidden = !on;
    r.planBtn?.setAttribute?.('aria-expanded', String(on));
    if (on) this._renderPlan();
  }

  _renderPlan() {
    const r = this._refs;
    const p = this.plan;
    if (r.planBtn) r.planBtn.textContent = p ? tr('plan.btn', { done: p.finished, total: p.steps.length }) : tr('nav.plan');
    if (!r.planPanel || r.planPanel.hidden || typeof document === 'undefined') return;
    r.planName.textContent = p ? p.name : tr('plan.none');
    r.planResetBtn.hidden = !p;
    r.planList.replaceChildren(...(p ? p.steps : []).map((s, i) => {
      const ok = p.done[i] >= s.count;
      const li = document.createElement('li');
      const text = document.createElement('span');
      const n = document.createElement('b');
      li.className = ok ? 'done' : '';
      text.textContent = `${i + 1}. ${s.text}`;
      n.textContent = `${ok ? '✓ ' : ''}${Math.min(p.done[i], s.count)}/${s.count}`;
      li.append(text, n);
      return li;
    }));
  }

  // Marker in the debug log. It is saved at the tap; the text is optional, because the rider may not be able to type.
  _addMarker() {
    this._closeMarker();
    const r = this._refs;
    const t = this._lastTelemetry;
    const x = this._lastExtended;
    this._markN = debugLog.lines.filter((l) => l.includes(' [mark] marker ')).length + 1;
    debugLog.log('mark', `marker ${this._markN}`, {
      ...(t ? { speed: t.speed, gps: this._gpsKmh(), mode: t.speedMode, drive: t.twoWheelDrive ? '2wd' : '1wd', cruising: !!t.cruisingStatus } : {}),
      ...(x ? { W: x.power, A: x.current } : {}),
      gearboxMode: this.gearbox.mode,
    });
    if (r.markLabel) r.markLabel.textContent = tr('marker.saved', { n: this._markN });
    r.markText.value = '';
    r.markForm.hidden = false;
    this._markTimer = setTimeout(() => this._closeMarker(), MARK_TEXT_MS);
    this._markTimer.unref?.();
  }

  _closeMarker() {
    clearTimeout(this._markTimer);
    if (this._markN == null) return;
    const n = this._markN;
    this._markN = null; // first: hiding a focused field can fire blur again
    const text = (this._refs.markText.value || '').trim();
    if (text) debugLog.log('mark', `text for marker ${n}: ${text}`);
    this._refs.markForm.hidden = true;
  }

  // Debug log card in Settings + page lifecycle events that often explain BLE drops.
  _wireDebug() {
    const r = this._refs;
    const sync = () => {
      if (r.debugToggleBtn) {
        r.debugToggleBtn.textContent = tr(debugLog.enabled ? 'toggle.debug.on' : 'toggle.debug.off');
        r.debugToggleBtn.setAttribute?.('aria-pressed', String(debugLog.enabled));
        r.debugToggleBtn.classList?.toggle('active', debugLog.enabled);
      }
      if (r.markBtn) r.markBtn.hidden = !debugLog.enabled;
      if (r.planBtn && r.planBtn.hidden !== !debugLog.enabled) { r.planBtn.hidden = !debugLog.enabled; if (r.planBtn.hidden) this._showPlan(false); }
      if (r.debugInfo) r.debugInfo.textContent = debugLog.lines.length === 1 ? tr('debug.kept.one') : tr('debug.kept', { n: debugLog.lines.length });
    };
    if (r.debugToggleBtn) r.debugToggleBtn.addEventListener('click', () => debugLog.setEnabled(!debugLog.enabled));
    if (r.debugDownloadBtn) r.debugDownloadBtn.addEventListener('click', () => debugLog.download());
    if (r.debugClearBtn) r.debugClearBtn.addEventListener('click', () => debugLog.clear());
    this.plan = loadPlan();
    if (r.planBtn && r.planPanel) {
      r.planBtn.addEventListener('click', () => this._showPlan(r.planPanel.hidden));
      r.planCloseBtn?.addEventListener('click', () => this._showPlan(false));
      r.planResetBtn?.addEventListener('click', () => {
        if (this.plan && window.confirm(tr('plan.confirmReset'))) this.loadTestPlan({ name: this.plan.name, steps: this.plan.steps });
      });
      this._renderPlan();
    }
    if (r.markBtn && r.markForm && r.markText) {
      r.markBtn.addEventListener('click', () => this._addMarker());
      r.markText.addEventListener('focus', () => clearTimeout(this._markTimer));
      r.markText.addEventListener('blur', () => this._closeMarker()); // keyboard closed or tapped elsewhere: keep the text
      r.markForm.addEventListener('submit', (e) => { e.preventDefault(); this._closeMarker(); });
    }
    if (r.autoLightBtn) {
      const syncAutoLight = () => {
        const on = autoLightEnabled();
        r.autoLightBtn.textContent = tr(on ? 'toggle.autoLight.on' : 'toggle.autoLight.off');
        r.autoLightBtn.setAttribute?.('aria-pressed', String(on));
        r.autoLightBtn.classList?.toggle('active', on);
      };
      r.autoLightBtn.addEventListener('click', () => {
        setAutoLightEnabled(!autoLightEnabled());
        debugLog.log('ui', `auto light after sunset ${autoLightEnabled() ? 'on' : 'off'}`);
        syncAutoLight();
      });
      syncAutoLight();
    }

    if (r.soonDownBtn) {
      const syncSoonDown = () => {
        const on = loadPrefs().soonDown === true;
        this.gearbox.soonDown = on;
        if (this.simulator?.gearbox) this.simulator.gearbox.soonDown = on;
        r.soonDownBtn.textContent = tr(on ? 'toggle.soonDown.on' : 'toggle.soonDown.off');
        r.soonDownBtn.setAttribute?.('aria-pressed', String(on));
        r.soonDownBtn.classList?.toggle('active', on);
      };
      r.soonDownBtn.addEventListener('click', () => {
        savePrefs({ soonDown: loadPrefs().soonDown !== true });
        syncSoonDown();
        debugLog.log('ui', `sooner downshift ${this.gearbox.soonDown ? 'on' : 'off'}`);
      });
      syncSoonDown();
    }

    if (r.restoreStateBtn) {
      const syncRestore = () => {
        const on = restoreEnabled();
        r.restoreStateBtn.textContent = tr(on ? 'toggle.restore.on' : 'toggle.restore.off');
        r.restoreStateBtn.setAttribute?.('aria-pressed', String(on));
        r.restoreStateBtn.classList?.toggle('active', on);
      };
      r.restoreStateBtn.addEventListener('click', () => {
        setRestoreEnabled(!restoreEnabled());
        syncRestore();
        debugLog.log('ui', `restore last state ${restoreEnabled() ? 'on' : 'off'}`);
      });
      syncRestore();
    }
    debugLog.onChange(sync);
    sync();
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => {
        debugLog.log('page', `visibility ${document.visibilityState}`, { wakeLock: wakeLock.active });
        if (document.visibilityState === 'hidden') debugLog.flush();
        else this._onVisible();
      });
    }
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', () => debugLog.log('page', 'online'));
      window.addEventListener('offline', () => debugLog.log('page', 'offline'));
      window.addEventListener('pagehide', () => debugLog.flush());
      window.addEventListener('error', (e) => debugLog.log('page', 'js error', `${e.message} @${e.filename}:${e.lineno}`));
      window.addEventListener('unhandledrejection', (e) => debugLog.log('page', 'unhandled rejection', String(e.reason)));
    }
    debugLog.log('page', 'app start', { demo: this.demoMode });
  }

  async _toggleConnection() {
    if (this.demoMode || !this.ble) return;
    if (this._connectBusy) {
      // second tap while connecting = cancel (the system dialog / GATT connect can hang)
      debugLog.log('ui', 'connect tapped while connecting: cancel');
      this.ble.cancelConnect?.();
      this._setStatus('status.connCancelled', '');
      return;
    }
    try {
      if (!this.ble.connected) {
        this._connectBusy = true;
        this._setStatus('status.connecting', 'warn');
        this._setConnectingUI(true);
        this.ble.onConnectProgress = (n) => { if (n > 1) this._setStatus('status.connectingTry', 'warn', { n }); };
        const device = await this.ble.scan();
        await this.ble.connect(device);
        this._startBleTelemetry();
        // Handshake: 0x41 [0], 0x30 [1], and query 0x62 speed limit bounds
        const initCmds = [...controls.hello()];
        Promise.allSettled(
          initCmds.map((c) => this.ble.write(c.cmd, c.type, c.payload)),
        ).catch(() => {});
      } else {
        this._stopBleTelemetry();
        await this.ble.disconnect();
        this.connected = false;
        this.gearbox.setConnectionState(false);
        this.gearbox.setWakeLock(false);
        this._setStatus('status.offline', '');
      }
    } catch (err) {
      if (!this.ble.intentionalDisconnect) this._setStatus('status.bleError', 'error', { err: err.message });
    } finally {
      this._connectBusy = false;
      this._setConnectingUI(false);
    }
    this._updateModeUI();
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
      } else if (ctl.cmd === controls.OP.LIGHT) {
        this.simulator.setLights(ctl.payload[1] > 0);
        this.headlightOn = ctl.payload[1] > 0;
      } else if (ctl.cmd === controls.OP.LOCK) {
        this.simulator.setLocked(ctl.payload[0] === 0x02);
        this.locked = ctl.payload[0] === 0x02;
      }
      return;
    }
    if (!this.ble || !this.ble.connected) {
      this._setStatus('status.notConnected', 'warn');
      return false;
    }
    try {
      await this.ble.write(ctl.cmd, ctl.type, ctl.payload);
      return true;
    } catch (err) {
      debugLog.log('ui', `write failed cmd=0x${ctl.cmd.toString(16)}`, err.message);
      if (err.message === 'confirmation timeout') return false; // frequent on a busy link; gear writes are re-sent by the resync above
      this._setStatus('status.writeFailed', 'error', { err: err.message });
      return false;
    }
  }
}
