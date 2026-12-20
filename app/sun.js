// Sunrise, sunset and "is it dark" for the auto headlight (F10). Pure: no DOM, no storage.
// Solar position: NOAA general solar position equations (about a minute of error at mid latitudes).
// Event = solar centre at -0.833 deg (refraction and solar radius), the usual sunrise/sunset definition.
// All results are absolute instants (ms since epoch). A "day" is the solar day at the given longitude
// (UTC shifted by lon/15 h), so results do not depend on the device time zone.

const RAD = Math.PI / 180;
const DAY_MS = 86400000;
const UNIX_TO_JD = 2440587.5;
const COS_ZENITH = Math.cos(90.833 * RAD);

const pad = (n) => String(n).padStart(2, '0');

// Local calendar day of an instant, 'YYYY-MM-DD'.
export function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Solar day key ('YYYY-MM-DD') of an instant at longitude lon (degrees east).
export function solarDayKey(ms, lon) {
  const d = new Date(ms + lon * 240000); // 4 minutes per degree
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function addDays(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  const u = new Date(Date.UTC(y, m - 1, d + n));
  return `${u.getUTCFullYear()}-${pad(u.getUTCMonth() + 1)}-${pad(u.getUTCDate())}`;
}

// Declination (rad) and equation of time (minutes) at Julian day jd.
function solarPosition(jd) {
  const T = (jd - 2451545) / 36525;
  const L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360; // mean longitude, deg
  const M = (357.52911 + T * (35999.05029 - 0.0001537 * T)) * RAD; // mean anomaly
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C = Math.sin(M) * (1.914602 - T * (0.004817 + 0.000014 * T)) + Math.sin(2 * M) * (0.019993 - 0.000101 * T) + Math.sin(3 * M) * 0.000289;
  const omega = (125.04 - 1934.136 * T) * RAD;
  const lambda = (L0 + C - 0.00569 - 0.00478 * Math.sin(omega)) * RAD; // apparent longitude
  const obliq0 = (23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60) * RAD;
  const obliq = obliq0 + 0.00256 * Math.cos(omega) * RAD;
  const decl = Math.asin(Math.sin(obliq) * Math.sin(lambda));
  const y = Math.tan(obliq / 2) ** 2;
  const L2 = 2 * L0 * RAD;
  const eq = y * Math.sin(L2) - 2 * e * Math.sin(M) + 4 * e * y * Math.sin(M) * Math.cos(L2)
    - 0.5 * y * y * Math.sin(2 * L2) - 1.25 * e * e * Math.sin(2 * M);
  return { decl, eqMin: 4 * eq / RAD };
}

// One sunrise (rising=true) or sunset on the UTC day that starts at jd0.
// Returns { min } = minutes after that UTC midnight, or { polar: 'night' | 'day' } when the sun never rises / never sets.
function solarEvent(lat, lon, jd0, rising) {
  const latR = lat * RAD;
  let t = 720 - 4 * lon; // first guess: solar noon, minutes UTC
  let cosH = 0;
  for (let i = 0; i < 3; i++) {
    const { decl, eqMin } = solarPosition(jd0 + t / 1440);
    cosH = (COS_ZENITH - Math.sin(latR) * Math.sin(decl)) / (Math.cos(latR) * Math.cos(decl));
    if (cosH < -1 || cosH > 1) break;
    const H = Math.acos(cosH) / RAD;
    t = 720 - 4 * lon - eqMin + (rising ? -4 : 4) * H;
  }
  if (cosH > 1) return { polar: 'night' };
  if (cosH < -1) return { polar: 'day' };
  return { min: t };
}

// Sunrise and sunset whose solar day (at lon) is dateKey ('YYYY-MM-DD'). null where the event does not happen.
// polar: 'night' (sun below the horizon all day), 'day' (sun up all day) or null.
export function sunTimes(lat, lon, dateKey) {
  const [y, m, d] = dateKey.split('-').map(Number);
  let rise = null;
  let set = null;
  let polar = null;
  // The UTC day of an event can differ by one from the local day (east or west of Greenwich).
  for (const off of [0, -1, 1]) {
    const utcMidnight = Date.UTC(y, m - 1, d + off);
    const jd0 = utcMidnight / DAY_MS + UNIX_TO_JD;
    const r = solarEvent(lat, lon, jd0, true);
    const s = solarEvent(lat, lon, jd0, false);
    if (off === 0) polar = r.polar || s.polar || null;
    if (rise === null && r.min !== undefined) {
      const at = utcMidnight + r.min * 60000;
      if (solarDayKey(at, lon) === dateKey) rise = at;
    }
    if (set === null && s.min !== undefined) {
      const at = utcMidnight + s.min * 60000;
      if (solarDayKey(at, lon) === dateKey) set = at;
    }
  }
  return { rise, set, polar };
}

// True when the sun is below the horizon at nowMs: from sunset on the solar day to sunrise on the next day.
export function isDark(nowMs, lat, lon) {
  const { rise, set, polar } = sunTimes(lat, lon, solarDayKey(nowMs, lon));
  if (polar === 'night') return true;
  if (polar === 'day') return false;
  return (rise !== null && nowMs < rise) || (set !== null && nowMs >= set);
}

// Key ('YYYY-MM-DD') of the dark period that is current or next. Before sunrise it is the previous solar day's
// evening; from sunrise on it is today's evening. Used to mark a period as decided once.
export function darkPeriodKey(nowMs, lat, lon) {
  const today = solarDayKey(nowMs, lon);
  const { rise } = sunTimes(lat, lon, today);
  return rise !== null && nowMs < rise ? addDays(today, -1) : today;
}
