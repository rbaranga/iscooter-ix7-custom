import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Dashboard } from '../app/dashboard.js';
import { Simulator } from '../app/simulator.js';
import { Ble } from '../app/ble.js';
import { buildFrame } from '../app/crc.js';
import { wakeLock } from '../app/wake-lock.js';

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = join(here, '..');

function makeElement(id) {
  const listeners = new Map();
  const classes = new Set();
  const attrs = new Map();
  return {
    id,
    textContent: '',
    disabled: false,
    hidden: false,
    style: {},
    set className(v) {
      classes.clear();
      for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c);
    },
    get className() { return Array.from(classes).join(' '); },
    classList: {
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) classes.add(name);
        else classes.delete(name);
      },
      contains(name) { return classes.has(name); },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k); },
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(cb);
    },
    async dispatch(type, ev = {}) {
      for (const cb of listeners.get(type) || []) {
        await cb({ type, ...ev });
      }
    },
  };
}

function makeMockDomFromHtml() {
  const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const map = new Map();
  for (const id of ids) map.set(id, makeElement(id));
  map.get('infoPanel').hidden = true;
  return {
    ids,
    map,
    doc: {
      querySelector(sel) {
        return sel.startsWith('#') ? map.get(sel.slice(1)) || null : null;
      },
      getElementById(id) {
        return map.get(id) || null;
      },
    },
  };
}

function makeBleTransport() {
  const writes = [];
  const listeners = [];
  const char61 = {
    async startNotifications() { },
    addEventListener(_, cb) { listeners.push(cb); },
    removeEventListener(_, cb) {
      const i = listeners.indexOf(cb);
      if (i >= 0) listeners.splice(i, 1);
    },
  };
  const char62 = {
    async writeValueWithoutResponse(data) { writes.push(new Uint8Array(data)); },
  };
  const service = {
    async getCharacteristic(uuid) {
      if (uuid === 0xff61) return char61;
      if (uuid === 0xff62) return char62;
      throw new Error('missing');
    },
  };
  const transport = {
    async scan() { return { id: 'dev1', name: 'iX7Pro-DE' }; },
    async connect() { return { getPrimaryService: async () => service }; },
  };
  const notify = (frame) => {
    for (const cb of [...listeners]) cb({ target: { value: frame } });
  };
  return { transport, writes, notify, listenerCount: () => listeners.length };
}

test('Dashboard caches every control and telemetry ID from index.html', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  for (const id of [
    'mode0', 'mode1', 'mode2', 'mode3',
    'lightBtn', 'cruiseBtn', 'ebrakeBtn', 'driveBtn',
    'unitBtn', 'limitBtn', 'lockBtn', 'gearboxBtn', 'brakeFlashBtn',
    'demoBtn', 'connBtn', 'accelBtn', 'brakeBtn', 'menuBtn', 'infoPanel',
    'hdrStatus', 'appStatus', 'versions', 'speed', 'speedUnit', 'motorTemp',
  ]) {
    assert.ok(dash._refs[id], `missing cached ref #${id}`);
  }
  assert.ok(map.get('infoPanel').hidden === true);
  map.get('menuBtn').dispatch('click');
  assert.equal(map.get('infoPanel').hidden, false);
});

const tick = () => new Promise((r) => setTimeout(r, 0));

test('Dashboard BLE connect subscribes, routes 0x20/0x21/0x62, drives Open gearbox, and unsubscribes on disconnect', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const { transport, writes, notify, listenerCount } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc });
  dash.init();

  await map.get('connBtn').dispatch('click');
  await tick();
  assert.equal(ble.connected, true);
  assert.equal(listenerCount(), 1);

  // Handshake wrote 0x41 [0], 0x30 [1], 0x62 []
  const cmds = writes.map((w) => w[2]);
  assert.ok(cmds.includes(0x41));
  assert.ok(cmds.includes(0x30));
  assert.ok(cmds.includes(0x62));

  // Query 0x62 response sets bounds [6, 20]
  notify(Uint8Array.from('1aa16204020614531f1ff1'.match(/../g).map((h) => parseInt(h, 16))));
  assert.deepStrictEqual(dash.speedLimitBounds, { min: 6, max: 20 });

  // Live 0x20 (mph unit=1, 10.0 km/h -> 6.2 mph, brake ON) + 0x21 (motorTemp=11, odo=19)
  const p20 = [
    0x00, 0x08, 0x00, 95,
    100, 0, 0, 20, 0, 0, // 10.0 km/h
    0x09, // speedMode=1, unit=1 (mph)
    0x80, // kick-start
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ];
  wakeLock.active = true;
  notify(buildFrame(0x20, 0x03, new Uint8Array(p20)));
  notify(Uint8Array.from('1aa12103120000c814000000001300000000000b0f030d31cf1ff1'.match(/../g).map((h) => parseInt(h, 16))));
  await tick();

  assert.equal(map.get('speed').textContent, '6.2');
  assert.equal(map.get('speedUnit').textContent, 'mph');
  assert.equal(map.get('gearKmh').textContent, '10 km/h');
  assert.equal(map.get('motorTemp').textContent, '11 °C');
  assert.equal(map.get('odo').textContent, '19 km');
  assert.equal(map.get('brake').className, 'val on');
  assert.equal(map.get('modeBadge').textContent, 'Open (BLE)');
  assert.ok(map.get('versions').textContent.includes('1.01'));
  assert.ok(map.get('versions').textContent.includes('DE'));
  assert.ok(map.get('versions').textContent.includes('BSW'));

  // Open mode gearbox shifted 0 -> 1 at 10.0 km/h and sent 0x35 [1, 0] TYPE 0x02
  const gearWrite = writes.find((w) => w[2] === 0x35);
  assert.ok(gearWrite, 'Open mode must write 0x35 when shifting');
  assert.equal(gearWrite[3], 0x02);
  assert.equal(gearWrite[5], 1);

  // Manual mode3 button switches Gearbox to Closed
  await map.get('mode3').dispatch('click');
  await tick();
  assert.equal(dash.gearbox.mode, 'Closed');
  assert.equal(map.get('modeBadge').textContent, 'Closed (BLE)');

  // Disconnect cleans up telemetry subscription
  await map.get('connBtn').dispatch('click');
  assert.equal(ble.connected, false);
  assert.equal(dash._unsubBle, null);
  wakeLock.active = false;
});

test('Dashboard blocks 0x36 speedLimit while moving and bounds to 0x62 min/max', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const { transport, writes } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc, promptFn: () => '15' });
  dash.init();
  await map.get('connBtn').dispatch('click');
  await tick();

  // Speed > 0 blocks 0x36
  dash._lastTelemetry = {
    lights: 0, brake: false, locked: false, battery: 90, speed: 5.0,
    speedLimit: 20, speedMode: 0, unit: 0, twoWheelDrive: false, ebrake: 0,
    zeroStart: true, cruise: false, protocol: 0x21, meter: 0x20, controller: 0x20,
    country: 3, meterSupplier: 3,
  };
  assert.equal(dash.applySpeedLimit(15), false);
  assert.equal(writes.filter((w) => w[2] === 0x36).length, 0);

  // Out of 0x62 bounds [6..20] rejected
  dash._lastTelemetry.speed = 0;
  assert.equal(dash.applySpeedLimit(25), false);
  assert.equal(dash.applySpeedLimit(4), false);
  assert.equal(writes.filter((w) => w[2] === 0x36).length, 0);

  // Valid within [6..20] at standstill sends 0x36 TYPE 0x02
  assert.equal(dash.applySpeedLimit(15), true);
  await tick();
  const w36 = writes.find((w) => w[2] === 0x36);
  assert.ok(w36);
  assert.equal(w36[3], 0x02);
  assert.equal(w36[5], 15);
  await ble.disconnect();
});

test('Dashboard daytime coupled brake-flash pulses 0x33 on brake, restores OFF on release, suppresses when headlight ON', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const { transport, writes, notify } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc });
  dash.init();
  await map.get('connBtn').dispatch('click');
  await tick();

  // Enable daytime brake flash toggle
  await map.get('brakeFlashBtn').dispatch('click');
  assert.equal(dash.brakeFlashEnabled, true);

  const mk20 = (lights, brake) => buildFrame(0x20, 0x03, new Uint8Array([
    lights, brake ? 0x08 : 0x00, 0, 95, 0, 0, 0, 20, 0, 0, 0, 0x80, 0x21, 0x20, 0x20, 3, 3, 13,
  ]));

  // Pull brake while headlight OFF -> sends 0x33 ON
  notify(mk20(0x00, true));
  await tick();
  let lightWrites = writes.filter((w) => w[2] === 0x33);
  assert.equal(lightWrites.length, 1);
  assert.equal(lightWrites[0][6], 250);

  // Telemetry reports lights=0x18 while brake still held -> must NOT clobber manual headlight state
  notify(mk20(0x18, true));
  await tick();
  assert.equal(dash.headlightOn, false);

  // Release brake -> sends 0x33 OFF
  notify(mk20(0x18, false));
  await tick();
  lightWrites = writes.filter((w) => w[2] === 0x33);
  assert.equal(lightWrites.length, 2);
  assert.equal(lightWrites[1][6], 0);

  // Manually turn headlight ON -> brake flash suppressed
  await map.get('lightBtn').dispatch('click');
  await tick();
  assert.equal(dash.headlightOn, true);
  const countBefore = writes.filter((w) => w[2] === 0x33).length;
  notify(mk20(0x18, true));
  await tick();
  assert.equal(writes.filter((w) => w[2] === 0x33).length, countBefore);

  await ble.disconnect();
});

test('Dashboard Demo mode wires Accel/Brake to Simulator with zero BLE calls', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const sim = new Simulator();
  const dash = new Dashboard({ simulator: sim, el: doc });
  dash.init();

  await map.get('demoBtn').dispatch('click');
  assert.equal(dash.demoMode, true);
  assert.equal(map.get('demoPad').style.display, 'flex');

  await map.get('accelBtn').dispatch('pointerdown');
  assert.equal(sim.accelerating, true);
  assert.equal(sim.targetSpeed, 20);

  await map.get('accelBtn').dispatch('pointerup');
  assert.equal(sim.accelerating, false);

  await map.get('brakeBtn').dispatch('pointerdown');
  assert.equal(sim.braking, true);

  await map.get('demoBtn').dispatch('click');
  assert.equal(dash.demoMode, false);
  assert.equal(map.get('demoPad').style.display, 'none');
  sim.stop();
});
