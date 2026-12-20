import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sunTimes, isDark, darkPeriodKey, addDays, solarDayKey } from '../app/sun.js';

const BERLIN = [52.52, 13.405];
const MIN = 60000;
// Published almanac values for Berlin, 2025 (timeanddate.com, local time): 21 June CEST, 21 Dec CET.
const PUBLISHED = [
  ['2025-06-21', Date.UTC(2025, 5, 21, 2, 43), Date.UTC(2025, 5, 21, 19, 33)], // 04:43 / 21:33 CEST
  ['2025-12-21', Date.UTC(2025, 11, 21, 7, 15), Date.UTC(2025, 11, 21, 14, 54)], // 08:15 / 15:54 CET
];

test('sunrise and sunset match published Berlin values within 4 minutes', () => {
  for (const [day, rise, set] of PUBLISHED) {
    const t = sunTimes(...BERLIN, day);
    assert.ok(Math.abs(t.rise - rise) <= 4 * MIN, `${day} sunrise ${new Date(t.rise).toISOString()}`);
    assert.ok(Math.abs(t.set - set) <= 4 * MIN, `${day} sunset ${new Date(t.set).toISOString()}`);
  }
});

test('polar day and polar night: no events, classified', () => {
  assert.equal(sunTimes(69.65, 18.96, '2025-06-21').polar, 'day');
  assert.equal(sunTimes(69.65, 18.96, '2025-12-21').polar, 'night');
  assert.equal(isDark(Date.UTC(2025, 11, 21, 12), 69.65, 18.96), true, 'polar night is dark all day');
  assert.equal(isDark(Date.UTC(2025, 5, 21, 0), 69.65, 18.96), false, 'polar day is never dark');
});

test('dark covers the evening and the early morning before sunrise, one key for both', () => {
  const { rise, set } = sunTimes(...BERLIN, '2025-06-21');
  assert.equal(isDark(set + MIN, ...BERLIN), true, 'just after sunset');
  assert.equal(isDark(rise - MIN, ...BERLIN), true, 'just before sunrise (same night)');
  assert.equal(isDark(rise + MIN, ...BERLIN), false, 'just after sunrise');
  assert.equal(isDark(set - MIN, ...BERLIN), false, 'just before sunset');
  // The night that begins on 21 June is keyed to 21 June, also after midnight.
  assert.equal(darkPeriodKey(set + MIN, ...BERLIN), '2025-06-21');
  assert.equal(darkPeriodKey(rise - MIN, ...BERLIN), '2025-06-20', 'before sunrise: the evening of the day before');
  assert.equal(darkPeriodKey(rise + MIN, ...BERLIN), '2025-06-21', 'daytime: the coming evening');
});

test('results do not depend on the device time zone (solar day at the longitude)', () => {
  const { set } = sunTimes(...BERLIN, '2025-06-21');
  assert.equal(isDark(set + MIN, ...BERLIN), true);
  assert.equal(solarDayKey(set, BERLIN[1]), '2025-06-21');
});

test('addDays crosses month and year boundaries', () => {
  assert.equal(addDays('2025-03-01', -1), '2025-02-28');
  assert.equal(addDays('2025-12-31', 1), '2026-01-01');
});
