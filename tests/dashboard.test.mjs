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
  map.get('mainView').hidden = true;
  map.get('settingsView').hidden = true;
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
    'connectView', 'initConnBtn', 'initDemoBtn', 'initStatus',
    'mainView', 'settingsView', 'settingsBtn', 'settingsCloseBtn',
    'gearManualBtn', 'gearAutoBtn', 'drive1wdBtn', 'drive2wdBtn',
    'statusConnBtn', 'statusDot', 'speedArc', 'speedTicks', 'subSpeedFill', 'tempWarnIcon',
    'batterySegments', 'hGate', 'shifterKnob',
    'mode0', 'mode1', 'mode2', 'mode3',
    'lightBtn', 'cruiseBtn', 'ebrakeBtn', 'driveBtn',
    'unitBtn', 'limitBtn', 'lockBtn', 'gearboxBtn',
    'demoBtn', 'connBtn', 'accelBtn', 'brakeBtn', 'menuBtn', 'infoPanel',
    'hdrStatus', 'appStatus', 'versions', 'speed', 'speedUnit', 'motorTemp',
  ]) {
    assert.ok(dash._refs[id], `missing cached ref #${id}`);
  }
  assert.equal(map.get('connectView').hidden, false);
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('settingsView').hidden, true);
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

test('Dashboard Settings view open/close returns to #mainView when active or #connectView when offline', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const sim = new Simulator();
  const dash = new Dashboard({ simulator: sim, el: doc });
  dash.init();

  // Offline initial state
  assert.equal(map.get('connectView').hidden, false);
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('settingsView').hidden, true);

  // Enter Demo mode -> #mainView active
  dash.setDemoMode(true);
  assert.equal(map.get('connectView').hidden, true);
  assert.equal(map.get('mainView').hidden, false);

  await map.get('settingsBtn').dispatch('click');
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('settingsView').hidden, false);

  // Close settings while in Demo mode -> returns to #mainView
  await map.get('settingsCloseBtn').dispatch('click');
  assert.equal(map.get('mainView').hidden, false);
  assert.equal(map.get('connectView').hidden, true);
  assert.equal(map.get('settingsView').hidden, true);

  // Open settings, exit Demo mode while inside settings, then close -> returns to #connectView
  await map.get('settingsBtn').dispatch('click');
  assert.equal(map.get('settingsView').hidden, false);
  await map.get('demoBtn').dispatch('click');
  assert.equal(dash.demoMode, false);
  assert.equal(map.get('settingsView').hidden, false);
  await map.get('settingsCloseBtn').dispatch('click');
  assert.equal(map.get('settingsView').hidden, true);
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('connectView').hidden, false);
  sim.stop();
});

test('Dashboard MANUAL/AUTO, 1WD/2WD pills, #statusConnBtn, H-gate, gauge, battery, and top buttons', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const { transport, writes, notify } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc });
  dash.init();

  // Connect via #statusConnBtn
  await map.get('statusConnBtn').dispatch('click');
  await tick();
  assert.equal(ble.connected, true);
  assert.equal(map.get('hdrStatus').textContent, 'Connected');
  assert.ok(map.get('statusDot').className.includes('connected'));

  // MANUAL / AUTO pills
  assert.equal(dash.gearbox.mode, 'Open');
  assert.equal(map.get('gearAutoBtn').classList.contains('active'), true);
  assert.equal(map.get('gearManualBtn').classList.contains('active'), false);

  await map.get('gearManualBtn').dispatch('click');
  assert.equal(dash.gearbox.mode, 'Closed');
  assert.equal(map.get('gearManualBtn').classList.contains('active'), true);
  assert.equal(map.get('gearAutoBtn').classList.contains('active'), false);

  await map.get('gearAutoBtn').dispatch('click');
  assert.equal(dash.gearbox.mode, 'Open');
  assert.equal(map.get('gearAutoBtn').classList.contains('active'), true);

  // 1WD / 2WD pills send 0x3B
  await map.get('drive2wdBtn').dispatch('click');
  await tick();
  assert.equal(dash.driveMode, 1);
  assert.equal(map.get('drive2wdBtn').classList.contains('active'), true);
  assert.equal(map.get('drive1wdBtn').classList.contains('active'), false);
  const w3b2 = writes.find((w) => w[2] === 0x3b && w[5] === 1);
  assert.ok(w3b2, '2WD pill must write 0x3B [1]');

  await map.get('drive1wdBtn').dispatch('click');
  await tick();
  assert.equal(dash.driveMode, 0);
  assert.equal(map.get('drive1wdBtn').classList.contains('active'), true);

  // H-gate click updates data-gear
  await map.get('mode2').dispatch('click');
  await tick();
  assert.equal(map.get('hGate').getAttribute('data-gear'), '2');
  assert.equal(map.get('mode2').classList.contains('active'), true);

  // Light and lock top buttons update active + aria-pressed
  await map.get('lightBtn').dispatch('click');
  await tick();
  assert.equal(map.get('lightBtn').classList.contains('active'), true);
  assert.equal(map.get('lightBtn').getAttribute('aria-pressed'), 'true');

  await map.get('lockBtn').dispatch('click');
  await tick();
  assert.equal(map.get('lockBtn').classList.contains('active'), true);
  assert.equal(map.get('lockBtn').getAttribute('aria-pressed'), 'true');

  // Telemetry frame updates speedArc, subSpeedFill, batterySegments, hGate
  const p20 = [
    0x18, 0x00, 0x00, 50, // lights ON, battery 50%
    100, 0, 0, 20, 0, 0, // 10.0 km/h, limit 20
    0x12, // speedMode=2, unit=0, 2WD=1
    0x80,
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ];
  notify(buildFrame(0x20, 0x03, new Uint8Array(p20)));
  await tick();

  assert.equal(map.get('speedArc').getAttribute('stroke-dashoffset'), '50.0');
  assert.equal(map.get('subSpeedFill').style.clipPath, 'inset(0 100.0% 0 0 round 999px)');
  assert.equal(map.get('subSpeedFill').getAttribute('data-pct'), '0.0');
  assert.equal(map.get('batterySegments').getAttribute('data-active'), '11');
  assert.equal(map.get('hGate').getAttribute('data-gear'), '2');
  assert.equal(map.get('drive2wdBtn').classList.contains('active'), true);

  // Dynamic gauge ticks update when maxSpeed > 20
  dash.speedLimitBounds = { min: 6, max: 30 };
  notify(buildFrame(0x20, 0x03, new Uint8Array(p20)));
  await tick();
  assert.ok(String(map.get('speedTicks').innerHTML).includes('>30</text>'));

  // Disconnect via #statusConnBtn
  await map.get('statusConnBtn').dispatch('click');
  assert.equal(ble.connected, false);
  assert.equal(map.get('hdrStatus').textContent, 'Offline');

  // #statusConnBtn exits demoMode back to #connectView
  dash.setDemoMode(true);
  assert.equal(map.get('hdrStatus').textContent, 'Exit Demo');
  assert.equal(map.get('statusDot').hidden, true);
  await map.get('statusConnBtn').dispatch('click');
  assert.equal(ble.connected, false);
  assert.equal(dash.demoMode, false);
  assert.equal(map.get('statusDot').hidden, false);
  assert.equal(map.get('connectView').hidden, false);
  assert.equal(map.get('mainView').hidden, true);
});

test('Dashboard initial connect screen: #initDemoBtn enters/exits demo and #initConnBtn connects/disconnects BLE', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const sim = new Simulator();
  const { transport } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, simulator: sim, el: doc });
  dash.init();

  // Initial state: #connectView visible, #mainView hidden
  assert.equal(map.get('connectView').hidden, false);
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('initStatus').textContent, 'Offline');

  // #initDemoBtn activates Demo Mode
  await map.get('initDemoBtn').dispatch('click');
  assert.equal(dash.demoMode, true);
  assert.equal(map.get('connectView').hidden, true);
  assert.equal(map.get('mainView').hidden, false);
  assert.equal(map.get('hdrStatus').textContent, 'Exit Demo');
  assert.equal(map.get('statusDot').hidden, true);

  // _setStatus in demo mode does not overwrite 'Exit Demo'
  dash._setStatus('Stop before changing speed limit', 'warn');
  assert.equal(map.get('hdrStatus').textContent, 'Exit Demo');

  // #statusConnBtn exits Demo Mode back to #connectView
  await map.get('statusConnBtn').dispatch('click');
  assert.equal(dash.demoMode, false);
  assert.equal(map.get('connectView').hidden, false);
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('statusDot').hidden, false);
  assert.equal(map.get('hdrStatus').textContent, 'Offline');

  // #initConnBtn connects BLE -> hides #connectView, shows #mainView
  await map.get('initConnBtn').dispatch('click');
  await tick();
  assert.equal(ble.connected, true);
  assert.equal(map.get('connectView').hidden, true);
  assert.equal(map.get('mainView').hidden, false);
  assert.equal(map.get('statusDot').hidden, false);
  assert.equal(map.get('hdrStatus').textContent, 'Connected');

  // Disconnecting via #statusConnBtn returns to #connectView
  await map.get('statusConnBtn').dispatch('click');
  assert.equal(ble.connected, false);
  assert.equal(map.get('connectView').hidden, false);
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('initStatus').textContent, 'Offline');

  // BLE connect failure shows error in #initStatus and keeps #connectView visible
  const failBle = new Ble({
    transport: {
      async scan() { throw new Error('User cancelled'); },
      async connect() { throw new Error('unreachable'); },
    },
  });
  const failDash = new Dashboard({ ble: failBle, el: doc });
  failDash.init();
  await map.get('initConnBtn').dispatch('click');
  await tick();
  assert.equal(map.get('connectView').hidden, false);
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('initStatus').textContent, 'BLE error: User cancelled');
  assert.equal(map.get('initStatus').className, 'status error');
  sim.stop();
});

test('Dashboard motor temperature bar updates subSpeedFill clipPath/data-pct and toggles #tempWarnIcon above 80 °C', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const { transport, notify } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc });
  dash.init();

  await map.get('connBtn').dispatch('click');
  await tick();

  // Send initial 0x20 frame so 0x21 updates trigger _render
  const p20 = new Uint8Array([
    0x00, 0x00, 0x00, 80,
    0, 0, 0, 20, 0, 0,
    0x00, 0x80,
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ]);
  notify(buildFrame(0x20, 0x03, p20));
  await tick();

  const sendTemp = async (temp) => {
    const p21 = new Uint8Array(17);
    p21[14] = temp & 0xff;
    notify(buildFrame(0x21, 0x03, p21));
    await tick();
  };

  await sendTemp(0);
  assert.equal(map.get('subSpeedFill').style.clipPath, 'inset(0 100.0% 0 0 round 999px)');
  assert.equal(map.get('subSpeedFill').getAttribute('data-pct'), '0.0');
  assert.equal(map.get('subSpeedFill').getAttribute('data-temp'), '0');
  assert.equal(map.get('tempWarnIcon').hidden, true);

  await sendTemp(40);
  assert.equal(map.get('subSpeedFill').style.clipPath, 'inset(0 50.0% 0 0 round 999px)');
  assert.equal(map.get('subSpeedFill').getAttribute('data-pct'), '50.0');
  assert.equal(map.get('subSpeedFill').getAttribute('data-temp'), '40');
  assert.equal(map.get('tempWarnIcon').hidden, true);

  await sendTemp(80);
  assert.equal(map.get('subSpeedFill').style.clipPath, 'inset(0 0.0% 0 0 round 999px)');
  assert.equal(map.get('subSpeedFill').getAttribute('data-pct'), '100.0');
  assert.equal(map.get('subSpeedFill').getAttribute('data-temp'), '80');
  assert.equal(map.get('tempWarnIcon').hidden, true);

  await sendTemp(81);
  assert.equal(map.get('subSpeedFill').style.clipPath, 'inset(0 0.0% 0 0 round 999px)');
  assert.equal(map.get('subSpeedFill').getAttribute('data-pct'), '100.0');
  assert.equal(map.get('subSpeedFill').getAttribute('data-temp'), '81');
  assert.equal(map.get('tempWarnIcon').hidden, false);

  await ble.disconnect();
});
