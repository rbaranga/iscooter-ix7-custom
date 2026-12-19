// Range estimate, after Niz0m/iscooter-ix4-custom (MIT, app/calc.js): remaining Wh / Wh per km.
//   km = SoC% x 720 Wh x 0.90 usable / Wh per km      shown as +-7 % (measured) or +-12 % (default)
// Wh per km is a rolling average of power x time / distance from the scooter's own 0x21 readings,
// forgetting exponentially over ~10 km. It is used once 3 km are measured; before that a per-gear default.
// Not done (the iX4 app does it): temperature and tyre-pressure factors, because the app has no ambient
// temperature source. In the cold the real range is lower.

const BATT_WH = 48 * 15; // iX7 Pro DE: DC 48 V, 15 Ah (manual)
const USABLE = 0.9;      // BMS cut-off and voltage sag at the end of discharge
// Defaults per gear 0..3 before 3 km are measured; the first ride log gave 20-28 Wh/km at 6-20 km/h.
export const DEFAULT_WHKM = [14, 17, 21, 24];

export function estimateRange({ soc, whKm, measuredKm = 0, gear = 3 }) {
  if (soc == null) return null;
  const known = measuredKm >= 3 && whKm > 3;
  const wh = (soc / 100) * BATT_WH * USABLE;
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
