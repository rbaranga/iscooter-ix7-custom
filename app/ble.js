// BLE link layer for iScooter iX7/iX4 (GATT 0xFF60, notify 0xFF61, write 0xFF62,
// mirror 0xFF63, WriteNoRsp). Frames per crc.js. Opcode table per controls.js.
// Works with Web Bluetooth (HTTPS) or a stub transport (tests, simulator).
//
// transport interface:
//   scan() -> device
//   connect(device) -> server { getPrimaryService(uuid) -> service }
//   service.getCharacteristic(uuid) -> char {
//     startNotifications(),
//     addEventListener('characteristicvaluechanged', listener),
//     writeValue(data, {writeType:'write-without-response'}) |
//     writeValueWithoutResponse(data)
//   }

import { buildFrame, parseFrame } from './crc.js';
import { OP, QUERY_TYPE } from './controls.js';
import { wakeLock } from './wake-lock.js';
import { debugLog } from './debuglog.js';

const hex = (u8) => Array.from(u8, (x) => x.toString(16).padStart(2, '0')).join('');

const HEARTBEAT_MS = 1000;
const CONFIRM_TIMEOUT_MS = 2000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const CONNECT_TIMEOUT_MS = 12000;
const CONNECT_KICK_MS = 2500;
const STEP_TIMEOUT_MS = 6000;
const NOTIFY_TIMEOUT_MS = 3000;
const CONNECT_ATTEMPTS = 5;
const CONNECT_RETRY_MS = 200;
export const SERVICE_UUID = 0xff60;
export const NOTIFY_UUID = 0xff61;
export const WRITE_UUID = 0xff62;
export const WRITE_MIRROR_UUID = 0xff63;

export const BLE_SCAN_OPTIONS = {
  filters: [
    { namePrefix: 'iX7' },
    { namePrefix: 'ix7' },
    { namePrefix: 'iX4' },
    { namePrefix: 'ix4' },
    { services: [SERVICE_UUID] },
  ],
  optionalServices: [SERVICE_UUID],
};

export function matchesScanFilter(device) {
  if (!device) return false;
  const name = typeof device.name === 'string' ? device.name : '';
  const uuids = Array.isArray(device.uuids) ? device.uuids : (Array.isArray(device.services) ? device.services : []);
  return BLE_SCAN_OPTIONS.filters.some((f) => {
    if (f.namePrefix) return name.startsWith(f.namePrefix);
    if (f.services) return f.services.some((s) => uuids.includes(s));
    return false;
  });
}

export class Ble {
  constructor({
    transport,
    reconnectBaseMs = RECONNECT_BASE_MS,
    confirmTimeoutMs = CONFIRM_TIMEOUT_MS,
    heartbeatMs = HEARTBEAT_MS,
    connectAttempts = CONNECT_ATTEMPTS,
    connectRetryMs = CONNECT_RETRY_MS,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    connectKickMs = CONNECT_KICK_MS,
    stepTimeoutMs = STEP_TIMEOUT_MS,
    notifyTimeoutMs = NOTIFY_TIMEOUT_MS,
  } = {}) {
    this.transport = transport || null;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectDelay = reconnectBaseMs;
    this.confirmTimeoutMs = confirmTimeoutMs;
    this.heartbeatMs = heartbeatMs;
    this.connectAttempts = connectAttempts;
    this.connectRetryMs = connectRetryMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.connectKickMs = connectKickMs;
    this.stepTimeoutMs = stepTimeoutMs;
    this.notifyTimeoutMs = notifyTimeoutMs;

    this.device = null;
    this.server = null;
    this.writeChar = null;
    this.notifyChar = null;
    this.connected = false;
    this.connecting = false;
    this.intentionalDisconnect = false;
    this._linkLostDuringConnect = false;

    this.queue = [];
    this.pending = []; // write confirmations awaiting ACK
    this.listeners = new Set();
    this.connectionListeners = new Set();
    this._writing = false;
    this._boundFrame = null;
    this._boundDisconnected = null;

    this.heartbeatTimer = null;
    this.reconnectTimer = null;
  }

  setTransport(transport) { this.transport = transport; }

  onConnectionChange(cb) {
    this.connectionListeners.add(cb);
    return () => this.connectionListeners.delete(cb);
  }

  _notifyConnection(connected, reason) {
    this.connectionListeners.forEach((cb) => {
      try { cb(connected, reason); } catch { /* non-fatal */ }
    });
  }

  async scan() {
    debugLog.log('ble', 'scan: requesting device');
    if (this.transport && typeof this.transport.scan === 'function') {
      return this.transport.scan();
    }
    if (typeof navigator !== 'undefined' && navigator.bluetooth) {
      try {
        const dev = await navigator.bluetooth.requestDevice(BLE_SCAN_OPTIONS);
        debugLog.log('ble', 'scan: picked device', { name: dev && dev.name, id: dev && dev.id });
        return dev;
      } catch (err) {
        debugLog.log('ble', 'scan: failed', `${err.name}: ${err.message}`);
        throw err;
      }
    }
    throw new Error('Web Bluetooth is not available and no transport was provided');
  }

  _detachListeners() {
    if (this.notifyChar && this._boundFrame && typeof this.notifyChar.removeEventListener === 'function') {
      try { this.notifyChar.removeEventListener('characteristicvaluechanged', this._boundFrame); } catch { /* ignore */ }
    }
    if (this.device && this._boundDisconnected && typeof this.device.removeEventListener === 'function') {
      try { this.device.removeEventListener('gattserverdisconnected', this._boundDisconnected); } catch { /* ignore */ }
    }
    this._boundFrame = null;
    this._boundDisconnected = null;
  }

  async _cleanupPartial(device = this.device) {
    this.connected = false;
    this._stopHeartbeat();
    this._detachListeners();
    if (this.server && typeof this.server.disconnect === 'function') {
      try { await this.server.disconnect(); } catch { /* ignore */ }
    }
    if (device && device.gatt && device.gatt !== this.server && typeof device.gatt.disconnect === 'function') {
      try { device.gatt.disconnect(); } catch { /* ignore */ }
    } else if (this.transport && typeof this.transport.disconnect === 'function' && (!this.server || typeof this.server.disconnect !== 'function')) {
      try { await this.transport.disconnect(); } catch { /* ignore */ }
    }
    this.server = null;
    this.writeChar = null;
    this.notifyChar = null;
  }

  // gatt.connect() can hang for minutes (scooter still held by another link). Abort it after
  // connectTimeoutMs: disconnect() cancels the pending connect, then the retry loop tries again.
  _withTimeout(promise, device) {
    const ms = this.connectTimeoutMs;
    if (!(ms > 0)) return promise;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        debugLog.log('ble', `gatt connect timeout after ${ms} ms`);
        try { device.gatt.disconnect(); } catch { /* ignore */ }
        reject(new Error('GATT connect timeout'));
      }, ms);
      promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  }

  // Chrome on Android can leave gatt.connect() pending although the link is up and services are
  // found (the scooter streams notifications at once and Chrome trips over them; seen in logcat).
  // A second connect() call on the same device, a few seconds later, completes it - the same effect
  // as the old accidental double tap. Whichever call settles first wins.
  _connectWithKick(device) {
    const first = device.gatt.connect();
    if (!(this.connectKickMs > 0)) return first;
    return new Promise((resolve, reject) => {
      let done = false;
      const ok = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
      const bad = (e) => { if (!done) { done = true; clearTimeout(t); reject(e); } };
      const t = setTimeout(() => {
        if (done) return;
        debugLog.log('ble', 'gatt connect still pending: second connect() call');
        try { device.gatt.connect().then(ok, bad); } catch (e) { bad(e); }
      }, this.connectKickMs);
      first.then(ok, bad);
    });
  }

  // Time-limit one GATT step. On timeout the link is dropped so the retry loop starts clean.
  _step(promise, label, device, ms = this.stepTimeoutMs) {
    if (!(ms > 0)) return promise;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        debugLog.log('ble', `${label} timeout after ${ms} ms`);
        try { device.gatt.disconnect(); } catch { /* ignore */ }
        reject(new Error(`${label} timeout`));
      }, ms);
      promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  }

  // User taps Connect again while connecting: abort the running attempt.
  cancelConnect() {
    if (!this.connecting) return;
    debugLog.log('ble', 'connect cancelled by user');
    this.intentionalDisconnect = true;
    const gatt = this.device && this.device.gatt;
    if (gatt && typeof gatt.disconnect === 'function') { try { gatt.disconnect(); } catch { /* ignore */ } }
  }

  async _connectOnce(device) {
    const useTransport = this.transport && typeof this.transport.connect === 'function';
    const useGatt = !useTransport && device.gatt && typeof device.gatt.connect === 'function';
    if (!useTransport && !useGatt) {
      throw new Error('no BLE transport');
    }

    // Stale-connection guard: disconnect pre-existing GATT link before reconnecting
    if (device.gatt && device.gatt.connected === true) {
      if (typeof device.gatt.disconnect === 'function') {
        try { await device.gatt.disconnect(); } catch { /* ignore */ }
      }
      await new Promise((res) => setTimeout(res, 0));
      if (this.intentionalDisconnect) {
        throw new Error('disconnected');
      }
    }

    if (typeof device.addEventListener === 'function') {
      this._boundDisconnected = () => this.onLinkLost();
      device.addEventListener('gattserverdisconnected', this._boundDisconnected);
    }

    debugLog.log('ble', 'gatt connect…');
    this.server = useTransport
      ? await this.transport.connect(device)
      : await this._withTimeout(this._connectWithKick(device), device);
    if (this._linkLostDuringConnect || this.intentionalDisconnect) {
      throw new Error('GATT server disconnected during connect');
    }

    const service = await this._step(this.server.getPrimaryService(SERVICE_UUID), 'getPrimaryService', device);
    if (this._linkLostDuringConnect || this.intentionalDisconnect) {
      throw new Error('GATT server disconnected during connect');
    }

    this.notifyChar = await this._step(service.getCharacteristic(NOTIFY_UUID), 'getCharacteristic', device);
    if (this._linkLostDuringConnect || this.intentionalDisconnect) {
      throw new Error('GATT server disconnected during connect');
    }

    this._boundFrame = (ev) => this._onFrame(ev && ev.target ? ev.target.value : ev);
    this.notifyChar.addEventListener('characteristicvaluechanged', this._boundFrame);
    // Seen on Android/Chrome: the scooter streams its first notification right after the CCCD write
    // and Chrome sometimes never completes the call. A timeout turns that into a normal retry.
    await this._step(this.notifyChar.startNotifications(), 'startNotifications', device, this.notifyTimeoutMs);
    if (this._linkLostDuringConnect || this.intentionalDisconnect) {
      throw new Error('GATT server disconnected during connect');
    }

    try {
      this.writeChar = await service.getCharacteristic(WRITE_UUID);
    } catch (err) {
      if (this._linkLostDuringConnect || this.intentionalDisconnect) {
        throw new Error('GATT server disconnected during connect');
      }
      this.writeChar = await service.getCharacteristic(WRITE_MIRROR_UUID); // mirror accepted
    }
    if (this._linkLostDuringConnect || this.intentionalDisconnect) {
      throw new Error('GATT server disconnected during connect');
    }

    debugLog.log('ble', 'characteristics ready, acquiring wake lock');
    await wakeLock.acquire();
    if (this._linkLostDuringConnect || this.intentionalDisconnect) {
      await wakeLock.release();
      throw new Error('GATT server disconnected during connect');
    }

    this.connected = true;
    debugLog.log('ble', 'connected');
    this.reconnectDelay = this.reconnectBaseMs;
    this._startHeartbeat();
    this._processQueue();
    this._notifyConnection(true, 'connected');
  }

  async connect(device) {
    if (!device) {
      throw new Error('no BLE device');
    }
    if (this.connecting) {
      debugLog.log('ble', 'connect ignored: attempt already running');
      throw new Error('connect already in progress');
    }
    const hasTransport = this.transport && typeof this.transport.connect === 'function';
    const hasGatt = device.gatt && typeof device.gatt.connect === 'function';
    if (!hasTransport && !hasGatt) {
      throw new Error('no BLE transport');
    }

    this._stopReconnect();
    this._detachListeners();
    if (this._boundDisconnected && typeof device.removeEventListener === 'function') {
      try { device.removeEventListener('gattserverdisconnected', this._boundDisconnected); } catch { /* ignore */ }
    }

    this.device = device;
    this.intentionalDisconnect = false;
    this.connecting = true;

    const maxAttempts = Math.max(1, this.connectAttempts);
    let lastError;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        this._linkLostDuringConnect = false;
        debugLog.log('ble', `connect attempt ${attempt}/${maxAttempts}`);
        try {
          await this._connectOnce(device);
          return this;
        } catch (err) {
          lastError = err;
          debugLog.log('ble', `connect attempt ${attempt} failed`, `${err.name}: ${err.message}`);
          await this._cleanupPartial(device);
          if (this.intentionalDisconnect || attempt >= maxAttempts) {
            throw err;
          }
          if (this.connectRetryMs > 0) {
            await new Promise((res) => setTimeout(res, this.connectRetryMs));
          }
          if (this.intentionalDisconnect) {
            throw err;
          }
        }
      }
      throw lastError;
    } finally {
      this.connecting = false;
    }
  }

  async disconnect() {
    debugLog.log('ble', 'disconnect requested by user');
    this.intentionalDisconnect = true;
    this._stopReconnect();
    this._stopHeartbeat();
    this.connected = false;
    this._detachListeners();
    if (this.server && typeof this.server.disconnect === 'function') {
      try { await this.server.disconnect(); } catch (err) { /* ignore */ }
    } else if (this.device && this.device.gatt && typeof this.device.gatt.disconnect === 'function') {
      try { this.device.gatt.disconnect(); } catch (err) { /* ignore */ }
    }
    this._failPending('disconnected');
    this.queue = [];
    this._writing = false;
    await wakeLock.release();
    this.device = null;
    this.server = null;
    this.writeChar = null;
    this.notifyChar = null;
    this._notifyConnection(false, 'disconnected');
  }

  // Called by gattserverdisconnected or transport when the link is lost (auto-reconnect).
  onLinkLost() {
    if (!this.connected && !this.connecting) return;
    const wasConnected = this.connected;
    debugLog.log('ble', 'LINK LOST', { wasConnected, connecting: this.connecting, pendingWrites: this.pending.length });
    if (this.connecting) {
      this._linkLostDuringConnect = true;
    }
    this.connected = false;
    this._stopHeartbeat();
    this._detachListeners();
    this.server = null;
    this.writeChar = null;
    this.notifyChar = null;
    wakeLock.release();
    this._failPending('link lost');
    this.queue = [];
    this._writing = false;
    if (wasConnected) {
      this._notifyConnection(false, 'link lost');
      if (!this.intentionalDisconnect) {
        this._scheduleReconnect();
      }
    }
  }

  write(cmd, type, payload) {
    if (!this.connected) {
      return Promise.reject(new Error('not connected'));
    }
    const frame = buildFrame(cmd, type, payload);
    if (cmd !== OP.HEARTBEAT) debugLog.log('tx', `cmd=0x${cmd.toString(16)} type=0x${type.toString(16)}`, hex(frame));
    const item = { frame, resolve: null, reject: null, timer: null };
    const promise = new Promise((res, rej) => { item.resolve = res; item.reject = rej; });
    // Register for confirmation before sending, so an incoming ACK can match immediately
    const timer = setTimeout(() => {
      const pIdx = this.pending.indexOf(item);
      if (pIdx >= 0) this.pending.splice(pIdx, 1);
      debugLog.log('ble', 'write confirmation timeout', `cmd=0x${item.frame[2].toString(16)}`);
      item.reject(new Error('confirmation timeout'));
    }, this.confirmTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    item.timer = timer;
    this.pending.push(item);
    this.queue.push(item);
    this._processQueue();
    return promise;
  }

  onFrame(cb) { this.listeners.add(cb); return () => this.listeners.delete(cb); }

  // Inject an incoming frame (used by the transport stub in tests / simulator).
  receive(data) { this._onFrame(data); }

  _onFrame(data) {
    if (!this.connected) return;
    const b = data instanceof DataView
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    const frame = parseFrame(b);
    const t = Date.now();
    if (this._lastRx && t - this._lastRx > 1500) debugLog.log('ble', `rx gap ${t - this._lastRx} ms`);
    this._lastRx = t;
    if (!frame) { debugLog.log('rx', 'bad frame (crc/format)', hex(b)); return; }
    if (frame.cmd !== 0x20 && frame.cmd !== 0x21) debugLog.log('rx', `cmd=0x${frame.cmd.toString(16)} type=0x${frame.type.toString(16)}`, hex(b));
    // Match incoming frame to a pending write confirmation by cmd
    const idx = this.pending.findIndex((item) => item.frame[2] === frame.cmd);
    if (idx >= 0) {
      const item = this.pending.splice(idx, 1)[0];
      clearTimeout(item.timer);
      item.resolve(frame);
    }
    this.listeners.forEach((cb) => { try { cb(frame); } catch (err) { /* listener errors are non-fatal */ } });
  }

  async _processQueue() {
    if (this._writing) return;
    this._writing = true;
    try {
      while (this.queue.length > 0 && this.connected) {
        const item = this.queue.shift();
        try {
          await this._writeRaw(item.frame);
        } catch (err) {
          // Send failed: drop from pending, reject
          const pIdx = this.pending.indexOf(item);
          if (pIdx >= 0) this.pending.splice(pIdx, 1);
          clearTimeout(item.timer);
          item.reject(err);
        }
      }
    } finally {
      this._writing = false;
    }
  }

  async _writeRaw(frame) {
    const data = new Uint8Array(frame);
    if (typeof this.writeChar.writeValueWithoutResponse === 'function') {
      await this.writeChar.writeValueWithoutResponse(data);
    } else {
      try {
        await this.writeChar.writeValue(data, { writeType: 'write-without-response' });
      } catch (err) {
        if (err instanceof TypeError || (err && err.name === 'TypeError')) {
          await this.writeChar.writeValue(data);
        } else {
          throw err;
        }
      }
    }
  }

  async _heartbeat() {
    if (!this.connected) return;
    try { await this.write(OP.HEARTBEAT, QUERY_TYPE, []); } catch (err) { debugLog.log('ble', 'heartbeat failed', err.message); }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeatTimer = setInterval(() => this._heartbeat(), this.heartbeatMs);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  _scheduleReconnect() {
    this._stopReconnect();
    if (!this.device || this.intentionalDisconnect) return;
    debugLog.log('ble', `reconnect in ${this.reconnectDelay} ms`);
    this.reconnectTimer = setTimeout(() => this._reconnect(), this.reconnectDelay);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
  }

  _stopReconnect() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  async _reconnect() {
    if (!this.device || this.intentionalDisconnect) return;
    try {
      await this.connect(this.device);
    } catch (err) {
      debugLog.log('ble', 'reconnect failed', `${err.name}: ${err.message}`);
      this._scheduleReconnect();
    }
  }

  _failPending(reason) {
    for (const item of this.pending) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
    }
    this.pending = [];
  }
}
