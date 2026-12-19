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

function makeGattDevice({
  initialConnected = false,
  notifyChar = makeChar(),
  writeChar = makeChar(),
  failAt = null,
  onStartNotifications = null,
  onGetPrimaryService = null,
} = {}) {
  const devListeners = new Map();
  const events = [];
  let gattDisconnectCalls = 0;
  let serverDisconnectCalls = 0;
  let connectCalls = 0;

  const service = {
    async getCharacteristic(uuid) {
      if (uuid === 0xff61) {
        if (failAt === 'getCharacteristic61') throw new Error('getCharacteristic 0xFF61 failed');
        return notifyChar;
      }
      if (uuid === 0xff62) {
        if (failAt === 'getCharacteristic62') throw new Error('getCharacteristic 0xFF62 failed');
        return writeChar;
      }
      throw new Error('no characteristic 0x' + uuid.toString(16));
    },
  };

  if (onStartNotifications) {
    const origStart = notifyChar.startNotifications.bind(notifyChar);
    notifyChar.startNotifications = async () => {
      events.push('startNotifications');
      await onStartNotifications(notifyChar);
      return origStart();
    };
  }

  const origAdd = notifyChar.addEventListener.bind(notifyChar);
  notifyChar.addEventListener = (type, cb) => {
    events.push(`addEventListener:${type}`);
    return origAdd(type, cb);
  };

  const server = {
    async getPrimaryService(uuid) {
      if (onGetPrimaryService) await onGetPrimaryService();
      if (failAt === 'getPrimaryService') throw new Error('getPrimaryService failed');
      assert.equal(uuid, 0xff60);
      return service;
    },
    async disconnect() {
      serverDisconnectCalls++;
      events.push('server.disconnect');
    },
  };

  const gatt = {
    connected: initialConnected,
    async connect() {
      connectCalls++;
      events.push('gatt.connect');
      if (failAt === 'connect') throw new Error('gatt.connect failed');
      gatt.connected = true;
      return server;
    },
    disconnect() {
      gattDisconnectCalls++;
      events.push('gatt.disconnect');
      gatt.connected = false;
    },
  };

  const device = {
    id: 'wb-stub',
    name: 'iX7Pro-DE',
    gatt,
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
    listenerCount(type) {
      return (devListeners.get(type) || []).length;
    },
  };

  return {
    device,
    notifyChar,
    writeChar,
    events,
    get disconnectCalls() { return gattDisconnectCalls; },
    get serverDisconnectCalls() { return serverDisconnectCalls; },
    get connectCalls() { return connectCalls; },
  };
}

test('R5: partial-connect cleanup on getPrimaryService, getCharacteristic(0xFF61), and startNotifications failure', async () => {
  for (const stage of ['getPrimaryService', 'getCharacteristic61', 'startNotifications']) {
    const notifyChar = makeChar();
    if (stage === 'startNotifications') {
      notifyChar.startNotifications = async () => { throw new Error('startNotifications failed'); };
    }
    const stub = makeGattDevice({ failAt: stage, notifyChar });
    const ble = new Ble({ connectAttempts: 1, connectRetryMs: 0, heartbeatMs: 5000 });

    let detachSpyCount = 0;
    const origDetach = ble._detachListeners.bind(ble);
    ble._detachListeners = () => {
      detachSpyCount++;
      return origDetach();
    };

    await assert.rejects(ble.connect(stub.device));
    assert.ok(stub.disconnectCalls >= 1, `${stage}: disconnect must be called`);
    assert.ok(detachSpyCount >= 1, `${stage}: _detachListeners must be called`);
    assert.equal(ble.connected, false);
    assert.equal(ble.connecting, false);
    assert.equal(ble.server, null);
    assert.equal(ble.notifyChar, null);
    assert.equal(ble.writeChar, null);
    assert.equal(stub.device.listenerCount('gattserverdisconnected'), 0);
    assert.equal(notifyChar.listenerCount, 0);
  }
});

test('R6: onLinkLost() cleans up mid-connect when gattserverdisconnected fires in flight', async () => {
  let releaseStart;
  const startGate = new Promise((res) => { releaseStart = res; });
  const stub = makeGattDevice({
    onStartNotifications: async () => {
      await startGate;
    },
  });
  const ble = new Ble({ connectAttempts: 1, connectRetryMs: 0, heartbeatMs: 5000 });

  const connectPromise = ble.connect(stub.device);
  // Let connect reach startNotifications()
  await sleep(10);
  assert.equal(ble.connecting, true);
  assert.equal(ble.connected, false);
  assert.equal(stub.device.listenerCount('gattserverdisconnected'), 1);
  assert.equal(stub.notifyChar.listenerCount, 1);

  // Dispatch link loss while connect is still in flight
  stub.device.dispatchDisconnected();

  // Immediately detached and partial state cleared
  assert.equal(stub.device.listenerCount('gattserverdisconnected'), 0);
  assert.equal(stub.notifyChar.listenerCount, 0);
  assert.equal(ble.connected, false);
  assert.equal(ble.server, null);
  assert.equal(ble.notifyChar, null);
  assert.equal(ble.writeChar, null);

  releaseStart();
  await assert.rejects(connectPromise, /disconnected during connect/);
  assert.equal(ble.connected, false);
  assert.equal(ble.connecting, false);
});

test('R7: stale-connection guard disconnects existing GATT connection before connecting', async () => {
  const stub = makeGattDevice({ initialConnected: true });
  const ble = new Ble({ connectAttempts: 1, heartbeatMs: 5000 });
  await ble.connect(stub.device);

  assert.equal(ble.connected, true);
  assert.equal(stub.connectCalls, 1);
  const discIdx = stub.events.indexOf('gatt.disconnect');
  const connIdx = stub.events.indexOf('gatt.connect');
  assert.ok(discIdx >= 0, 'device.gatt.disconnect() must be called');
  assert.ok(connIdx > discIdx, 'gatt.disconnect() must happen before gatt.connect()');
  await ble.disconnect();
});

test('R8 & R9: listener attached before startNotifications, premature 0x20/0x21 frames dropped, listener removed on failure', async () => {
  const received = [];
  const stub = makeGattDevice({
    onStartNotifications: async (char) => {
      // Push premature 0x20 and 0x21 frames before connect() finishes
      char.notify(buildFrame(0x20, 0x03, new Uint8Array([0, 0, 0, 90])));
      char.notify(buildFrame(0x21, 0x03, new Uint8Array([0, 0, 0, 0])));
    },
  });
  const ble = new Ble({ connectAttempts: 1, heartbeatMs: 5000 });
  ble.onFrame((f) => received.push(f));
  // Seed a pending write entry to ensure premature frames cannot match pending writes
  const pendingSentinel = { frame: buildFrame(0x20, 0x01, []), resolve: () => { throw new Error('must not resolve'); }, reject: () => {}, timer: null };
  ble.pending.push(pendingSentinel);

  await ble.connect(stub.device);
  ble.pending.length = 0;

  const addIdx = stub.events.indexOf('addEventListener:characteristicvaluechanged');
  const startIdx = stub.events.indexOf('startNotifications');
  assert.ok(addIdx >= 0 && startIdx > addIdx, 'characteristicvaluechanged listener must be attached before startNotifications()');
  assert.equal(received.length, 0, 'premature frames while !connected must be dropped');
  await ble.disconnect();

  // Also check listener is removed if startNotifications fails after premature frame
  const failChar = makeChar();
  failChar.startNotifications = async () => {
    failChar.notify(buildFrame(0x20, 0x03, new Uint8Array([0, 0, 0, 90])));
    throw new Error('CCCD write failed');
  };
  const failStub = makeGattDevice({ notifyChar: failChar });
  const ble2 = new Ble({ connectAttempts: 1, heartbeatMs: 5000 });
  ble2.onFrame((f) => received.push(f));
  await assert.rejects(ble2.connect(failStub.device), /CCCD write failed/);
  assert.equal(received.length, 0);
  assert.equal(failChar.listenerCount, 0);
});

test('R10: _writeRaw falls back to writeValue(data) on TypeError when writeValueWithoutResponse absent', async () => {
  const { transport, chars } = makeTransport();
  chars[0xff61] = makeChar();
  const writeChar = makeChar({ onlyWriteValue: true });
  const origWriteValue = writeChar.writeValue.bind(writeChar);
  writeChar.writeValue = async (data, opts) => {
    if (opts && opts.writeType === 'write-without-response') {
      throw new TypeError('Unsupported options');
    }
    return origWriteValue(data, opts);
  };
  chars[0xff62] = writeChar;

  const ble = new Ble({ transport, heartbeatMs: 5000, confirmTimeoutMs: 100 });
  await ble.connect(await ble.scan());

  const p = ble.write(0x33, 0x02, [0, 250, 0, 0, 0, 0]);
  await sleep(10);
  assert.equal(writeChar.writes.length, 1);
  assert.equal(writeChar.writes[0].method, 'writeValue');
  assert.equal(writeChar.writes[0].opts, undefined);
  chars[0xff61].notify(buildFrame(0x33, 0x05, []));
  await p;

  // Non-TypeError must not fall back
  writeChar.writeValue = async () => { throw new Error('GATT Error'); };
  await assert.rejects(ble.write(0x33, 0x02, [0, 0, 0, 0, 0, 0]), /GATT Error/);
  await ble.disconnect();
});

test('connect() retries transient failures and succeeds within connectAttempts', async () => {
  let attempts = 0;
  const stub = makeGattDevice({
    onGetPrimaryService: async () => {
      attempts++;
      if (attempts < 3) throw new Error(`transient error ${attempts}`);
    },
  });
  const ble = new Ble({ connectAttempts: 3, connectRetryMs: 5, heartbeatMs: 5000 });
  await ble.connect(stub.device);

  assert.equal(attempts, 3);
  assert.equal(stub.connectCalls, 3);
  assert.equal(stub.disconnectCalls, 2);
  assert.equal(stub.serverDisconnectCalls, 2);
  assert.equal(ble.connected, true);
  assert.equal(stub.device.listenerCount('gattserverdisconnected'), 1);
  assert.equal(stub.notifyChar.listenerCount, 1);
  await ble.disconnect();
});

test('connect() re-throws last error after max connectAttempts with clean teardown', async () => {
  let attempts = 0;
  const stub = makeGattDevice({
    onGetPrimaryService: async () => {
      attempts++;
      throw new Error(`persistent failure ${attempts}`);
    },
  });
  const ble = new Ble({ connectAttempts: 3, connectRetryMs: 5, heartbeatMs: 5000 });

  await assert.rejects(ble.connect(stub.device), /persistent failure 3/);
  assert.equal(attempts, 3);
  assert.equal(stub.connectCalls, 3);
  assert.equal(stub.disconnectCalls, 3);
  assert.equal(stub.serverDisconnectCalls, 3);
  assert.equal(ble.connected, false);
  assert.equal(ble.connecting, false);
  assert.equal(ble.server, null);
  assert.equal(stub.device.listenerCount('gattserverdisconnected'), 0);
  assert.equal(stub.notifyChar.listenerCount, 0);
});

test('hanging gatt.connect() times out, is aborted with gatt.disconnect() and retried', async () => {
  let calls = 0, disconnects = 0;
  const device = {
    addEventListener() { }, removeEventListener() { },
    gatt: {
      connected: false,
      connect() { calls++; return new Promise(() => { }); }, // never settles
      disconnect() { disconnects++; },
    },
  };
  const ble = new Ble({ connectTimeoutMs: 30, connectRetryMs: 0, connectAttempts: 2 });
  await assert.rejects(() => ble.connect(device), /timeout/);
  assert.equal(calls, 2);
  assert.ok(disconnects >= 2);
  assert.equal(ble.connecting, false);
});

test('cancelConnect() aborts a running connect', async () => {
  let disconnects = 0;
  const device = {
    addEventListener() { }, removeEventListener() { },
    gatt: { connected: false, connect: () => new Promise(() => { }), disconnect() { disconnects++; } },
  };
  const ble = new Ble({ connectTimeoutMs: 60, connectRetryMs: 0, connectAttempts: 3 });
  const p = ble.connect(device);
  await sleep(10);
  ble.cancelConnect();
  await assert.rejects(() => p);
  assert.equal(ble.connecting, false);
  assert.ok(disconnects >= 1);
});

test('hanging startNotifications() times out and the connect is retried', async () => {
  let starts = 0, disconnects = 0;
  const char = {
    addEventListener() { }, removeEventListener() { },
    startNotifications() { starts++; return starts === 1 ? new Promise(() => { }) : Promise.resolve(); },
    writeValueWithoutResponse: async () => { },
  };
  const service = { getCharacteristic: async () => char };
  const server = { connected: true, getPrimaryService: async () => service, disconnect() { disconnects++; } };
  const device = {
    addEventListener() { }, removeEventListener() { },
    gatt: { connected: false, connect: async () => server, disconnect() { disconnects++; } },
  };
  const ble = new Ble({ notifyTimeoutMs: 30, connectRetryMs: 0, connectAttempts: 2 });
  await ble.connect(device);
  assert.equal(starts, 2);
  assert.ok(disconnects >= 1);
  assert.equal(ble.connected, true);
  await ble.disconnect();
});

test('connect retries without a cap until it works, and reports each attempt', async () => {
  let tries = 0;
  const char = {
    addEventListener() { }, removeEventListener() { },
    startNotifications: async () => { },
    writeValueWithoutResponse: async () => { },
  };
  const server = { connected: true, getPrimaryService: async () => ({ getCharacteristic: async () => char }), disconnect() { } };
  const device = {
    addEventListener() { }, removeEventListener() { },
    gatt: { connected: false, connect: async () => { if (++tries < 8) throw new Error('nope'); return server; }, disconnect() { } },
  };
  const ble = new Ble({ connectRetryMs: 0 });
  const seen = [];
  ble.onConnectProgress = (n) => seen.push(n);
  await ble.connect(device);
  assert.equal(tries, 8);
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8]);
  await ble.disconnect();
});


test('rx log: every changed frame (incl. 0x20/0x21) is captured raw; identical repeats are not', async () => {
  const { debugLog } = await import('../app/debuglog.js');
  debugLog.enabled = true; debugLog.lines = [];
  const ble = new Ble();
  ble.connected = true;
  const f1 = buildFrame(0x20, 0x03, new Uint8Array(18));
  const p2 = new Uint8Array(18); p2[2] = 0x04;
  const f2 = buildFrame(0x20, 0x03, p2);
  ble._onFrame(f1); ble._onFrame(f1); ble._onFrame(f2);
  const rx = debugLog.lines.filter((l) => l.includes('[rx] cmd=0x20'));
  assert.equal(rx.length, 2);
  debugLog.enabled = false; debugLog.lines = [];
});
