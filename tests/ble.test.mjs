import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ble, BLE_SCAN_OPTIONS, matchesScanFilter } from '../app/ble.js';
import { buildFrame } from '../app/crc.js';
import { wakeLock } from '../app/wake-lock.js';

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function makeChar({ onlyWriteValue = false, writeDelayMs = 0 } = {}) {
  const listeners = new Map();
  let inFlight = 0;
  let maxConcurrent = 0;
  const char = {
    writes: [],
    get maxConcurrent() { return maxConcurrent; },
    get listenerCount() { return (listeners.get('characteristicvaluechanged') || []).length; },
    async startNotifications() { },
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(cb);
    },
    removeEventListener(type, cb) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter((fn) => fn !== cb));
    },
    async writeValue(data, opts) {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      if (writeDelayMs) await sleep(writeDelayMs);
      this.writes.push({ data: new Uint8Array(data), opts, method: 'writeValue' });
      inFlight--;
    },
    notify(data) {
      for (const cb of listeners.get('characteristicvaluechanged') || []) {
        cb({ target: { value: data } });
      }
    },
  };
  if (!onlyWriteValue) {
    char.writeValueWithoutResponse = async function (data) {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      if (writeDelayMs) await sleep(writeDelayMs);
      this.writes.push({ data: new Uint8Array(data), method: 'writeValueWithoutResponse' });
      inFlight--;
    };
  }
  return char;
}

function makeTransport() {
  const chars = {};
  const getCharacteristicCalls = [];
  const connectCalls = [];
  const service = {
    getCharacteristic: async (uuid) => {
      getCharacteristicCalls.push(uuid);
      const char = chars[uuid];
      if (!char) throw new Error('no characteristic 0x' + uuid.toString(16));
      return char;
    },
  };
  const transport = {
    scan: async () => ({ id: 'dev1', name: 'iX7Pro-DE' }),
    connect: async (device) => {
      connectCalls.push(device);
      return { getPrimaryService: async () => service };
    },
    disconnect: async () => { },
  };
  return { transport, chars, getCharacteristicCalls, connectCalls };
}

test('R3: BLE_SCAN_OPTIONS & matchesScanFilter accept iX7/iX4 and 0xFF60, reject others', () => {
  assert.deepStrictEqual(BLE_SCAN_OPTIONS.filters, [
    { namePrefix: 'iX7' },
    { namePrefix: 'ix7' },
    { namePrefix: 'iX4' },
    { namePrefix: 'ix4' },
    { services: [0xff60] },
  ]);
  assert.deepStrictEqual(BLE_SCAN_OPTIONS.optionalServices, [0xff60]);

  assert.equal(matchesScanFilter({ name: 'iX7Pro-DE' }), true);
  assert.equal(matchesScanFilter({ name: 'ix7-test' }), true);
  assert.equal(matchesScanFilter({ name: 'iX4-EU' }), true);
  assert.equal(matchesScanFilter({ name: 'ix4' }), true);
  assert.equal(matchesScanFilter({ name: 'Unknown', uuids: [0xff60] }), true);
  assert.equal(matchesScanFilter({ name: 'Ninebot-G30', uuids: [0xffe0] }), false);
  assert.equal(matchesScanFilter({ name: 'Other' }), false);
});

test('Web Bluetooth scan() calls navigator.bluetooth.requestDevice with filters + optionalServices', async () => {
  const calls = [];
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      bluetooth: {
        requestDevice: async (opts) => {
          calls.push(opts);
          return { id: 'web-1', name: 'iX7Pro-DE' };
        },
      },
    },
  });
  try {
    const ble = new Ble();
    const dev = await ble.scan();
    assert.equal(dev.name, 'iX7Pro-DE');
    assert.equal(calls.length, 1);
    assert.deepStrictEqual(calls[0], BLE_SCAN_OPTIONS);
  } finally {
    if (desc) Object.defineProperty(globalThis, 'navigator', desc);
  }
});

test('Web Bluetooth real device.gatt.connect() + gattserverdisconnected reconnect without duplicate listeners', async () => {
  const notifyChar = makeChar();
  const writeChar = makeChar();
  const devListeners = new Map();
  let gattConnectCount = 0;

  const device = {
    id: 'wb-1',
    name: 'iX7Pro-DE',
    addEventListener(type, cb) {
      if (!devListeners.has(type)) devListeners.set(type, []);
      devListeners.get(type).push(cb);
    },
    removeEventListener(type, cb) {
      const arr = devListeners.get(type) || [];
      devListeners.set(type, arr.filter((fn) => fn !== cb));
    },
    dispatchDisconnected() {
      for (const cb of [...(devListeners.get('gattserverdisconnected') || [])]) cb();
    },
    gatt: {
      connected: true,
      connect: async () => {
        gattConnectCount++;
        return {
          getPrimaryService: async (uuid) => {
            assert.equal(uuid, 0xff60);
            return {
              getCharacteristic: async (cuuid) => {
                if (cuuid === 0xff61) return notifyChar;
                if (cuuid === 0xff62) return writeChar;
                throw new Error('unexpected char');
              },
            };
          },
          disconnect: () => { },
        };
      },
      disconnect: () => { },
    },
  };

  const ble = new Ble({ reconnectBaseMs: 20, heartbeatMs: 5000 });
  await ble.connect(device);
  assert.equal(ble.connected, true);
  assert.equal(gattConnectCount, 1);
  assert.equal((devListeners.get('gattserverdisconnected') || []).length, 1);
  assert.equal(notifyChar.listenerCount, 1);

  // Trigger gattserverdisconnected -> reconnects cleanly without accumulating listeners
  device.dispatchDisconnected();
  assert.equal(ble.connected, false);
  await sleep(60);
  assert.equal(ble.connected, true);
  assert.equal(gattConnectCount, 2);
  assert.equal((devListeners.get('gattserverdisconnected') || []).length, 1);
  assert.equal(notifyChar.listenerCount, 1);

  await ble.disconnect();
  assert.equal((devListeners.get('gattserverdisconnected') || []).length, 0);
  assert.equal(notifyChar.listenerCount, 0);
});

test('connect routes writes to 0xFF62 and enables notifications on 0xFF61', async () => {
  const { transport, chars, getCharacteristicCalls } = makeTransport();
  chars[0xff61] = makeChar();
  chars[0xff62] = makeChar();
  const ble = new Ble({ transport, heartbeatMs: 5000 });
  const device = await ble.scan();
  await ble.connect(device);
  assert.equal(ble.connected, true);
  assert.equal(ble.writeChar, chars[0xff62]);
  assert.deepStrictEqual(getCharacteristicCalls, [0xff61, 0xff62]);
  assert.equal(chars[0xff61].listenerCount, 1);
  await ble.disconnect();
});

test('connect falls back to mirror 0xFF63', async () => {
  const { transport, chars, getCharacteristicCalls } = makeTransport();
  chars[0xff61] = makeChar();
  chars[0xff63] = makeChar();
  const ble = new Ble({ transport, heartbeatMs: 5000 });
  await ble.connect(await ble.scan());
  assert.equal(ble.writeChar, chars[0xff63]);
  assert.deepStrictEqual(getCharacteristicCalls, [0xff61, 0xff62, 0xff63]);
  await ble.disconnect();
});

test('write queue serializes concurrent writes (no concurrent writeValueWithoutResponse) + read-back confirmation', async () => {
  const { transport, chars } = makeTransport();
  chars[0xff61] = makeChar();
  chars[0xff62] = makeChar({ writeDelayMs: 10 });
  const ble = new Ble({ transport, heartbeatMs: 5000 });
  await ble.connect(await ble.scan());

  const p1 = ble.write(0x32, 0x02, [0x02]);
  const p2 = ble.write(0x35, 0x02, [0x01, 0]);
  const p3 = ble.write(0x38, 0x02, [5, 3]);

  await sleep(50);
  assert.equal(chars[0xff62].maxConcurrent, 1, 'writes must be strictly serialized');
  assert.equal(chars[0xff62].writes.length, 3);
  assert.equal(chars[0xff62].writes[0].method, 'writeValueWithoutResponse');
  assert.equal(chars[0xff62].writes[0].data[2], 0x32);
  assert.equal(chars[0xff62].writes[1].data[2], 0x35);
  assert.equal(chars[0xff62].writes[2].data[2], 0x38);

  chars[0xff61].notify(buildFrame(0x32, 0x05, []));
  await p1;
  chars[0xff61].notify(buildFrame(0x35, 0x05, []));
  await p2;
  chars[0xff61].notify(buildFrame(0x38, 0x05, []));
  await p3;
  await ble.disconnect();
});

test('write rejects on confirmation timeout and when not connected', async () => {
  const { transport, chars } = makeTransport();
  chars[0xff61] = makeChar();
  chars[0xff62] = makeChar();
  const ble = new Ble({ transport, confirmTimeoutMs: 30, heartbeatMs: 5000 });
  await assert.rejects(ble.write(0x32, 0x02, [0x02]), /not connected/);

  await ble.connect(await ble.scan());
  await assert.rejects(ble.write(0x32, 0x02, [0x02]), /confirmation timeout/);
  await ble.disconnect();
});

test('heartbeat sends 0x10 TYPE 0x01 [] periodically', async () => {
  const { transport, chars } = makeTransport();
  chars[0xff61] = makeChar();
  chars[0xff62] = makeChar();
  const ble = new Ble({ transport, heartbeatMs: 25, confirmTimeoutMs: 100 });
  await ble.connect(await ble.scan());
  await sleep(70);
  await ble.disconnect();
  const heartbeats = chars[0xff62].writes.filter((w) => w.data[2] === 0x10);
  assert.ok(heartbeats.length >= 1, 'heartbeat must send 0x10');
  assert.equal(heartbeats[0].data[3], 0x01); // QUERY_TYPE 0x01
  assert.equal(heartbeats[0].data[4], 0); // LEN = 0
});

test('wakeLock acquired on connect and released on disconnect', async () => {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let released = false;
  let requested = 0;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      wakeLock: {
        request: async (kind) => {
          assert.equal(kind, 'screen');
          requested++;
          return {
            addEventListener() { },
            release: async () => { released = true; },
          };
        },
      },
    },
  });
  try {
    const { transport, chars } = makeTransport();
    chars[0xff61] = makeChar();
    chars[0xff62] = makeChar();
    const ble = new Ble({ transport, heartbeatMs: 5000 });
    await ble.connect(await ble.scan());
    assert.equal(requested, 1);
    assert.equal(wakeLock.active, true);
    await ble.disconnect();
    assert.equal(released, true);
    assert.equal(wakeLock.active, false);
  } finally {
    await wakeLock.release();
    if (desc) Object.defineProperty(globalThis, 'navigator', desc);
  }
});

test('onFrame receives parsed frames; bad frames are ignored', async () => {
  const { transport, chars } = makeTransport();
  chars[0xff61] = makeChar();
  chars[0xff62] = makeChar();
  const ble = new Ble({ transport, heartbeatMs: 5000 });
  await ble.connect(await ble.scan());
  const received = [];
  const unsub = ble.onFrame((frame) => received.push(frame));
  chars[0xff61].notify(buildFrame(0x62, 0x04, [0x06, 0x14]));
  assert.equal(received.length, 1);
  assert.equal(received[0].cmd, 0x62);
  chars[0xff61].notify(new Uint8Array([0x00, 0x00]));
  assert.equal(received.length, 1);
  unsub();
  chars[0xff61].notify(buildFrame(0x62, 0x04, [0x06, 0x14]));
  assert.equal(received.length, 1);
  await ble.disconnect();
});
