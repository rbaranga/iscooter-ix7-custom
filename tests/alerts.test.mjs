import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ParkGuard } from '../app/alerts.js';

const shake = (g, t0) => { g.addMotion(3, t0); g.addMotion(3, t0 + 20); g.addMotion(3, t0 + 40); };

test('ParkGuard never arms by itself: shaking while unlocked does nothing', () => {
  const hits = [];
  const g = new ParkGuard({ onTrigger: (e) => hits.push(e) });
  g.setEnabled(true);
  for (let t = 0; t < 60000; t += 100) g.addMotion(0.05, t);
  shake(g, 60000);
  assert.equal(g.armed, false);
  assert.equal(hits.length, 0);
});

test('ParkGuard: armed only while the scooter is locked and the guard is on', () => {
  const hits = [];
  const g = new ParkGuard({ onTrigger: (e) => hits.push(e) });
  g.setEnabled(true);
  g.setLocked(true, 0);
  shake(g, 1000);                       // within the 3 s settle time: ignored
  assert.equal(hits.length, 0);
  g.addMotion(0.1, 3500);               // armed now
  assert.equal(g.armed, true);
  g.addMotion(3, 4000); g.addMotion(3, 4020);
  assert.equal(hits.length, 0, 'needs 3 samples in a row');
  g.addMotion(3, 4040);
  assert.equal(hits.length, 1);
  shake(g, 5000);
  assert.equal(hits.length, 1, 'cooldown');
  g.setLocked(false, 30000);            // unlocked: disarmed
  shake(g, 31000);
  assert.equal(hits.length, 1);
});

test('ParkGuard: scooter speed while locked triggers; guard off or unlocked does not', () => {
  const hits = [];
  const g = new ParkGuard({ onTrigger: (e) => hits.push(e) });
  g.setLocked(true, 0);
  g.setSpeed(4, 5000);
  assert.equal(hits.length, 0, 'guard switched off');
  g.setEnabled(true);
  g.setLocked(false, 6000); g.setLocked(true, 6000);
  g.setSpeed(4, 10000);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].speed, 4);
});

test('ParkGuard: single bumps do not trigger', () => {
  const hits = [];
  const g = new ParkGuard({ onTrigger: (e) => hits.push(e) });
  g.setEnabled(true); g.setLocked(true, 0);
  g.addMotion(0.1, 4000); g.addMotion(3, 4100); g.addMotion(0.1, 4200); g.addMotion(3, 4300); g.addMotion(0.1, 4400);
  assert.equal(hits.length, 0);
});
