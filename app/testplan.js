// Test plan for a ride: counts finished tests from the telemetry. The plan is JSON, loaded over adb with
// tools/load-testplan.mjs and kept in localStorage. Format: see README.
//
// Step types:
//  pull        speed rises from <= `from` to >= `to` km/h without a break
//  coast       speed falls from >= `from` to <= `to` km/h without the brake
//  cruise-end  active cruise control ends; `by`: 'gear' (the scooter's gear button: drop to gear 1), 'unit', 'drive', 'brake'
// Conditions for every type (optional): drive '1wd'|'2wd', mode 'auto'|'manual', gear 1-4, ebrake 0-3,
// downWait 1.5|2.5 (seconds; the switch "Longer downshift wait").

const PLAN_KEY = 'ix7.testplan';
const DONE_KEY = 'ix7.testplan.done';
const DIP_KMH = 0.5;          // a pull may dip this much (sensor noise)
const GAP_MS = 2000;          // telemetry gap: the run is not valid
const CAUSE_WINDOW_MS = 1500; // the cause of a cruise end shows up to this long before or after it

const ONE_OF = {
  type: ['pull', 'coast', 'cruise-end'], by: ['gear', 'unit', 'drive', 'brake'],
  drive: ['1wd', '2wd'], mode: ['auto', 'manual'], gear: [1, 2, 3, 4], ebrake: [0, 1, 2, 3], downWait: [1.5, 2.5],
};
const NUMBERS = ['from', 'to', 'maxSeconds', 'minSpeed', 'maxSpeed'];

// Returns the plan, or throws an Error that names the problem.
export function checkPlan(plan) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.steps) || !plan.steps.length) throw new Error('plan needs a list "steps"');
  plan.steps.forEach((s, i) => {
    const bad = (why) => { throw new Error(`step ${i + 1}: ${why}`); };
    if (!s || typeof s.text !== 'string' || !s.text) bad('"text" is missing');
    if (!s.type) bad('"type" is missing');
    for (const k of Object.keys(s)) if (!['text', 'count', ...Object.keys(ONE_OF), ...NUMBERS].includes(k)) bad(`unknown field "${k}"`);
    for (const [k, ok] of Object.entries(ONE_OF)) if (s[k] !== undefined && !ok.includes(s[k])) bad(`"${k}" must be one of ${ok.join(', ')}`);
    for (const k of NUMBERS) if (s[k] !== undefined && !Number.isFinite(s[k])) bad(`"${k}" must be a number`);
    if (!Number.isInteger(s.count) || s.count < 1) bad('"count" must be 1 or more');
    if (s.type === 'pull' && !(s.from < s.to)) bad('a pull needs "from" lower than "to"');
    if (s.type === 'coast' && !(s.from > s.to)) bad('a coast needs "from" higher than "to"');
  });
  return plan;
}

export class TestPlan {
  constructor(plan, done = []) {
    this.name = typeof plan.name === 'string' ? plan.name : 'Test plan';
    this.steps = plan.steps;
    this.done = plan.steps.map((_, i) => (Number.isInteger(done[i]) ? done[i] : 0));
    this._run = plan.steps.map(() => null); // pull/coast in progress: { t, peak }
    this._recent = [];                      // samples of the last CAUSE_WINDOW_MS
    this._end = null;                       // cruise end waiting for its cause
  }

  get finished() { return this.steps.filter((s, i) => this.done[i] >= s.count).length; }

  // One telemetry sample: { t (ms), speed (km/h), gear (1-4), drive, mode, cruising, brake, unit, ebrake }.
  // Returns the indexes of the steps that were completed once more.
  feed(x) {
    const last = this._recent[this._recent.length - 1];
    if (last && x.t - last.t > GAP_MS) { this._recent = []; this._end = null; this._run.fill(null); }
    const hits = [];
    this.steps.forEach((s, i) => { if (s.type !== 'cruise-end' && this._feedRun(s, i, x)) hits.push(i); });
    const end = this._feedCruise(x);
    if (end) this.steps.forEach((s, i) => { if (s.type === 'cruise-end' && this._cruiseMatches(s, end)) hits.push(i); });
    for (const i of hits) this.done[i]++;
    return hits;
  }

  _conditions(s, x) {
    return ['drive', 'mode', 'gear', 'ebrake', 'downWait'].every((k) => s[k] === undefined || s[k] === x[k]);
  }

  _feedRun(s, i, x) {
    if (x.brake || (x.cruising && s.type === 'coast') || !this._conditions(s, x)) { this._run[i] = null; return false; }
    const dir = s.type === 'pull' ? 1 : -1; // a coast is a pull with the sign turned
    const v = dir * x.speed;
    // The clock starts at the last sample at `from`. A pull must not start with cruise active; the scooter also sets
    // that bit about 6 s into a long pull while the speed still rises, so it does not end a run.
    if (v <= dir * s.from) { this._run[i] = x.cruising ? null : { t: x.t, peak: v }; return false; }
    const run = this._run[i];
    if (!run) return false;
    if (v < run.peak - DIP_KMH) { this._run[i] = null; return false; }
    run.peak = Math.max(run.peak, v);
    if (v < dir * s.to) return false;
    this._run[i] = null;
    return s.maxSeconds === undefined || x.t - run.t <= s.maxSeconds * 1000;
  }

  // Returns { before, by } when the cause window of a cruise end is over.
  _feedCruise(x) {
    const last = this._recent[this._recent.length - 1];
    if (!this._end && last && last.cruising && !x.cruising) this._end = { t: x.t, before: this._recent[0], seen: [...this._recent] };
    this._recent.push(x);
    while (x.t - this._recent[0].t > CAUSE_WINDOW_MS) this._recent.shift();
    const e = this._end;
    if (!e) return null;
    e.seen.push(x);
    if (x.t - e.t < CAUSE_WINDOW_MS) return null;
    this._end = null;
    const b = e.before;
    const by = e.seen.some((y) => y.brake) ? 'brake'
      : e.seen.some((y) => y.drive !== b.drive) ? 'drive' // a double press of the unit button: check before unit
        : e.seen.some((y) => y.unit !== b.unit) ? 'unit'
          : b.gear > 1 && e.seen.some((y) => y.gear === 1) ? 'gear' : null;
    return { before: b, by };
  }

  _cruiseMatches(s, { before, by }) {
    return this._conditions(s, before) && (s.by === undefined || s.by === by)
      && (s.minSpeed === undefined || before.speed >= s.minSpeed) && (s.maxSpeed === undefined || before.speed <= s.maxSpeed);
  }
}

// Stored plan with its counts, or null.
export function loadPlan(s = globalThis.localStorage) {
  try {
    const plan = checkPlan(JSON.parse(s.getItem(PLAN_KEY)));
    let done; try { done = JSON.parse(s.getItem(DONE_KEY)); } catch { /* start at 0 */ }
    return new TestPlan(plan, Array.isArray(done) ? done : []);
  } catch { return null; }
}

// Stores a new plan with all counts at 0. Throws when the plan is not valid.
export function storePlan(plan, s = globalThis.localStorage) {
  checkPlan(plan);
  s.setItem(PLAN_KEY, JSON.stringify(plan));
  s.removeItem(DONE_KEY);
  return new TestPlan(plan);
}

export function saveDone(tracker, s = globalThis.localStorage) {
  try { s.setItem(DONE_KEY, JSON.stringify(tracker.done)); } catch { /* storage full or blocked */ }
}
