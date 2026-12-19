import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ParkGuard } from '../app/alerts.js';

function still(g, from, to) { for (let t = from; t <= to; t += 100) g.addMotion(0.05, t); }

test('ParkGuard: arms after 15 s of stillness, triggers on movement, then cools down', () => {
  const hits = [];
  const g = new ParkGuard({ onTrigger: (e) => hits.push(e) });
  g.setEnabled(true);
  still(g, 0, 14000);
  assert.equal(g.armed, false);
  still(g, 14100, 16000);
  assert.equal(g.armed, true);
  g.addMotion(3, 16100); g.addMotion(3, 16200);
  assert.equal(hits.length, 0, 'needs 3 samples in a row');
  g.addMotion(3, 16300);
  assert.equal(hits.length, 1);
  g.addMotion(3, 16400); g.addMotion(3, 16500); g.addMotion(3, 16600);
  assert.equal(hits.length, 1, 'cooldown');
});

test('ParkGuard: single bumps and a moving scooter do not trigger or arm', () => {
  const hits = [];
  const g = new ParkGuard({ onTrigger: (e) => hits.push(e) });
  g.setEnabled(true);
  still(g, 0, 16000);
  g.addMotion(3, 16100); g.addMotion(0.1, 16200); g.addMotion(3, 16300); g.addMotion(0.1, 16400);
  assert.equal(hits.length, 0);
  g.setSpeed(12);
  assert.equal(g.armed, false);
  still(g, 17000, 40000);
  assert.equal(g.armed, false, 'scooter moving: stays disarmed');
});

test('ParkGuard: disabled does nothing', () => {
  const g = new ParkGuard();
  still(g, 0, 30000);
  assert.equal(g.armed, false);
});
