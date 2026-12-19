import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateRange, makeConsumption, tempFactor, plausibleAmbient } from '../app/range.js';

test('estimateRange: defaults before 1 km, measured Wh/km after (iX4 formula, 720 Wh x 0.9)', () => {
  const d = estimateRange({ soc: 100, gear: 3 });
  assert.equal(d.known, false);
  assert.ok(Math.abs(d.mid - 648 / 24) < 1e-9);
  assert.ok(Math.abs(d.hi / d.mid - 1.12) < 1e-9);
  const m = estimateRange({ soc: 87, whKm: 17.5, measuredKm: 1 });
  assert.equal(m.known, true);
  assert.ok(Math.abs(m.mid - (0.87 * 648) / 17.5) < 1e-9); // 32.2 km, as in the iX4 tests
  assert.equal(estimateRange({ soc: null }), null);
});

test('makeConsumption: averages power over distance, skips standstill and gaps, regen counts as 0', () => {
  const c = makeConsumption();
  for (let i = 0; i < 3600; i++) c.add(500, 20, 1); // 1 h at 20 km/h, 500 W -> 25 Wh/km
  assert.ok(Math.abs(c.whKm() - 25) < 0.5, String(c.whKm()));
  const before = { ...c.s };
  c.add(500, 1, 1); c.add(500, 20, 5); c.add(500, 20, 0);
  assert.deepEqual(c.s, before);
  const r = makeConsumption(); r.add(-300, 20, 1);
  assert.equal(r.s.wh, 0);
});

test('temperature curve (iX4 values) and plausibility of the motor reading', () => {
  assert.equal(tempFactor(20), 1);
  assert.equal(tempFactor(0), 0.85);
  assert.ok(Math.abs(tempFactor(5) - 0.9) < 1e-9);
  assert.equal(tempFactor(-40), 0.55);
  assert.equal(tempFactor(undefined), 1);
  assert.equal(plausibleAmbient(9), true);
  assert.equal(plausibleAmbient(31), false);
  assert.equal(plausibleAmbient(undefined), false);
  const cold = estimateRange({ soc: 100, gear: 3, temp: 0 });
  const mild = estimateRange({ soc: 100, gear: 3, temp: 20 });
  assert.ok(Math.abs(cold.mid / mild.mid - 0.85) < 1e-9);
});

test('learned Wh/km is used from 1 km, not before', () => {
  assert.equal(estimateRange({ soc: 50, whKm: 20, measuredKm: 0.9 }).known, false);
  assert.equal(estimateRange({ soc: 50, whKm: 20, measuredKm: 1 }).known, true);
});
