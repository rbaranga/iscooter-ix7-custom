// Range estimate, after Niz0m/iscooter-ix4-custom (MIT, app/calc.js): remaining Wh / Wh per km.
//   km = SoC% x 720 Wh x 0.90 usable / Wh per km      shown as +-7 % (measured) or +-12 % (default)
// Wh per km is a rolling average of power x time / distance from the scooter's own 0x21 readings,
// forgetting exponentially over ~10 km. It is used once 1 km is measured; before that a per-gear default.
// Temperature: capacity delivered by the cells, from the iX4 app's curve. The temperature is the motor
// temperature at connect time (a cold motor is close to the outside temperature). The tyre-pressure
// factor of the iX4 app is not ported (no pressure input).

const BATT_WH = 48 * 15; // iX7 Pro DE: DC 48 V, 15 Ah (manual)
const MIN_KM = 1;      // measured distance before the learned Wh/km replaces the default (iX4 app: 3)
const USABLE = 0.9;      // BMS cut-off and voltage sag at the end of discharge
// Defaults per gear 0..3 before 1 km is measured; the first ride log gave 20-28 Wh/km at 6-20 km/h.
export const DEFAULT_WHKM = [14, 17, 21, 24];

// Capacity vs temperature (NMC cells, ~0.5 C): ~100 % at 20-25 C, 85 % at 0 C, 71 % at -10 C, 55 % at -20 C.
const TEMP_CURVE = [[-20, 0.55], [-10, 0.71], [0, 0.85], [10, 0.95], [20, 1], [35, 1], [45, 0.97]];
export function tempFactor(t) {
  if (t == null || Number.isNaN(t)) return 1;
  const c = TEMP_CURVE;
  if (t <= c[0][0]) return c[0][1];
  for (let i = 1; i < c.length; i++) {
    if (t <= c[i][0]) {
      const [t0, f0] = c[i - 1]; const [t1, f1] = c[i];
      return f0 + ((f1 - f0) * (t - t0)) / (t1 - t0);
    }
  }
  return c.at(-1)[1];
}

// A motor reading is only taken as outside temperature when plausible: a warm motor says nothing.
export const AMBIENT_MIN_C = -30;
export const AMBIENT_MAX_C = 30;
export const plausibleAmbient = (t) => typeof t === 'number' && t >= AMBIENT_MIN_C && t <= AMBIENT_MAX_C;

export function estimateRange({ soc, whKm, measuredKm = 0, gear = 3, temp }) {
  if (soc == null) return null;
  const known = measuredKm >= MIN_KM && whKm > 3;
  const wh = (soc / 100) * BATT_WH * USABLE * tempFactor(temp);
  const mid = wh / (known ? whKm : (DEFAULT_WHKM[gear] ?? 21));
  const spread = known ? 0.07 : 0.12;
  return { lo: mid * (1 - spread), mid, hi: mid * (1 + spread), known };
}

// Rolling consumption. add(watts, kmh, dtSec): skip standstill and gaps; regen never counts (power >= 0).
export function makeConsumption(saved) {
  const s = { wh: 0, km: 0, ...saved };
  return {
    s,
    add(watts, kmh, dtSec) {
      if (kmh < 3 || dtSec <= 0 || dtSec > 2) return;
      const km = (kmh * dtSec) / 3600;
      const keep = Math.exp(-km / 10);
      s.wh = s.wh * keep + (Math.max(0, watts) * dtSec) / 3600;
      s.km = s.km * keep + km;
    },
    whKm: () => (s.km > 0.05 ? s.wh / s.km : null),
  };
}
