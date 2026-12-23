import { flowRate, shifterRoute, shifterPointAt, shifterLength, shifterTrail, speedLights } from '../app/dashboard.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Dashboard } from '../app/dashboard.js';
import { Simulator } from '../app/simulator.js';
import { Ble } from '../app/ble.js';
import { buildFrame, parseFrame } from '../app/crc.js';
import { wakeLock } from '../app/wake-lock.js';
import { debugLog } from '../app/debuglog.js';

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
  const shell = makeElement('shell');
  shell.className = 'shell';
  map.get('mainView').hidden = true;
  map.get('settingsView').hidden = true;
  return {
    ids,
    map,
    shell,
    doc: {
      querySelector(sel) {
        if (sel === '.shell') return shell;
        if (sel === '.shifterBall') return map.get('shifterBall') || null;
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
    'statusConnBtn', 'statusDot', 'speedArc', 'speedTicks', 'subSpeedFill', 'tempColdIcon', 'tempWarnIcon', 'energyFlow',
    'batterySegments', 'hGate', 'shifterKnob', 'shifterBall', 'shiftLights', 'shiftTrailLine', 'shiftRing',
    'mode0', 'mode1', 'mode2', 'mode3',
    'lightBtn', 'cruiseBtn', 'ebrakeBtn', 'ebrakeBadge', 'brakeStopSign',
    'lockBtn',
    'accelBtn', 'brakeBtn', 'infoPanel',
    'hdrStatus', 'appStatus', 'fwProtocol', 'fwMeter', 'fwController', 'fwCountry', 'fwSupplier', 'appVersion', 'speed', 'speedUnit', 'motorTemp',
  ]) {
    assert.ok(dash._refs[id], `missing cached ref #${id}`);
  }
  assert.equal(map.get('connectView').hidden, false);
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('settingsView').hidden, true);
  assert.equal(map.get('infoPanel').hidden, false);
  const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
  for (const gone of ['connBtn', 'demoBtn', 'gearboxBtn', 'driveBtn', 'menuBtn', 'limitBtn']) {
    assert.equal(html.includes(`id="${gone}"`), false, `#${gone} must be removed`);
  }
  assert.match(html, /<section id="infoPanel" class="card infoCard">/);
});

const tick = () => new Promise((r) => setTimeout(r, 0));

test('Dashboard BLE connect subscribes, routes 0x20/0x21, drives Open gearbox, and unsubscribes on disconnect', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const { transport, writes, notify, listenerCount } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc });
  dash.init();

  await map.get('statusConnBtn').dispatch('click');
  await tick();
  assert.equal(ble.connected, true);
  assert.equal(listenerCount(), 1);

  // Handshake wrote 0x41 [0], 0x30 [1], 0x62 []
  const cmds = writes.map((w) => w[2]);
  assert.ok(cmds.includes(0x41));
  assert.ok(cmds.includes(0x30));
  assert.ok(!cmds.includes(0x62), 'no speed-limit query any more');

  // Live 0x20 (10.0 km/h, brake ON) + 0x21 (motorTemp=11, odo=19)
  const p20 = [
    0x00, 0x08, 0x00, 95,
    100, 0, 0, 20, 0, 0, // 10.0 km/h
    0x01, // speedMode=1, unit=0 (km/h)
    0x80, // kick-start
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ];
  wakeLock.active = true;
  notify(buildFrame(0x20, 0x03, new Uint8Array(p20)));
  notify(Uint8Array.from('1aa12103120000c814000000001300000000000b0f030d31cf1ff1'.match(/../g).map((h) => parseInt(h, 16))));
  await tick();

  assert.equal(map.get('speed').textContent, '10.0');
  assert.equal(map.get('speedUnit').textContent, 'km/h');
  assert.equal(map.get('gearMax2').textContent, '15 km/h');
  assert.equal(map.get('motorTemp').textContent, '11 °C');
  assert.equal(map.get('odo').textContent, '19 km');
  assert.equal(map.get('brake').className, 'val on');
  assert.ok(map.get('fwProtocol').textContent.includes('1.01'));
  assert.ok(map.get('fwCountry').textContent.includes('DE'));
  assert.ok(map.get('fwSupplier').textContent.includes('BSW'));

  // Open mode gearbox shifted 0 -> 1 at 10.0 km/h and sent 0x35 [1, 0] TYPE 0x02
  const gearWrite = writes.find((w) => w[2] === 0x35);
  assert.ok(gearWrite, 'Open mode must write 0x35 when shifting');
  assert.equal(gearWrite[3], 0x02);
  assert.equal(gearWrite[5], 1);

  // Manual mode3 button switches Gearbox to Closed
  await map.get('mode3').dispatch('click');
  await tick();
  assert.equal(dash.gearbox.mode, 'Closed');

  // Disconnect cleans up telemetry subscription
  await map.get('statusConnBtn').dispatch('click');
  assert.equal(ble.connected, false);
  assert.equal(dash._unsubBle, null);
  wakeLock.active = false;
});

test('Dashboard Demo mode wires Accel/Brake to Simulator with zero BLE calls', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const sim = new Simulator();
  const dash = new Dashboard({ simulator: sim, el: doc });
  dash.init();

  await map.get('initDemoBtn').dispatch('click');
  assert.equal(dash.demoMode, true);
  assert.equal(map.get('demoPad').style.display, 'flex');

  await map.get('accelBtn').dispatch('pointerdown');
  assert.equal(sim.accelerating, true);
  assert.equal(sim.targetSpeed, 20);

  await map.get('accelBtn').dispatch('pointerup');
  assert.equal(sim.accelerating, false);

  await map.get('brakeBtn').dispatch('pointerdown');
  assert.equal(sim.braking, true);

  await map.get('statusConnBtn').dispatch('click');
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
  await map.get('statusConnBtn').dispatch('click');
  assert.equal(dash.demoMode, false);
  assert.equal(map.get('settingsView').hidden, false);
  await map.get('settingsCloseBtn').dispatch('click');
  assert.equal(map.get('settingsView').hidden, true);
  assert.equal(map.get('mainView').hidden, true);
  assert.equal(map.get('connectView').hidden, false);
  sim.stop();
});

test('Dashboard MANUAL/AUTO, 1WD/2WD pills + .mode-2wd, #statusConnBtn, H-gate, gauge, battery, and top/bottom buttons', async () => {
  const { map, shell, doc } = makeMockDomFromHtml();
  const { transport, writes, notify } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc });
  dash.init();

  // Connect via #statusConnBtn
  await map.get('statusConnBtn').dispatch('click');
  await tick();
  assert.equal(ble.connected, true);
  assert.equal(map.get('hdrStatus').textContent, 'Connected');
  assert.equal(map.get('statusConnBtn').className, 'statusPill');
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

  // 1WD / 2WD pills send 0x3B and toggle .shell.mode-2wd
  assert.equal(shell.classList.contains('mode-2wd'), false);
  await map.get('drive2wdBtn').dispatch('click');
  await tick();
  assert.equal(dash.driveMode, 1);
  assert.equal(shell.classList.contains('mode-2wd'), true);
  assert.equal(map.get('drive2wdBtn').classList.contains('active'), true);
  assert.equal(map.get('drive1wdBtn').classList.contains('active'), false);
  const w3b2 = writes.find((w) => w[2] === 0x3b && w[5] === 1);
  assert.ok(w3b2, '2WD pill must write 0x3B [1]');

  await map.get('drive1wdBtn').dispatch('click');
  await tick();
  assert.equal(dash.driveMode, 0);
  assert.equal(shell.classList.contains('mode-2wd'), false);
  assert.equal(map.get('drive1wdBtn').classList.contains('active'), true);

  // H-gate click updates data-gear and direct coordinates
  await map.get('mode2').dispatch('click');
  await tick();
  assert.equal(map.get('hGate').getAttribute('data-gear'), '2');
  assert.equal(map.get('mode2').classList.contains('active'), true);
  assert.equal(map.get('shifterBall').style.transform, 'translate(48px, -48px)');

  // Light, lock, cruise, and ebrake buttons update active / aria-pressed / badge
  await map.get('lightBtn').dispatch('click');
  await tick();
  assert.equal(map.get('lightBtn').classList.contains('active'), true);
  assert.equal(map.get('lightBtn').getAttribute('aria-pressed'), 'true');

  await map.get('lockBtn').dispatch('click');
  await tick();
  assert.equal(map.get('lockBtn').classList.contains('active'), true);
  assert.equal(map.get('lockBtn').getAttribute('aria-pressed'), 'true');

  await map.get('cruiseBtn').dispatch('click');
  await tick();
  assert.equal(dash.cruiseOn, true);
  assert.equal(map.get('cruiseBtn').classList.contains('active'), true);
  assert.equal(map.get('cruiseBtn').getAttribute('aria-pressed'), 'true');
  await map.get('cruiseBtn').dispatch('click');
  await tick();
  assert.equal(dash.cruiseOn, false);
  assert.equal(map.get('cruiseBtn').classList.contains('active'), false);
  assert.equal(map.get('cruiseBtn').getAttribute('aria-pressed'), 'false');

  assert.equal(map.get('ebrakeBadge').textContent, 'A');
  assert.equal(map.get('ebrakeBtn').getAttribute('data-ebrake'), '0');
  assert.equal(map.get('ebrakeBtn').classList.contains('active'), false);
  await map.get('ebrakeBtn').dispatch('click');
  await tick();
  assert.equal(dash.ebrakeLevel, 1);
  assert.equal(map.get('ebrakeBtn').getAttribute('data-ebrake'), '1');
  assert.equal(map.get('ebrakeBadge').textContent, '1');
  assert.equal(map.get('ebrakeBtn').classList.contains('active'), true);
  assert.equal(map.get('ebrakeBtn').getAttribute('aria-pressed'), 'true');
  await map.get('ebrakeBtn').dispatch('click');
  await tick();
  assert.equal(map.get('ebrakeBtn').getAttribute('data-ebrake'), '2');
  assert.equal(map.get('ebrakeBadge').textContent, '2');
  assert.equal(map.get('ebrakeBtn').classList.contains('active'), true);
  await map.get('ebrakeBtn').dispatch('click');
  await tick();
  assert.equal(map.get('ebrakeBtn').getAttribute('data-ebrake'), '3');
  assert.equal(map.get('ebrakeBadge').textContent, '3');
  assert.equal(map.get('ebrakeBtn').classList.contains('active'), true);
  await map.get('ebrakeBtn').dispatch('click');
  await tick();
  assert.equal(dash.ebrakeLevel, 0);
  assert.equal(map.get('ebrakeBtn').getAttribute('data-ebrake'), '0');
  assert.equal(map.get('ebrakeBadge').textContent, 'A');
  assert.equal(map.get('ebrakeBtn').classList.contains('active'), false);

  // Telemetry frame updates speedArc, subSpeedFill, batterySegments, hGate, .mode-2wd, cruiseBtn, ebrakeBtn.braking
  // b[0]=0x18 (lights), b[1]=0x08 (brake ON), b[10]=0x12 (speedMode=2, 2WD=1), b[11]=0x43 (ebrake=2, cruise=1 -> bits: b0-1=ebrake 2, b2=cruise 4 -> 0x06)
  // Wait: check Telemetry.parse for b[11]: b2=cruise, b5..b4=ebrake? Let's test via buildFrame using real bit positions!
  const p20 = [
    0x18, 0x08, 0x00, 50, // lights ON, brake ON (b[1] bit3), battery 50%
    100, 0, 0, 20, 0, 0, // 10.0 km/h, limit 20
    0x12, // speedMode=2, unit=0, 2WD=1
    0x80,
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ];
  dash._holdMap = {}; // the earlier button taps would otherwise hold their values for 3 s
  notify(buildFrame(0x20, 0x03, new Uint8Array(p20)));
  await tick();

  assert.equal(map.get('speedArc').getAttribute('stroke-dashoffset'), '50.0');
  assert.equal(map.get('subSpeedFill').style.clipPath, 'inset(0 100.0% 0 0 round 999px)');
  assert.equal(map.get('subSpeedFill').getAttribute('data-pct'), '0.0');
  assert.equal(map.get('batterySegments').getAttribute('data-active'), '11');
  assert.equal(map.get('hGate').getAttribute('data-gear'), '2');
  assert.equal(map.get('drive2wdBtn').classList.contains('active'), true);
  assert.equal(shell.classList.contains('mode-2wd'), true);
  assert.equal(map.get('ebrakeBtn').classList.contains('braking'), false);
  assert.equal(map.get('brakeStopSign').hidden, false);

  // Disconnect via #statusConnBtn
  await map.get('statusConnBtn').dispatch('click');
  assert.equal(ble.connected, false);
  assert.equal(map.get('hdrStatus').textContent, 'Offline');
  assert.equal(map.get('ebrakeBtn').classList.contains('braking'), false);
  assert.equal(map.get('brakeStopSign').hidden, true);

  // #statusConnBtn gets flatExit class in demoMode and restores statusPill on exit
  dash.setDemoMode(true);
  assert.equal(map.get('hdrStatus').textContent, 'Exit Demo');
  assert.equal(map.get('statusDot').hidden, true);
  assert.equal(map.get('statusConnBtn').classList.contains('flatExit'), true);
  assert.equal(map.get('statusConnBtn').className, 'statusPill flatExit');
  await map.get('statusConnBtn').dispatch('click');
  assert.equal(ble.connected, false);
  assert.equal(dash.demoMode, false);
  assert.equal(map.get('statusDot').hidden, false);
  assert.equal(map.get('statusConnBtn').className, 'statusPill');
  assert.equal(map.get('statusConnBtn').classList.contains('flatExit'), false);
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

test('Dashboard motor temperature bar updates subSpeedFill and toggles #tempColdIcon (<10 °C) and #tempWarnIcon (>80 °C)', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const { transport, notify } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc });
  dash.init();

  assert.equal(map.get('tempColdIcon').hidden, true);
  assert.equal(map.get('tempWarnIcon').hidden, true);

  await map.get('statusConnBtn').dispatch('click');
  await tick();

  // Send initial 0x20 frame without 0x21 telemetry -> both temp icons stay hidden
  const p20 = new Uint8Array([
    0x00, 0x00, 0x00, 80,
    0, 0, 0, 20, 0, 0,
    0x00, 0x80,
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ]);
  notify(buildFrame(0x20, 0x03, p20));
  await tick();
  assert.equal(map.get('tempColdIcon').hidden, true);
  assert.equal(map.get('tempWarnIcon').hidden, true);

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
  assert.equal(map.get('tempColdIcon').hidden, false);
  assert.equal(map.get('tempWarnIcon').hidden, true);

  await sendTemp(9);
  assert.equal(map.get('tempColdIcon').hidden, false);
  assert.equal(map.get('tempWarnIcon').hidden, true);

  await sendTemp(10);
  assert.equal(map.get('tempColdIcon').hidden, true);
  assert.equal(map.get('tempWarnIcon').hidden, true);

  await sendTemp(40);
  assert.equal(map.get('subSpeedFill').style.clipPath, 'inset(0 50.0% 0 0 round 999px)');
  assert.equal(map.get('subSpeedFill').getAttribute('data-pct'), '50.0');
  assert.equal(map.get('subSpeedFill').getAttribute('data-temp'), '40');
  assert.equal(map.get('tempColdIcon').hidden, true);
  assert.equal(map.get('tempWarnIcon').hidden, true);

  await sendTemp(80);
  assert.equal(map.get('subSpeedFill').style.clipPath, 'inset(0 0.0% 0 0 round 999px)');
  assert.equal(map.get('subSpeedFill').getAttribute('data-pct'), '100.0');
  assert.equal(map.get('subSpeedFill').getAttribute('data-temp'), '80');
  assert.equal(map.get('tempColdIcon').hidden, true);
  assert.equal(map.get('tempWarnIcon').hidden, true);

  await sendTemp(81);
  assert.equal(map.get('subSpeedFill').style.clipPath, 'inset(0 0.0% 0 0 round 999px)');
  assert.equal(map.get('subSpeedFill').getAttribute('data-pct'), '100.0');
  assert.equal(map.get('subSpeedFill').getAttribute('data-temp'), '81');
  assert.equal(map.get('tempColdIcon').hidden, true);
  assert.equal(map.get('tempWarnIcon').hidden, false);

  await ble.disconnect();
  await tick();
  assert.equal(map.get('tempColdIcon').hidden, true);
  assert.equal(map.get('tempWarnIcon').hidden, true);
});

// Frame driver: runs queued rAF callbacks, advancing the stubbed clock by 16 ms per frame.
function makeRafStub() {
  const queue = [];
  const clock = { now: 0 };
  return {
    queue,
    clock,
    install() {
      const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, now: performance.now };
      globalThis.requestAnimationFrame = (cb) => { queue.push(cb); return queue.length; };
      globalThis.cancelAnimationFrame = () => {};
      performance.now = () => clock.now;
      return () => {
        globalThis.requestAnimationFrame = saved.raf;
        globalThis.cancelAnimationFrame = saved.caf;
        performance.now = saved.now;
      };
    },
    // run frames until the queue is empty; onFrame(clockNow) after each frame
    run(onFrame = () => {}, maxFrames = 200) {
      for (let i = 0; i < maxFrames && queue.length; i++) {
        clock.now += 16;
        const cb = queue.shift();
        cb(clock.now);
        onFrame(clock.now);
      }
    },
  };
}

test('Dashboard H-gate: knob rests at +-48 px, no shaft element', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  assert.equal(map.get('shifterBall').style.transform, 'translate(-48px, -48px)');
  assert.equal(map.get('shifterShaft'), undefined, 'shaft removed');
  const expected = [[-48, -48], [-48, 48], [48, -48], [48, 48]];
  for (let g = 0; g < 4; g++) {
    dash._setHGateGear(g); // no requestAnimationFrame in node: snaps
    assert.equal(map.get('shifterBall').style.transform, `translate(${expected[g][0]}px, ${expected[g][1]}px)`);
  }
});

test('shifter route: same slot is direct, otherwise up to the crossbar, across, into the gear', () => {
  assert.deepEqual(shifterRoute({ x: -48, y: -48 }, { x: -48, y: 48 }), [{ x: -48, y: -48 }, { x: -48, y: 48 }]);
  assert.deepEqual(shifterRoute({ x: -48, y: 48 }, { x: 48, y: -48 }), [
    { x: -48, y: 48 }, { x: -48, y: 0 }, { x: 48, y: 0 }, { x: 48, y: -48 },
  ]);
  assert.equal(shifterLength(shifterRoute({ x: -48, y: 48 }, { x: 48, y: -48 })), 48 + 96 + 48);
  // end point clamps; trail ends at the knob
  const route = shifterRoute({ x: -48, y: 48 }, { x: 48, y: -48 });
  assert.deepEqual(shifterPointAt(route, 1e6), { x: 48, y: -48 });
  const trail = shifterTrail(route, 60);
  assert.deepEqual(trail[trail.length - 1], shifterPointAt(route, 60));
});

test('Dashboard H-gate 2->3 animation: knob moves only through the slots (no diagonal) while travelling', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  dash._setHGateGear(1); // gear 2 bottom-left, snapped
  const raf = makeRafStub();
  const restore = raf.install();
  try {
    dash._setHGateGear(2); // gear 3 top-right: crosses the crossbar
    const travel = [];
    raf.run((now) => {
      const e = now - dash._shifterAnim?.start;
      if (dash._shifterAnim && e < 300) travel.push({ x: Number(map.get('shifterBall').getAttribute('data-x')), y: Number(map.get('shifterBall').getAttribute('data-y')) });
    });
    assert.ok(travel.length > 5);
    for (const p of travel) {
      const onSlot = Math.abs(Math.abs(p.x) - 48) < 0.02; // inside a leg
      const onCross = Math.abs(p.y) < 0.02;               // on the crossbar
      assert.ok(onSlot || onCross, `off the slots at (${p.x}, ${p.y})`);
    }
    assert.equal(map.get('shifterBall').style.transform, 'translate(48px, -48px)');
  } finally {
    restore();
  }
});

test('Dashboard H-gate: new number lights only at the end of the animation, old one dims at once', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const raf = makeRafStub();
  const restore = raf.install();
  try {
    dash._setHGateGear(1, { manual: false });
    assert.equal(map.get('mode0').classList.contains('active'), false, 'old gear dims at once');
    assert.equal(map.get('mode1').classList.contains('active'), false, 'target not lit yet');
    assert.equal(map.get('hGate').getAttribute('data-gear'), '1');
    let litBeforeEnd = false;
    raf.run((now) => {
      if (dash._shifterAnim && now - dash._shifterAnim.start < 720 && map.get('mode1').classList.contains('active')) litBeforeEnd = true;
    });
    assert.equal(litBeforeEnd, false);
    assert.equal(map.get('mode1').classList.contains('active'), true);
    assert.equal(dash._shifterAnim, null);
    assert.equal(map.get('shifterBall').style.transform, 'translate(-48px, 48px)');
  } finally {
    restore();
  }
});

test('Dashboard H-gate: repeated telemetry for the same gear does not restart the animation', () => {
  const { doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const raf = makeRafStub();
  const restore = raf.install();
  try {
    dash._setHGateGear(2);
    const start = dash._shifterAnim.start;
    raf.clock.now += 100;
    dash._setHGateGear(2);
    dash._setHGateGear(2);
    assert.equal(dash._shifterAnim.start, start, 'same start: no restart');
    assert.equal(raf.queue.length, 1, 'still one frame queued');
  } finally {
    restore();
  }
});

test('Dashboard H-gate: gate jolts only on a manual shift, bounce and flash run for all shifts', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const raf = makeRafStub();
  const restore = raf.install();
  const jolts = (fn) => {
    const seen = [];
    raf.run(() => seen.push(map.get('hGate').style.transform));
    return seen.filter(Boolean);
  };
  try {
    dash._setHGateGear(3); // auto shift from gear 1: animates
    const autoJolts = jolts();
    assert.equal(autoJolts.length, 0, 'auto shift: no jolt');
    assert.equal(map.get('shiftLights').getAttribute('data-lit'), String(speedLights(3, 0)));

    dash._setHGateGear(0, { manual: true });
    const manualJolts = jolts();
    assert.ok(manualJolts.includes('translateY(-2px)'), 'manual shift jolts up towards gear 1');
    assert.equal(map.get('hGate').style.transform, '', 'jolt cleared at end');

    // bounce + flash happen on auto shifts too: lights go to 7 (flashing) during the bounce
    const lit = [];
    dash._setHGateGear(2);
    raf.run((now) => { if (dash._shifterAnim && now - dash._shifterAnim.start > 330) lit.push(map.get('shiftLights').getAttribute('data-lit')); });
    assert.ok(lit.includes('7'), 'all lights lit during the bounce, auto shift too');
    assert.equal(map.get('shiftLights').style.opacity, '', 'flash opacity reset after end');
  } finally {
    restore();
  }
});

test('Dashboard H-gate: a telemetry retarget during a manual shift keeps its jolt', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  dash._setHGateGear(0); // snap to gear 1 (no rAF yet)
  const raf = makeRafStub();
  const restore = raf.install();
  try {
    dash._setHGateGear(3, { manual: true });
    for (let i = 0; i < 3; i++) { raf.clock.now += 16; raf.queue.shift()(raf.clock.now); } // part way through the travel
    dash._setHGateGear(1); // telemetry frame retargets (auto flag)
    const seen = [];
    raf.run(() => seen.push(map.get('hGate').style.transform));
    assert.ok(seen.some((s) => s.startsWith('translateY(')), 'retargeted manual shift still jolts');
    assert.equal(map.get('hGate').style.transform, '', 'jolt cleared at end');
  } finally {
    restore();
  }
});

test('Dashboard shift lights: speed position inside the current gear range, demo or live', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  dash._setHGateGear(1);
  dash._shiftSpeed = 7; // gear 2 range 5-9 km/h: 50 %, 3.5 -> 4 lights
  dash._paintShiftLights();
  assert.equal(map.get('shiftLights').getAttribute('data-lit'), '4');
  dash._shiftSpeed = 9;
  dash._paintShiftLights();
  assert.equal(map.get('shiftLights').getAttribute('data-lit'), '7');
});

test('speedLights: gear ranges 0-5, 5-9, 9-14, 14-20 km/h, clamped', () => {
  assert.equal(speedLights(0, 0), 0);
  assert.equal(speedLights(0, 5), 7);
  assert.equal(speedLights(1, 5), 0);
  assert.equal(speedLights(1, 9), 7);
  assert.equal(speedLights(2, 14), 7);
  assert.equal(speedLights(2, 9), 0);
  assert.equal(speedLights(3, 14), 0);
  assert.equal(speedLights(3, 17), 4);
  assert.equal(speedLights(3, 40), 7);
  assert.equal(speedLights(1, -3), 0);
});

test('Dashboard H-gate: reduced motion jumps the knob, lights the number at once, speed lights still work', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const raf = makeRafStub();
  const restore = raf.install();
  const savedMM = globalThis.matchMedia;
  globalThis.matchMedia = (q) => ({ matches: q.includes('prefers-reduced-motion') });
  try {
    dash._shiftSpeed = 16; // gear 4 range 14-20 km/h
    dash._setHGateGear(3, { manual: true });
    assert.equal(raf.queue.length, 0, 'no animation frames');
    assert.equal(map.get('mode3').classList.contains('active'), true);
    assert.equal(map.get('shifterBall').style.transform, 'translate(48px, 48px)');
    assert.equal(map.get('hGate').style.transform, '', 'no jolt');
    assert.equal(map.get('shiftRing').getAttribute('opacity'), '0');
    assert.equal(map.get('shiftLights').getAttribute('data-lit'), String(speedLights(3, 16)));
  } finally {
    globalThis.matchMedia = savedMM;
    restore();
  }
});


test('Dashboard telemetry sets #cruiseBtn active and #ebrakeBtn badge/active/braking', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const { transport, notify } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc });
  dash.init();

  await map.get('statusConnBtn').dispatch('click');
  await tick();

  // p20[1]=0x08 (brake=true), p20[10]=0x40 (ebrake=2), p20[11]=0xc0 (zeroStart=true, cruise=true)
  const p20On = new Uint8Array([
    0x00, 0x08, 0x00, 80,
    0, 0, 0, 20, 0, 0,
    0x48, 0xc0, // unit=mph: manual mode, so the app leaves cruise as the scooter has it
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ]);
  notify(buildFrame(0x20, 0x03, p20On));
  await tick();
  assert.equal(map.get('cruiseBtn').classList.contains('active'), true);
  assert.equal(map.get('cruiseBtn').getAttribute('aria-pressed'), 'true');
  assert.equal(map.get('ebrakeBtn').classList.contains('active'), true);
  assert.equal(map.get('ebrakeBtn').classList.contains('braking'), false);
  assert.equal(map.get('brakeStopSign').hidden, false);
  assert.equal(map.get('ebrakeBtn').getAttribute('aria-pressed'), 'true');
  assert.equal(map.get('ebrakeBadge').textContent, '2');

  // Clear brake, cruise, ebrake
  const p20Off = new Uint8Array([
    0x00, 0x00, 0x00, 80,
    0, 0, 0, 20, 0, 0,
    0x08, 0x80,
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ]);
  notify(buildFrame(0x20, 0x03, p20Off));
  await tick();
  assert.equal(map.get('cruiseBtn').classList.contains('active'), false);
  assert.equal(map.get('cruiseBtn').getAttribute('aria-pressed'), 'false');
  assert.equal(map.get('ebrakeBtn').classList.contains('active'), false);
  assert.equal(map.get('ebrakeBtn').classList.contains('braking'), false);
  assert.equal(map.get('brakeStopSign').hidden, true);
  assert.equal(map.get('ebrakeBtn').getAttribute('aria-pressed'), 'false');
  assert.equal(map.get('ebrakeBadge').textContent, 'A');

  await ble.disconnect();
});

test('Dashboard Demo Mode #cruiseBtn toggle, #ebrakeBtn data-ebrake cycle, and temp icons flanking #motorTempNum in .tempRow', async () => {
  const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
  assert.equal(html.includes('tempIconsRow'), false, 'separate .tempIconsRow must be removed');
  const rowMatch = html.match(/<div class="tempRow">([\s\S]*?)<div class="subSpeedTrack"/);
  assert.ok(rowMatch, '.tempRow must precede .subSpeedTrack');
  const coldIdx = rowMatch[1].indexOf('id="tempColdIcon"');
  const numIdx = rowMatch[1].indexOf('id="motorTempNum"');
  const warnIdx = rowMatch[1].indexOf('id="tempWarnIcon"');
  assert.ok(coldIdx >= 0 && numIdx > coldIdx && warnIdx > numIdx, '#motorTempNum between #tempColdIcon and #tempWarnIcon');

  const { map, doc } = makeMockDomFromHtml();
  const sim = new Simulator();
  const dash = new Dashboard({ simulator: sim, el: doc });
  dash.init();

  dash.setDemoMode(true);

  // Cruise button toggles cruiseOn, .active, aria-pressed, and sim.cruise in Demo Mode
  assert.equal(dash.cruiseOn, false);
  assert.equal(map.get('cruiseBtn').classList.contains('active'), false);
  assert.equal(map.get('cruiseBtn').getAttribute('aria-pressed'), 'false');

  await map.get('cruiseBtn').dispatch('click');
  assert.equal(dash.cruiseOn, true);
  assert.equal(sim.cruise, true);
  assert.equal(map.get('cruiseBtn').classList.contains('active'), true);
  assert.equal(map.get('cruiseBtn').getAttribute('aria-pressed'), 'true');

  await map.get('cruiseBtn').dispatch('click');
  assert.equal(dash.cruiseOn, false);
  assert.equal(sim.cruise, false);
  assert.equal(map.get('cruiseBtn').classList.contains('active'), false);
  assert.equal(map.get('cruiseBtn').getAttribute('aria-pressed'), 'false');

  // E-brake button cycles data-ebrake "0" -> "1" -> "2" -> "3" -> "0", .active false at "0" and true at 1..3
  assert.equal(map.get('ebrakeBtn').getAttribute('data-ebrake'), '0');
  assert.equal(map.get('ebrakeBtn').classList.contains('active'), false);
  assert.equal(map.get('ebrakeBadge').textContent, 'A');

  for (const [lvl, badge] of [[1, '1'], [2, '2'], [3, '3'], [0, 'A']]) {
    await map.get('ebrakeBtn').dispatch('click');
    assert.equal(dash.ebrakeLevel, lvl);
    assert.equal(sim.ebrakeLevel, lvl);
    assert.equal(map.get('ebrakeBtn').getAttribute('data-ebrake'), String(lvl));
    assert.equal(map.get('ebrakeBtn').classList.contains('active'), lvl > 0);
    assert.equal(map.get('ebrakeBtn').getAttribute('aria-pressed'), String(lvl > 0));
    assert.equal(map.get('ebrakeBadge').textContent, badge);
  }

  sim.stop();
});

test('Dashboard compact gaugeStage wraps corner bars and overlays speedometer without blocking pointer events', () => {
  const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
  const stageMatch = html.match(/<div class="gaugeStage">([\s\S]*?)<\/div>\s*<!-- Segmented Battery Bar -->/);
  assert.ok(stageMatch, '.gaugeStage must wrap speedometer and corner bars before .batteryRow');
  const stageHtml = stageMatch[1];
  const topIdx = stageHtml.indexOf('class="topBar"');
  const gaugeIdx = stageHtml.indexOf('class="gaugeWrap"');
  const botIdx = stageHtml.indexOf('class="bottomGaugeBar"');
  assert.ok(topIdx >= 0 && gaugeIdx > topIdx && botIdx > gaugeIdx);

  const css = readFileSync(join(rootDir, 'styles.css'), 'utf8');
  assert.match(css, /\.gaugeStage\s*\{[^}]*position:\s*relative;/);
  assert.match(css, /\.topBar\s*\{[^}]*position:\s*absolute;[^}]*pointer-events:\s*none;/);
  assert.match(css, /\.bottomGaugeBar\s*\{[^}]*position:\s*absolute;[^}]*pointer-events:\s*none;/);
  assert.match(css, /\.circleBtn\s*\{[^}]*pointer-events:\s*auto;/);
  assert.match(css, /\.gaugeWrap\s*\{[^}]*margin-top:\s*0;/);
  assert.match(css, /\.gaugeSvg\s*\{[^}]*width:\s*100%;/);
  assert.doesNotMatch(css.match(/\.gaugeSvg\s*\{[^}]*\}/)[0], /max-width:\s*340px/);
  assert.equal(css.includes('.ebrakeBtn.braking'), false);
  assert.ok(botIdx > 0 && stageHtml.slice(botIdx).includes('id="cruiseBtn"') && stageHtml.slice(botIdx).includes('id="ebrakeBtn"'), '#cruiseBtn/#ebrakeBtn stay in .bottomGaugeBar');
  assert.match(css, /\.flowRow\s*\{[^}]*height:\s*10px;/);
});

test('Dashboard #energyFlow data-flow transitions (consume, regen, idle, offline)', async () => {
  const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
  assert.match(html, /<div class="flowRow">\s*<div id="energyFlow" class="energyFlow" data-flow="idle" aria-hidden="true">/);
  assert.match(html, /<section class="gaugeWrap"[\s\S]*id="brakeStopSign"[\s\S]*class="speedCenter"/);
  const dots = html.match(/<span class="flowDot">e<sup>−<\/sup><\/span>/g) || [];
  assert.ok(dots.length >= 6, 'flow particles must be electron glyphs e⁻ (>= 6)');
  assert.equal((html.match(/class="flowDot"/g) || []).length, dots.length);

  const css = readFileSync(join(rootDir, 'styles.css'), 'utf8');
  assert.match(css, /\.energyFlow\[data-flow="consume"\] \.flowDot[\s\S]*animation:\s*flowUp/);
  assert.match(css, /\.energyFlow\[data-flow="regen"\] \.flowDot[\s\S]*animation:\s*flowDown/);
  assert.match(css, /\.energyFlow\[data-flow="idle"\] \.flowDot[\s\S]*opacity:\s*0;[\s\S]*animation:\s*none;/);

  const { map, doc } = makeMockDomFromHtml();
  const { transport, notify } = makeBleTransport();
  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 50 });
  const dash = new Dashboard({ ble, el: doc });
  dash.init();

  await map.get('statusConnBtn').dispatch('click');
  await tick();

  const p20 = new Uint8Array([
    0x00, 0x00, 0x00, 80,
    0, 0, 0, 20, 0, 0,
    0x00, 0x80,
    0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
  ]);
  notify(buildFrame(0x20, 0x03, p20));
  await tick();
  assert.equal(map.get('energyFlow').getAttribute('data-flow'), 'idle');

  const sendExt = async (powerW, currentA) => {
    const p21 = new Uint8Array(18);
    const pRaw = Math.trunc(powerW * 10) & 0xffff;
    const cRaw = Math.trunc(currentA * 100) & 0xffff;
    p21[0] = pRaw & 0xff; p21[1] = (pRaw >>> 8) & 0xff;
    p21[4] = cRaw & 0xff; p21[5] = (cRaw >>> 8) & 0xff;
    notify(buildFrame(0x21, 0x03, p21));
    await tick();
  };

  // Consume: power > 5 or current > 0.1
  await sendExt(120, 2.2);
  assert.equal(map.get('energyFlow').getAttribute('data-flow'), 'consume');

  // Idle deadband
  await sendExt(3, 0.05);
  assert.equal(map.get('energyFlow').getAttribute('data-flow'), 'idle');

  // Regen: rolling (speed > 0) while the controller draws nothing (it never reports negative values)
  notify(buildFrame(0x20, 0x03, new Uint8Array([0x00, 0x00, 0x00, 80, 100, 0, 0, 20, 0, 0, 0x00, 0x80, 0x21, 0x20, 0x20, 0x03, 0x03, 0x0d])));
  await sendExt(0, 0);
  assert.equal(map.get('energyFlow').getAttribute('data-flow'), 'regen');

  // Offline resets to idle
  await map.get('statusConnBtn').dispatch('click');
  await tick();
  assert.equal(map.get('energyFlow').getAttribute('data-flow'), 'idle');
});

test('Dashboard main screen shows range (mainRange), Settings keeps the odometer', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const sim = new Simulator();
  const dash = new Dashboard({ simulator: sim, el: doc });
  dash.init();
  await map.get('initDemoBtn').dispatch('click');
  sim.speed = 10;
  sim.step(0);
  const text = map.get('mainRange').textContent;
  assert.ok(text === '—' || /^\d+ km$/.test(text), `unexpected mainRange text: ${text}`);
  assert.ok(map.get('odo').textContent.endsWith(' km'));
  sim.stop();
});

test('Dashboard init screen hides status unless error/warn', () => {
  const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
  assert.match(html, /<div id="initStatus" class="status" hidden>/);
});

test('Dashboard Settings markup: stop sign in .gaugeWrap, no speed-limit control', () => {
  const html = readFileSync(join(rootDir, 'index.html'), 'utf8');
  assert.match(html, /<section class="gaugeWrap"[\s\S]*id="brakeStopSign"/);
  assert.ok(!html.includes('limitSlider'), 'no speed-limit control any more');
  assert.ok(!html.includes('id="unitBtn"'));
  const sw = readFileSync(join(rootDir, 'sw.js'), 'utf8');
  assert.ok(sw.includes("'ix7pro-de-v38'"));
});

test('Dashboard Demo mode energy flow: consume on accel, regen on release, idle at standstill', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const sim = new Simulator();
  const dash = new Dashboard({ simulator: sim, el: doc });
  dash.init();
  await map.get('initDemoBtn').dispatch('click');
  sim.stop();

  await map.get('accelBtn').dispatch('pointerdown');
  sim.step(1.0, 0);
  sim.step(1.0, 0);
  assert.equal(map.get('energyFlow').getAttribute('data-flow'), 'consume');

  await map.get('accelBtn').dispatch('pointerup');
  sim.step(0.1, 0);
  assert.equal(map.get('energyFlow').getAttribute('data-flow'), 'regen');

  sim.speed = 0;
  sim.step(0.1, 0);
  assert.equal(map.get('energyFlow').getAttribute('data-flow'), 'idle');
});

test('Dashboard energy flow: regen = moving without drawing power (idle noise included), consume = throttle, idle = standstill', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const tel = (speed) => ({
    lights: 0, brake: false, locked: false, battery: 90, speed, speedLimit: 20, speedMode: 3, unit: 0,
    twoWheelDrive: false, ebrake: 0, zeroStart: true, cruise: false, protocol: 0x21, meter: 0x20,
    controller: 0x20, country: 3, meterSupplier: 3,
  });
  const ext = (power, current) => ({ voltage: 53, current, power, trip: 1, odo: 19, motorTemp: 20 });
  const flow = () => map.get('energyFlow').getAttribute('data-flow');
  // rolling at 20 km/h with idle noise (0.1 A / 5.4 W, as on the real scooter): regen
  dash._onTelemetry({ telemetry: tel(20), extended: ext(5.4, 0.1) });
  assert.equal(flow(), 'regen');
  dash._onTelemetry({ telemetry: tel(20), extended: ext(0, 0) });
  assert.equal(flow(), 'regen');
  // throttle: consume
  dash._onTelemetry({ telemetry: tel(20), extended: ext(600, 11) });
  assert.equal(flow(), 'consume');
  // standstill: idle
  dash._onTelemetry({ telemetry: tel(0), extended: ext(0, 0) });
  assert.equal(flow(), 'idle');
});

test('Dashboard restores saved state on connect only when the toggle is on; saves user actions', async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  const tel = {
    lights: 0, brake: false, locked: false, battery: 90, speed: 0, speedLimit: 20, speedMode: 0, unit: 0,
    twoWheelDrive: false, ebrake: 0, zeroStart: true, cruise: false, protocol: 0x21, meter: 0x20,
    controller: 0x20, country: 3, meterSupplier: 3,
  };
  try {
    mem.set('ix7.prefs', JSON.stringify({ light: true, drive: 1, ebrake: 3, cruise: false, auto: false, gear: 2 }));
    const { map, doc } = makeMockDomFromHtml();
    const dash = new Dashboard({ el: doc });
    dash.init();
    assert.match(map.get('restoreStateBtn').textContent, /off/);
    const sent = [];
    dash._sendControl = (c) => { sent.push(c.cmd); return Promise.resolve(); };

    // toggle off (default): nothing restored
    dash._restorePending = true;
    dash._onTelemetry({ telemetry: tel });
    assert.deepEqual(sent, []);
    assert.equal(dash._restorePending, false);

    // toggle on
    await map.get('restoreStateBtn').dispatch('click');
    assert.equal(mem.get('ix7.restore'), '1');
    assert.match(map.get('restoreStateBtn').textContent, /ON/);
    dash._restorePending = true; dash._restoreSince = null; dash._restoreDelayMs = 0;
    dash._onTelemetry({ telemetry: tel });
    assert.deepEqual(sent.sort(), [0x33, 0x35, 0x37, 0x3b, 0x3c].sort());
    assert.equal(dash.gearbox.mode, 'Closed');
  } finally {
    delete globalThis.localStorage;
  }
});

test('Dashboard: Connect button reads Cancel while connecting and a second tap cancels', async () => {
  const { map, doc } = makeMockDomFromHtml();
  let cancelled = 0, release;
  const ble = {
    connected: false,
    onFrame: () => () => { },
    scan: () => new Promise((res) => { release = res; }),
    cancelConnect: () => { cancelled++; },
  };
  const dash = new Dashboard({ el: doc, ble });
  dash.init();
  const p = dash._toggleConnection();
  assert.equal(map.get('initConnBtn').textContent, 'Cancel');
  await dash._toggleConnection(); // second tap
  assert.equal(cancelled, 1);
  release(null);
  await p.catch(() => { });
  assert.equal(map.get('initConnBtn').textContent, 'Connect');
});

test('Dashboard: a just-changed drive mode is not flipped back by stale telemetry', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  dash._sendControl = () => Promise.resolve();
  const tel = (twd) => ({
    lights: 0, brake: false, locked: false, battery: 90, speed: 0, speedLimit: 20, speedMode: 0, unit: 0,
    twoWheelDrive: twd, ebrake: 0, zeroStart: true, cruise: false, protocol: 0x21, meter: 0x20,
    controller: 0x20, country: 3, meterSupplier: 3,
  });
  await map.get('drive2wdBtn').dispatch('click');
  dash._onTelemetry({ telemetry: tel(false) }); // scooter has not applied it yet
  assert.equal(dash.driveMode, 1);
  dash._onTelemetry({ telemetry: tel(true) });  // scooter agrees: hold released
  assert.equal(dash.driveMode, 1);
  dash._onTelemetry({ telemetry: tel(false) }); // later change on the scooter side is honoured
  assert.equal(dash.driveMode, 0);
});

test('Dashboard: tapping the drive mode that is already active sends nothing', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const sent = [];
  dash._sendControl = (c) => { sent.push(c.cmd); return Promise.resolve(); };
  await map.get('drive1wdBtn').dispatch('click');
  await map.get('drive1wdBtn').dispatch('click');
  assert.deepEqual(sent, []);
  await map.get('drive2wdBtn').dispatch('click');
  await map.get('drive2wdBtn').dispatch('click');
  await map.get('drive2wdBtn').dispatch('click');
  assert.deepEqual(sent, [0x3b]);
});

test('Dashboard: ride recorder toggle in Settings, stats render from scooter speed', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  assert.match(map.get('rideToggleBtn').textContent, /off/);
  await map.get('rideToggleBtn').dispatch('click');
  assert.match(map.get('rideToggleBtn').textContent, /ON/);
  dash.ride.stats.addSpeed(0, 1000);
  dash.ride.stats.addSpeed(7.2, 2000);
  dash._renderRide();
  assert.match(map.get('rideMax').textContent, /7\.2 km\/h/);
  await map.get('rideToggleBtn').dispatch('click');
  assert.match(map.get('rideToggleBtn').textContent, /off/);
  await map.get('rideResetBtn').dispatch('click');
  assert.equal(map.get('rideMax').textContent, '—');
});

test('Dashboard: alarm alert toggle and test button work without sensors', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  assert.equal(dash.alarmAlertOn, true); // on by default
  assert.match(map.get('guardToggleBtn').textContent, /ON/);
  await map.get('guardToggleBtn').dispatch('click');
  assert.equal(dash.alarmAlertOn, false);
  const again = makeMockDomFromHtml();
  const dash2 = new Dashboard({ el: again.doc });
  dash2.init();
  assert.equal(dash2.alarmAlertOn, globalThis.localStorage ? false : true); // an explicit "off" is kept
  await map.get('alertTestBtn').dispatch('click');
  assert.match(map.get('guardInfo').textContent, /Test alert sent via/);
});

test('Dashboard: a running alert shows the Stop banner and Stop ends it', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  await map.get('alertTestBtn').dispatch('click');
  assert.equal(map.get('alertBanner').hidden, false);
  await map.get('alertStopBtn').dispatch('click');
  assert.equal(map.get('alertBanner').hidden, true);
});

test('Dashboard: Back from the root asks for a second Back instead of a dialog', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const pushed = [];
  globalThis.history = { replaceState() {}, pushState: (s) => pushed.push(s.ix7), back() {}, state: null };
  const handlers = [];
  globalThis.window = { addEventListener: (n, f) => { if (n === 'popstate') handlers.push(f); }, close() {} };
  try {
    dash._wireHistory();
    handlers[0]({ state: { ix7: 'root' } });
    assert.equal(map.get('toast').hidden, false);
    assert.match(map.get('toast').textContent, /again/);
    assert.deepEqual(pushed.slice(-1), ['app']);
    const n = pushed.length;
    handlers[0]({ state: { ix7: 'root' } });
    assert.equal(pushed.length, n, 'second Back does not push: next Back leaves');
  } finally { delete globalThis.history; delete globalThis.window; }
});

test('Dashboard: alarm alert fires once when a locked scooter draws power in two fresh 0x21 frames', () => {
  const { doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  dash.alarmAlertOn = true;
  const logs = [];
  const tel = { locked: true };
  dash._checkAlarm(tel, { power: 5.3, current: 0.1 });
  dash._checkAlarm(tel, { power: 5.3, current: 0.1 }); // same-value but a new object: counts
  assert.equal(dash._alarmOn, true);
  const stale = { power: 5.3, current: 0.1 };
  dash._checkAlarm(tel, stale); dash._checkAlarm(tel, stale); // repeated stale object does not add hits
  assert.ok(dash._alarmAt > 0);
});


// Status frame for the cruise tests: status 0x40 = cruising, feature = cruise control enabled (byte 16 bit 6).
const cruiseFrame = (status, unit, feature = true) => parseFrame(buildFrame(0x20, 0x03, new Uint8Array([
  0, status, 0, 80, 200, 0, 0, 20, 0, 0, 0x03 | (unit << 3), feature ? 0xc0 : 0x80, 0x21, 0x20, 0x20, 0x03, 0x03, 0x0d,
])));

test('Dashboard: acceleration indicator arc goes right/green when accelerating, left/red when slowing', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const arc = map.get('accelArc');
  dash._decelKmhS = -5; dash._renderAccel();
  assert.equal(arc.getAttribute('stroke'), '#19ff8c');
  assert.match(arc.getAttribute('d'), / 0 0 1 24[67]\.\d+ 190\./); // full scale: 120 deg to the right
  dash._decelKmhS = 10; dash._renderAccel();
  assert.equal(arc.getAttribute('stroke'), '#ff4d4d');
  assert.match(arc.getAttribute('d'), / 0 0 0 7[23]\.\d+ 190\./); // saturates at 120 deg to the left
  dash._decelKmhS = 0.05; dash._renderAccel();
  assert.equal(arc.getAttribute('d'), '');
});

test('Dashboard: battery % for the range ignores load sag (highest of the last 60 s)', () => {
  const { doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const realNow = Date.now; let now = 1e6; Date.now = () => now;
  try {
    assert.equal(dash._socSteady(93), 93);
    now += 5000; assert.equal(dash._socSteady(78), 93);
    now += 70000; assert.equal(dash._socSteady(78), 78, 'old readings expire after 60 s');
  } finally { Date.now = realNow; }
});

test('Dashboard takes the wake lock again when the page becomes visible', async () => {
  const { doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { wakeLock: { async request() { return { addEventListener() {}, async release() {} }; } } },
  });
  try {
    dash.ble = { connected: true };
    wakeLock.active = false; // the browser releases it when the page is hidden
    await dash._onVisible();
    assert.equal(wakeLock.active, true);
    assert.equal(dash.gearbox.wakeLock, true);

    await wakeLock.release();
    dash.ble = { connected: false };
    await dash._onVisible();
    assert.equal(wakeLock.active, false, 'not connected: screen may sleep');
  } finally {
    await wakeLock.release();
    Object.defineProperty(globalThis, 'navigator', nav);
  }
});

test('Dashboard raw motion button records, then downloads on the second tap', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const saved = [];
  dash._saveFile = (name, text) => saved.push({ name, text });
  const btn = map.get('rawMotionBtn');

  await btn.dispatch('click');
  assert.equal(dash.ride.active, true, 'sensors must be on');
  dash.ride.stats.addMotion(1, 2, 3, 1000);
  await btn.dispatch('click');

  assert.equal(saved.length, 1);
  assert.match(saved[0].name, /^ix7-motion-.*\.csv$/);
  assert.ok(saved[0].text.includes('\n1000,1,2,3,'));
  assert.equal(dash.ride.stats.raw, null);
  assert.equal(btn.textContent, 'Record raw motion: off');
  dash.ride.stop();
});

test('Dashboard: fault banner shows the fault byte, logs only on change, and ignores the alarm Stop button', async () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const tel = (fault) => ({
    lights: 0, brake: false, locked: false, battery: 90, speed: 0, speedLimit: 20, speedMode: 0, unit: 0,
    twoWheelDrive: false, ebrake: 0, zeroStart: true, cruise: false, protocol: 0x21, meter: 0x20,
    controller: 0x20, country: 3, meterSupplier: 3, fault,
  });
  map.get('faultBanner').hidden = true; // mock ignores the hidden attribute in index.html
  const faultLogs = [];
  const origLog = debugLog.log;
  debugLog.log = (cat, msg, data) => { if (cat === 'fault') faultLogs.push(msg); };
  try {
    assert.equal(map.get('faultBanner').hidden, true);
    dash._onTelemetry({ telemetry: tel(12) });
    dash._onTelemetry({ telemetry: tel(12) });
    dash._onTelemetry({ telemetry: tel(12) });
    assert.equal(map.get('faultBanner').hidden, false);
    assert.equal(map.get('faultBanner').textContent, 'Fault code 12');
    assert.equal(faultLogs.length, 1);

    // the alarm Stop button must not clear the fault banner
    await map.get('alertStopBtn').dispatch('click');
    assert.equal(map.get('faultBanner').hidden, false);

    dash._onTelemetry({ telemetry: tel(0) });
    assert.equal(map.get('faultBanner').hidden, true);
    assert.equal(faultLogs.length, 2);

    // a connection loss clears a stale fault
    dash._onTelemetry({ telemetry: tel(14) });
    assert.equal(map.get('faultBanner').hidden, false);
    dash._showFault(0);
    assert.equal(map.get('faultBanner').hidden, true);
  } finally {
    debugLog.log = origLog;
  }
});

test('Dashboard: telemetry without a fault field keeps the fault banner hidden', () => {
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  map.get('faultBanner').hidden = true; // mock ignores the hidden attribute in index.html
  dash._onTelemetry({ telemetry: { lights: 0, speed: 0, battery: 90, speedLimit: 20, speedMode: 0, unit: 0,
    twoWheelDrive: false, ebrake: 0, zeroStart: true, cruise: false, protocol: 0x21, meter: 0x20,
    controller: 0x20, country: 3, meterSupplier: 3 } });
  assert.equal(map.get('faultBanner').hidden, true);
});

// Find my scooter: position saved only on an unintended link loss, never in demo mode, never a late fix
test('Dashboard Find my scooter: saves on link loss, not on Disconnect, demo, or a late fix after reconnect', async () => {
  const store = new Map();
  const prevLs = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let pending = null; // success callback held by the fake geolocation
  const geoCalls = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { geolocation: { getCurrentPosition: (ok) => { geoCalls.push(ok); pending = ok; } } },
  });
  try {
    const { map, doc } = makeMockDomFromHtml();
    let notify = null;
    const ble = { connected: false, connecting: false, intentionalDisconnect: false, onConnectionChange: (cb) => { notify = cb; return () => {}; } };
    const dash = new Dashboard({ ble, el: doc });
    dash.init();
    const fix = (t) => ({ coords: { latitude: 52.5, longitude: 13.4, accuracy: 8 }, timestamp: t });

    // Intentional disconnect (BLE reports the loss, but the user asked for it): no geolocation, nothing saved
    ble.intentionalDisconnect = true;
    notify(true, 'connected');
    notify(false, 'link lost');
    assert.equal(geoCalls.length, 0);

    // Demo mode: no position recorded even if a loss is reported
    ble.intentionalDisconnect = false;
    dash.demoMode = true;
    notify(false, 'link lost');
    assert.equal(geoCalls.length, 0);
    dash.demoMode = false;

    // Unintended loss: one position request, saved when it arrives in time
    notify(true, 'connected');
    notify(false, 'link lost');
    assert.equal(geoCalls.length, 1);
    pending(fix(Date.now() + 500)); // a normal request returns a little after the loss: still saved
    const saved = JSON.parse(store.get('ix7.lastSeen'));
    assert.equal(saved.lat, 52.5);
    assert.equal(saved.accuracy, 8);
    assert.match(map.get('lastSeen').textContent, /±8 m/);
    assert.equal(map.get('lastSeenLink').hidden, false);
    assert.match(map.get('lastSeenLink').href, /mlat=52\.50000/);

    // Loss, then reconnect before the position arrives: the late result must not be stored
    store.delete('ix7.lastSeen');
    notify(true, 'connected');
    notify(false, 'link lost');
    const late = pending;
    notify(true, 'connected');
    late(fix(Date.now()));
    assert.equal(store.has('ix7.lastSeen'), false);
    notify(false, 'disconnected');
  } finally {
    globalThis.localStorage = prevLs;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
  }
});

// Auto headlight after sunset (F10): once per dark period, sent before marked, never overrides a manual press.
test('Dashboard auto light: once per dark period, mark only when sent, manual press and restore win', async () => {
  const { localDateKey, darkPeriodKey } = await import('../app/sun.js');
  const store = new Map();
  const prevLs = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const realNow = Date.now;
  let now = Date.UTC(2025, 5, 21, 21, 0); // Berlin 23:00 CEST: after sunset (19:33Z)
  Date.now = () => now;
  try {
    const { doc } = makeMockDomFromHtml();
    const writes = [];
    let failNext = false;
    const ble = {
      connected: true, connecting: false, intentionalDisconnect: false,
      write: async (cmd) => { if (failNext) { failNext = false; throw new Error('boom'); } writes.push(cmd); },
      onConnectionChange: () => () => {}, onFrame: () => () => {},
    };
    const dash = new Dashboard({ ble, el: doc });
    dash.init();
    dash.connected = true;
    dash._restorePending = false;
    const pos = { lat: 52.52, lon: 13.405, day: localDateKey(now) };
    dash._autoPos = pos;
    store.set('ix7.autoLight', '1');
    const settle = () => new Promise((r) => setTimeout(r, 0));
    const key = darkPeriodKey(now, pos.lat, pos.lon);
    const reset = () => { writes.length = 0; store.delete('ix7.autoLightDay'); dash._autoLightRetryAt = 0; };
    const LIGHT = 0x33;

    // 1. Dark, light off: one "on" is sent and the period is marked.
    reset();
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.deepEqual(writes, [LIGHT]);
    assert.equal(store.get('ix7.autoLightDay'), key);
    // 2. Same period: no second send.
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.equal(writes.length, 1);
    // 3. Early morning before sunrise of the same night: still the same key, no send.
    const morning = Date.UTC(2025, 5, 22, 2, 0); // 04:00 CEST, before 04:43 sunrise
    now = morning;
    dash._autoPos = { ...pos, day: localDateKey(now) };
    assert.equal(darkPeriodKey(now, pos.lat, pos.lon), key);
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.equal(writes.length, 1, 'no second send in the early morning of the same night');
    // 4. A manual light press decides the period: no automatic send after it.
    now = Date.UTC(2025, 5, 21, 21, 0);
    dash._autoPos = pos;
    reset();
    dash._markManualLight();
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.equal(writes.length, 0, 'manual press wins');
    // 5. Light already on: nothing is sent, the period is marked.
    reset();
    dash._autoLightCheck({ lights: 0x18 });
    await settle();
    assert.equal(writes.length, 0);
    assert.equal(store.get('ix7.autoLightDay'), key);
    // 6. Failed write: not marked, retry only after 30 s.
    reset();
    failNext = true;
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.equal(store.has('ix7.autoLightDay'), false, 'not marked when not sent');
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.equal(writes.length, 0, 'no resend within 30 s');
    now += 31000;
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.deepEqual(writes, [LIGHT], 'retry after 30 s');
    // 7. Setting off, demo mode, restore pending: no send.
    store.set('ix7.autoLight', '0');
    reset();
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.equal(writes.length, 0, 'setting off');
    store.set('ix7.autoLight', '1');
    dash.demoMode = true;
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.equal(writes.length, 0, 'demo mode');
    dash.demoMode = false;
    dash._restorePending = true;
    dash._autoLightCheck({ lights: 0 });
    await settle();
    assert.equal(writes.length, 0, 'restore pending');
    // The saved manual light preference is never written by automation.
    assert.equal(store.get('ix7.prefs'), undefined);
  } finally {
    Date.now = realNow;
    globalThis.localStorage = prevLs;
  }
});

test('Dashboard: each OFF -> ON starts a new ride; the earlier history entry is kept', async () => {
  const prevStore = globalThis.localStorage;
  const mem = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) } });
  const { map, doc } = makeMockDomFromHtml();
  const dash = new Dashboard({ el: doc });
  dash.init();
  const ride = async (t0) => {
    await map.get('rideToggleBtn').dispatch('click');
    dash.ride.stats.addFix({ lat: 48, lon: 11, accuracy: 5, t: t0 });
    dash.ride.stats.addFix({ lat: 48.001, lon: 11, accuracy: 5, t: t0 + 1000 });   // ~111 m
    await map.get('rideToggleBtn').dispatch('click');
  };
  assert.match(map.get('rideHistoryToggleBtn').textContent, /off/); // default off
  await ride(1000);
  assert.equal(dash._rides.length, 0);
  await map.get('rideHistoryToggleBtn').dispatch('click');
  await ride(1000);
  await ride(100000);
  assert.equal(dash._rides.length, 2);
  assert.notEqual(dash._rides[0].id, dash._rides[1].id);
  assert.equal(dash._rides[0].distanceKm, 0.11);
  assert.equal(dash._rides[1].distanceKm, 0.11);   // not the sum of both rides
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: prevStore });
});

test('flowRate: speed follows power when consuming and deceleration on regen', () => {
  assert.equal(flowRate('consume', 0, 0), 1);
  assert.equal(flowRate('consume', 900, 0), 1.5);
  assert.equal(flowRate('consume', 1800, 0), 2.5);
  assert.equal(flowRate('consume', 2500, 0), 2.5);
  assert.equal(flowRate('regen', 0, 2.5), 1.5);
  assert.equal(flowRate('regen', 0, -1), 1);
  assert.equal(flowRate('regen', 0, undefined), 1);
  assert.equal(flowRate('idle', 500, 3), 1);
});

// Fake geolocation for the GPS speed tests.
async function withGps(run) {
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const realNow = Date.now;
  const gps = { now: 1e6, watches: 0, cleared: 0, ok: null, fail: null };
  Date.now = () => gps.now;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      geolocation: {
        watchPosition: (ok, fail) => { gps.ok = ok; gps.fail = fail; return ++gps.watches; },
        clearWatch: () => { gps.cleared++; },
        getCurrentPosition: () => {},
      },
      wakeLock: { async request() { return { addEventListener() {}, async release() {} }; } },
    },
  });
  gps.fix = (kmh, accuracy = 5) => gps.ok({ coords: { latitude: 0, longitude: 0, accuracy, speed: kmh === null ? null : kmh / 3.6 }, timestamp: gps.now });
  const { map, doc } = makeMockDomFromHtml();
  let notify = null;
  const ble = { connected: false, intentionalDisconnect: false, onConnectionChange: (cb) => { notify = cb; return () => {}; }, onFrame: () => () => {} };
  const dash = new Dashboard({ ble, el: doc });
  dash.init();
  dash.demoMode = false;
  dash._sent = [];
  dash._sendControl = async (c) => { if (c.cmd === 0x35) dash._sent.push(c.payload[0]); return true; };
  gps.link = (on) => { ble.connected = on; notify(on, on ? 'connected' : 'link lost'); };
  try {
    await wakeLock.acquire();
    await run({ gps, dash, ble, map });
  } finally {
    await wakeLock.release();
    Date.now = realNow;
    Object.defineProperty(globalThis, 'navigator', nav);
  }
}
const tele = (speed, speedMode) => ({ telemetry: { lights: 0, speed, battery: 90, speedLimit: 20, speedMode, unit: 0 }, extended: { power: 0, current: 0, voltage: 48, motorTemp: 20 } });

test('Dashboard asks for GPS on connect and stops it when the link ends', () => withGps(({ gps }) => {
  assert.equal(gps.watches, 0, 'not before the scooter is connected');
  gps.link(true);
  assert.equal(gps.watches, 1);
  gps.link(false);
  assert.equal(gps.cleared, 1);
}));

test('Dashboard: scooter drops to gear 0 at 20 km/h: GPS speed makes the app send gear 3 again', () => withGps(({ gps, dash }) => {
  gps.link(true);
  dash.gearbox.adopt(3, gps.now);
  gps.now += 5000; gps.fix(20); dash._onTelemetry(tele(20, 3));
  gps.now += 700; gps.fix(19.5); dash._onTelemetry(tele(6, 0));
  assert.deepEqual(dash._sent, [3]);
}));

test('Dashboard: without a fresh, accurate GPS speed the gearbox uses the scooter speed', async () => {
  for (const bad of [() => {}, (g) => g.fix(19.5, 100), (g) => g.fix(null), (g) => { g.fix(19.5); g.now += 3000; }]) {
    await withGps(({ gps, dash }) => {
      gps.link(true);
      dash.gearbox.adopt(3, gps.now);
      gps.now += 5000; bad(gps);
      dash._onTelemetry(tele(6, 0));
      assert.equal(dash._sent.length, 1);
      assert.ok(dash._sent[0] < 3, 'downshift, as before');
    });
  }
});

test('Dashboard: GPS denied is shown, and asked again when the app becomes visible', () => withGps(async ({ gps, dash, map }) => {
  gps.link(true);
  gps.fail({ code: 1, message: 'denied' });
  assert.match(map.get('appStatus').textContent, /location/i);
  await dash._onVisible();
  assert.equal(gps.watches, 2);
  gps.fix(10);
  assert.equal(map.get('appStatus').textContent, 'Connected');
}));

test('Dashboard shows the GPS speed at the gear limit, in auto and manual mode', async () => {
  for (const mode of ['setOpen', 'setClosed']) {
    await withGps(({ gps, dash, map }) => {
      gps.link(true);
      dash.gearbox[mode]();
      const unit = mode === 'setOpen' ? 0 : 1;
      const tele = (speed, speedMode) => ({ telemetry: { lights: 0, speed, battery: 90, speedLimit: 20, speedMode, unit }, extended: { power: 0, current: 0, voltage: 48, motorTemp: 20 } });
      const shown = () => map.get('speed').textContent;
      gps.fix(20); dash._onTelemetry(tele(20, 3));
      gps.now += 700; gps.fix(19.5); dash._onTelemetry(tele(6, 0));
      assert.equal(shown(), '19.5');
      assert.ok(dash._decelKmhS < 2, 'no false hard braking on the acceleration arc');
      gps.now += 700; gps.fix(19.5); dash._onTelemetry(tele(5.5, 0));
      assert.equal(shown(), '5.5', 'below the limit: scooter speed');
      gps.now += 700; gps.fix(23.4); dash._onTelemetry(tele(20, 3));
      assert.equal(shown(), '23.4');
      gps.now += 3000; dash._onTelemetry(tele(20, 3));
      assert.equal(shown(), '20.0', 'GPS too old');
    });
  }
});

test('Dashboard marker button: only with the debug log on, saves at once, text is optional', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const was = { enabled: debugLog.enabled, lines: debugLog.lines };
  debugLog.lines = [];
  try {
    const { map, doc } = makeMockDomFromHtml();
    const dash = new Dashboard({ el: doc });
    debugLog.setEnabled(false);
    dash.init();
    const btn = map.get('markBtn'), form = map.get('markForm'), text = map.get('markText');
    text.blur = () => text.dispatch('blur');
    const marks = () => debugLog.lines.filter((l) => l.includes('[mark]')).map((l) => l.replace(/^.*\[mark\] /, ''));
    assert.equal(btn.hidden, true);
    debugLog.setEnabled(true);
    assert.equal(btn.hidden, false);

    dash._onTelemetry(tele(12.5, 2));
    await btn.dispatch('click');
    assert.match(marks()[0], /^marker 1 .*"speed":12\.5.*"mode":2/, 'saved before any text');
    assert.equal(form.hidden, false);
    t.mock.timers.tick(2900);
    assert.equal(form.hidden, false);
    t.mock.timers.tick(200);
    assert.equal(form.hidden, true, 'closes after 3 s without focus');
    assert.equal(marks().length, 1);

    await btn.dispatch('click');
    await text.dispatch('focus');
    t.mock.timers.tick(60000);
    assert.equal(form.hidden, false, 'stays open while focused');
    text.value = ' hard kick ';
    await form.dispatch('submit', { preventDefault() {} });
    assert.equal(form.hidden, true);
    assert.equal(marks()[2], 'text for marker 2: hard kick');
    await text.dispatch('blur');
    assert.equal(marks().length, 3, 'text saved once');

    await btn.dispatch('click');
    assert.equal(text.value, '', 'empty for the next marker');
    text.value = 'bump';
    await text.dispatch('blur');
    assert.equal(marks()[4], 'text for marker 3: bump', 'leaving the field keeps the text');
  } finally {
    debugLog.setEnabled(was.enabled);
    debugLog.lines = was.lines;
  }
});

test('Dashboard test plan: counts pulls with the debug log on, keeps the counts, shows the progress', async () => {
  const prevLs = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, x) => store.set(k, String(x)), removeItem: (k) => store.delete(k) };
  const was = { enabled: debugLog.enabled, lines: debugLog.lines };
  debugLog.lines = [];
  try {
    await withGps(({ gps, dash, map }) => {
      gps.link(true);
      dash.gearbox.setClosed();
      dash.loadTestPlan({ name: 'P', steps: [{ text: 'gear 4', type: 'pull', from: 5, to: 18, mode: 'manual', gear: 4, count: 2 }] });
      const doPull = () => { for (const s of [4, 10, 15, 19]) { gps.now += 700; dash._onTelemetry({ ...tele(s, 3), telemetry: { ...tele(s, 3).telemetry, unit: 1 } }); } };
      debugLog.setEnabled(false);
      doPull();
      assert.equal(dash.plan.done[0], 0, 'no log: not counted');
      assert.equal(map.get('planBtn').hidden, true);
      debugLog.setEnabled(true);
      assert.equal(map.get('planBtn').hidden, false);
      doPull();
      assert.equal(map.get('toast').textContent, 'Step 1: 1 of 2');
      assert.equal(map.get('planBtn').textContent, 'Plan 0/1');
      assert.equal(store.get('ix7.testplan.done'), '[1]');
      doPull();
      assert.equal(map.get('planBtn').textContent, 'Plan 1/1');
      assert.ok(debugLog.lines.some((l) => l.includes('[plan] step 1: 2/2 gear 4')));
    });
    const { map, doc } = makeMockDomFromHtml();
    new Dashboard({ el: doc }).init();
    assert.equal(map.get('planBtn').textContent, 'Plan 1/1', 'after an app restart');
  } finally {
    debugLog.setEnabled(was.enabled);
    debugLog.lines = was.lines;
    globalThis.localStorage = prevLs;
  }
});

test('Layout: no height uses a bare 100dvh (Chrome keeps an old value until a rotation: bottom tiles cut off)', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.deepEqual(css.match(/^.*(?<!var\(--appH, )100dvh.*$/gm), null);
});

// Gear button ends cruise control (ride log 2026-12-22): the scooter drops to gear 0, then comes back to
// gear 3 with a lower speed than GPS showed. That jump is not the rider braking.
const step = (gps, dash, ms, gpsKmh, kmh, mode) => { gps.now += ms; gps.fix(gpsKmh); dash._onTelemetry(tele(kmh, mode)); };
const cruising20 = (gps, dash) => {
  gps.link(true);
  dash.gearbox.adopt(3, gps.now);
  step(gps, dash, 5000, 21, 20, 3);
};

test('Dashboard: after a resync the app does not shift down again (event 12:55:35)', () => withGps(({ gps, dash }) => {
  cruising20(gps, dash);
  step(gps, dash, 400, 21, 6, 0);
  step(gps, dash, 400, 19, 6, 0);
  step(gps, dash, 300, 18.9, 15.8, 3);
  step(gps, dash, 800, 17.3, 15, 3);
  assert.deepEqual(dash._sent, [3]);
  // later, real braking still shifts down
  for (const v of [12, 9, 6]) step(gps, dash, 800, v, v, 3);
  assert.ok(dash.gearbox.gear < 3);
}));

test('Dashboard: the second resync comes 1.2 s after the first, then no downshift (event 12:56:08)', () => withGps(({ gps, dash }) => {
  cruising20(gps, dash);
  step(gps, dash, 300, 19.3, 6, 0);
  step(gps, dash, 800, 21.7, 6, 0);
  assert.deepEqual(dash._sent, [3], 'not before 1.2 s');
  step(gps, dash, 500, 19, 6, 0);
  assert.deepEqual(dash._sent, [3, 3]);
  step(gps, dash, 800, 14.8, 12.7, 3);
  step(gps, dash, 700, 14.8, 15, 3);
  assert.deepEqual(dash._sent, [3, 3]);
}));

test('Dashboard: the app gives up on a resync only 2.5 s after the second try', () => withGps(({ gps, dash }) => {
  cruising20(gps, dash);
  step(gps, dash, 300, 20, 6, 0);
  step(gps, dash, 1300, 20, 6, 0);
  step(gps, dash, 2400, 20, 6, 0);
  assert.equal(dash.gearbox.gear, 3);
  step(gps, dash, 200, 20, 6, 0);
  assert.equal(dash.gearbox.gear, 0);
}));

test('Dashboard: in manual mode the gearbox follows a gear the rider selects on the scooter', () => withGps(({ gps, dash }) => {
  gps.link(true);
  dash._restorePending = false;
  dash.gearbox.setGear(2);
  dash._restoreState = () => { dash._restorePending = false; };
  const mph = (o) => ({ ...o, telemetry: { ...o.telemetry, unit: 1 } });
  dash._onTelemetry(mph(tele(0, 1)));
  assert.equal(dash.gearbox.gear, 1);
  assert.equal(dash.gearbox.mode, 'Closed');
  // a tap in the app is not overwritten by telemetry that is still old
  dash.gearbox.setGear(3);
  dash._hold('gear', 3);
  dash._onTelemetry(mph(tele(0, 1)));
  assert.equal(dash.gearbox.gear, 3);
  gps.now += 3100;
  dash._onTelemetry(mph(tele(0, 1)));
  assert.equal(dash.gearbox.gear, 1, 'the scooter did not take it');
  assert.deepEqual(dash._sent, []);
  // auto starts from the scooter's gear: no old gear is sent again
  dash.gearbox.setOpen();
  step(gps, dash, 3000, 6.4, 6.4, 1);
  assert.deepEqual(dash._sent, []);
}));

const scooter = (dash, gps) => (o = {}) => {
  gps.now += o.ms ?? 700;
  const { gear = 3, unit = 0, lights = 0, cruise = false, ebrake = 0, speed = gear === 3 ? 16 : 5, twoWheelDrive = false } = o;
  gps.fix(10);
  dash._onTelemetry({ telemetry: { lights, speed, twoWheelDrive, battery: 90, speedLimit: 20, speedMode: gear, unit, cruise, ebrake }, extended: { power: 0, current: 0, voltage: 48, motorTemp: 20 } });
};
const recorded = (dash) => { const sent = []; dash._sendControl = async (c) => { sent.push([c.cmd, c.payload[0], c.payload[1]]); return true; }; return (cmd) => sent.filter((x) => x[0] === cmd).map((x) => (cmd === 0x33 ? x[2] : x[1])); };

test('Dashboard: scooter km/h is auto mode, mph is manual mode, and the app sets the unit', () => withGps(async ({ gps, dash, map }) => {
  gps.link(true);
  const sent = recorded(dash), rx = scooter(dash, gps);
  rx({ unit: 1 });
  assert.equal(dash.gearbox.mode, 'Closed');
  rx({ unit: 0 });
  assert.equal(dash.gearbox.mode, 'Open');
  assert.deepEqual(sent(0x3c), [], 'the scooter button needs no command');
  assert.equal(map.get('speedUnit').textContent, 'km/h');
  await map.get('gearManualBtn').dispatch('click');
  assert.deepEqual(sent(0x3c), [1]);
  rx({ unit: 0 });
  assert.equal(dash.gearbox.mode, 'Closed', 'old telemetry does not undo the tap');
  rx({ unit: 1 });
  await map.get('gearAutoBtn').dispatch('click');
  assert.deepEqual(sent(0x3c), [1, 0]);
  rx({ unit: 0 });
  await map.get('mode1').dispatch('click');
  assert.deepEqual(sent(0x3c), [1, 0, 1], 'a gear tap selects manual, and mph');
}));

test('Dashboard: two light switches on the scooter within 5 s select the next recuperation level', () => withGps(async ({ gps, dash, map }) => {
  gps.link(true);
  const sent = recorded(dash), rx = scooter(dash, gps);
  rx();
  rx({ lights: 0x18 }); rx();
  assert.deepEqual(sent(0x37), [1]);
  rx({ ebrake: 1 }); rx({ lights: 0x18, ebrake: 1 }); rx({ ms: 6000, ebrake: 1 });
  assert.deepEqual(sent(0x37), [1], 'too slow');
  rx({ ms: 6000, ebrake: 1 });
  await map.get('lightBtn').dispatch('click');
  rx({ lights: 0x18, ebrake: 1 });
  rx({ ms: 3500, ebrake: 1 });
  assert.deepEqual(sent(0x37), [1], 'a switch from the app does not count');
}));

test('Dashboard: auto mode keeps cruise control off below gear 4, and on again in gear 4', () => withGps(async ({ gps, dash, map }) => {
  gps.link(true);
  const sent = recorded(dash), rx = scooter(dash, gps);
  dash.gearbox.adopt(3, gps.now);
  rx({ cruise: true });
  assert.deepEqual(sent(0x38), []);
  dash.gearbox.adopt(1, gps.now);
  rx({ gear: 1, cruise: true });
  assert.deepEqual(sent(0x38), [0]);
  rx({ gear: 1, ms: 2000 });
  assert.equal(dash.cruiseOn, true, 'the button keeps the choice');
  dash.gearbox.adopt(3, gps.now);
  rx({ ms: 2000 });
  assert.deepEqual(sent(0x38), [0, 5]);
  rx({ cruise: true });
  await map.get('cruiseBtn').dispatch('click');
  rx({ cruise: true }); rx({ ms: 4000 });
  assert.deepEqual(sent(0x38), [0, 5, 0]);
  assert.equal(dash.cruiseOn, false);
  // manual mode: no restriction
  rx({ unit: 1, cruise: true, ms: 4000 });
  rx({ gear: 1, unit: 1, cruise: true, ms: 2000 });
  assert.deepEqual(sent(0x38), [0, 5, 0]);
}));

test('Dashboard: cruise comes back after the gear button, although the scooter still reports it on for a moment', () => withGps(({ gps, dash }) => {
  gps.link(true);
  const sent = recorded(dash);
  dash.gearbox.adopt(3, gps.now);
  const f = (ms, gpsKmh, speed, speedMode, cruise) => {
    gps.now += ms; gps.fix(gpsKmh);
    dash._onTelemetry({ telemetry: { lights: 0, speed, battery: 90, speedLimit: 20, speedMode, unit: 0, cruise }, extended: { power: 0, current: 0, voltage: 48, motorTemp: 20 } });
  };
  f(5000, 21, 20, 3, true);
  f(400, 19, 6, 0, true);
  f(500, 18, 6, 0, true); // after the gear command of the frame before
  assert.deepEqual(sent(0x38), [0]);
  f(700, 18, 16, 3, true);
  f(400, 18, 16, 3, false);
  f(1600, 18, 17, 3, false);
  assert.deepEqual(sent(0x38), [0, 5]);
  assert.equal(dash.cruiseOn, true);
}));

test('Dashboard: cruise commands wait 0.5 s after a gear command, and a repeat waits 3 s', () => withGps(async ({ gps, dash }) => {
  gps.link(true);
  const sent = recorded(dash), rx = scooter(dash, gps);
  dash.gearbox.adopt(1, gps.now);
  dash._lastGearSent = gps.now + 700; // a gear command in the same moment as the next frame
  rx({ gear: 1, cruise: true });
  assert.deepEqual(sent(0x38), [], 'not together with the gear command');
  rx({ gear: 1, cruise: true, ms: 500 });
  assert.deepEqual(sent(0x38), [0]);
  rx({ gear: 1, cruise: true, ms: 2400 });
  assert.deepEqual(sent(0x38), [0], 'the scooter can take 2.4 s to show it');
  rx({ gear: 1, cruise: true, ms: 700 });
  assert.deepEqual(sent(0x38), [0, 0]);
}));

test('Dashboard: the unpark wait is long after "cruise off", short after "cruise on"', () => withGps(async ({ gps, dash }) => {
  gps.link(true);
  const sent = recorded(dash), rx = scooter(dash, gps);
  dash.gearbox.adopt(1, gps.now);
  rx({ gear: 1, cruise: true });
  dash.gearbox.adopt(3, gps.now);
  rx({ cruise: true, ms: 2000 }); // the old "on" still shows
  rx({ ms: 400 });
  rx({ ms: 700 });
  assert.deepEqual(sent(0x38), [0, 5]);
  assert.equal(dash.cruiseOn, true);
  rx({ cruise: true, ms: 800 });
  rx({ cruise: true, ms: 900 });
  rx({ ms: 300 }); // the rider switches cruise off on the scooter
  rx({ ms: 4000 });
  assert.deepEqual(sent(0x38), [0, 5]);
  assert.equal(dash.cruiseOn, false);
}));

test('Dashboard: a lost unit write is sent once more; after that the scooter decides', () => withGps(async ({ gps, dash, map }) => {
  gps.link(true);
  const sent = recorded(dash), rx = scooter(dash, gps);
  rx();
  await map.get('gearManualBtn').dispatch('click');
  rx({ ms: 3100 });
  assert.equal(dash.gearbox.mode, 'Closed');
  assert.deepEqual(sent(0x3c), [1, 1]);
  rx({ ms: 3100 });
  assert.equal(dash.gearbox.mode, 'Open');
  assert.deepEqual(sent(0x3c), [1, 1]);
}));

test('Dashboard: longer downshift wait is off by default, switches both gearboxes, survives a restart and is in the shift log', async () => {
  const prevStore = globalThis.localStorage;
  const mem = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) } });
  try {
    const start = () => {
      const { map, doc } = makeMockDomFromHtml();
      const dash = new Dashboard({ el: doc, simulator: new Simulator() });
      dash.init();
      return { dash, btn: map.get('downWaitBtn') };
    };
    const a = start();
    assert.match(a.btn.textContent, /off$/);
    assert.equal(a.dash.gearbox.longDownWait, false);
    await a.btn.dispatch('click');
    assert.match(a.btn.textContent, /ON$/);
    assert.equal(a.dash.gearbox.longDownWait, true);
    assert.equal(a.dash.simulator.gearbox.longDownWait, true);
    const b = start();
    assert.equal(b.dash.gearbox.longDownWait, true, 'kept after a restart');
    await b.btn.dispatch('click');
    assert.equal(b.dash.gearbox.longDownWait, false);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: prevStore });
  }
});

test('Dashboard: every automatic shift logs the downshift wait in use', () => withGps(async ({ gps, dash }) => {
  gps.link(true);
  recorded(dash);
  const rx = scooter(dash, gps), logged = [], orig = debugLog.log;
  debugLog.log = (cat, msg, data) => { if (cat === 'gear' && /^\d -> \d$/.test(msg)) logged.push(data.downWait); };
  try {
    dash.gearbox.longDownWait = true;
    dash.gearbox.adopt(3, gps.now - 5000);
    rx({ gear: 2, speed: 8 });
  } finally { debugLog.log = orig; }
  assert.deepEqual(logged, [2.5]);
}));
