import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { TestPlan, checkPlan, loadPlan, storePlan, saveDone } from '../app/testplan.js';

const base = { speed: 0, gear: 4, drive: '2wd', mode: 'manual', cruising: false, brake: false, unit: 0, ebrake: 1 };
// Feeds samples 700 ms apart and returns the counts.
function run(steps, samples) {
  const p = new TestPlan({ steps });
  samples.forEach((x, i) => p.feed({ ...base, t: i * 700, ...x }));
  return p.done;
}
const v = (...speeds) => speeds.map((speed) => ({ speed }));
const pull = { text: 'a', type: 'pull', from: 5, to: 18, drive: '2wd', mode: 'manual', gear: 4, count: 3 };

test('pull: counts each complete run once', () => {
  assert.deepEqual(run([pull], v(0, 3, 4.9, 12, 17, 19, 20, 20, 10, 4, 12, 18)), [2]);
  assert.deepEqual(run([pull], v(6, 12, 19)), [0], 'started too fast');
  assert.deepEqual(run([pull], v(4, 12, 9, 15, 19)), [0], 'throttle released in between');
  assert.deepEqual(run([pull], v(4, 12, 11.7, 19)), [1], 'sensor noise');
});

test('pull: wrong gear, drive, mode, brake or a telemetry gap does not count', () => {
  for (const wrong of [{ gear: 3 }, { drive: '1wd' }, { mode: 'auto' }, { brake: true }]) {
    assert.deepEqual(run([pull], [{ speed: 4 }, { speed: 10, ...wrong }, { speed: 19 }]), [0], JSON.stringify(wrong));
  }
  assert.deepEqual(run([pull], [{ speed: 4, t: 0 }, { speed: 10, t: 700 }, { speed: 19, t: 4000 }]), [0]);
});

test('pull: cruise refuses a pull only at its start; the scooter sets the bit during a long pull', () => {
  const c = (speed) => ({ speed, cruising: true });
  assert.deepEqual(run([pull], [c(4), c(10), c(19)]), [0], 'cruise at the start');
  assert.deepEqual(run([pull], [{ speed: 4 }, { speed: 10 }, c(14), c(19)]), [1], 'cruise bit on during the pull');
});

test('pull: maxSeconds counts from the last sample at the start speed', () => {
  const s = { ...pull, maxSeconds: 2 };
  assert.deepEqual(run([s], v(4, 4, 4, 4, 10, 19)), [1]);
  assert.deepEqual(run([s], v(4, 8, 12, 15, 19)), [0]);
});

test('coast: falls without the brake', () => {
  const s = { text: 'c', type: 'coast', from: 18, to: 6, ebrake: 1, count: 1 };
  assert.deepEqual(run([s], v(20, 19, 15, 10, 5)), [1]);
  assert.deepEqual(run([s], v(20, 19, 15, 17, 5)), [0]);
});

test('cruise-end: finds the cause', () => {
  const steps = ['gear', 'unit', 'drive', 'brake'].map((by) => ({ text: by, type: 'cruise-end', by, count: 1 }));
  const cc = { speed: 20, cruising: true };
  const off = { speed: 19, cruising: false };
  const end = (...x) => run(steps, [cc, cc, ...x, off, off, off, off]);
  assert.deepEqual(end({ speed: 6, gear: 1 }), [1, 0, 0, 0]);
  assert.deepEqual(end({ speed: 6, gear: 1, cruising: true }, { ...off, gear: 4 }), [1, 0, 0, 0], 'gear drops one frame before cruise ends');
  assert.deepEqual(end({ ...off, unit: 1 }), [0, 1, 0, 0]);
  assert.deepEqual(end({ ...cc, unit: 1 }, { ...off, drive: '1wd' }), [0, 0, 1, 0], 'double press');
  assert.deepEqual(end({ ...off, brake: true }), [0, 0, 0, 1]);
  assert.deepEqual(end({ ...off, gear: 3 }), [0, 0, 0, 0], 'gear 3 selected in the app: not the gear button');
  assert.deepEqual(end(off), [0, 0, 0, 0], 'cause not known');
});

test('cruise-end: speed and mode are those before the end', () => {
  const s = { text: 'x', type: 'cruise-end', by: 'gear', mode: 'auto', minSpeed: 15, count: 1 };
  const end = (speed, mode) => run([s], [{ speed, mode, cruising: true }, { speed: 6, gear: 1, mode }, { speed: 6, gear: 1, mode }, { speed: 6, gear: 1, mode }, { speed: 6, gear: 1, mode }]);
  assert.deepEqual(end(20, 'auto'), [1]);
  assert.deepEqual(end(10, 'auto'), [0]);
  assert.deepEqual(end(20, 'manual'), [0]);
});

test('plan storage: counts survive a restart, a new plan starts at 0, a bad plan is refused', () => {
  const m = new Map();
  const s = { getItem: (k) => m.get(k) ?? null, setItem: (k, x) => m.set(k, x), removeItem: (k) => m.delete(k) };
  assert.equal(loadPlan(s), null);
  const p = storePlan({ name: 'n', steps: [pull] }, s);
  p.done[0] = 2; saveDone(p, s);
  assert.deepEqual(loadPlan(s).done, [2]);
  assert.throws(() => storePlan({ steps: [{ ...pull, gear: 5 }] }, s), /step 1: "gear"/);
  assert.throws(() => storePlan({ steps: [{ ...pull, form: 5 }] }, s), /unknown field "form"/);
  assert.deepEqual(loadPlan(s).done, [2], 'the old plan stays');
  storePlan({ steps: [pull] }, s);
  assert.deepEqual(loadPlan(s).done, [0]);
});

test('the plans in testplans/ are valid', () => {
  const dir = new URL('../testplans/', import.meta.url);
  for (const f of readdirSync(dir)) checkPlan(JSON.parse(readFileSync(new URL(f, dir), 'utf8')));
});

test('soonDown: a step counts only with its position of the sooner downshift switch', () => {
  const s = (soonDown) => ({ text: 'c', type: 'coast', from: 17, to: 9, soonDown, count: 1 });
  const samples = v(18, 14, 8).map((x) => ({ ...x, soonDown: true }));
  assert.deepEqual(run([s(false), s(true)], samples), [0, 1]);
  assert.throws(() => checkPlan({ steps: [s(2)] }), /soonDown/);
});
