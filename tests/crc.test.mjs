import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc16Modbus, buildFrame, parseFrame } from '../app/crc.js';

function hexToBytes(hex) {
  return Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16)));
}

test('crc16Modbus known vector: "123456789" -> 0x4B37', () => {
  const data = new TextEncoder().encode('123456789');
  assert.equal(crc16Modbus(data), 0x4b37);
});

test('crc16Modbus empty input is 0xFFFF', () => {
  assert.equal(crc16Modbus(new Uint8Array([])), 0xffff);
});

test('buildFrame layout and CRC', () => {
  const payload = new Uint8Array([0x02, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frame = buildFrame(0x33, 0x02, payload);
  assert.deepStrictEqual(Array.from(frame.slice(0, 6)), [0x1a, 0xa1, 0x33, 0x02, 0x06, 0x02]);
  assert.equal(frame[frame.length - 2], 0x1f);
  assert.equal(frame[frame.length - 1], 0xf1);
  // CRC-16/Modbus over frame[2:-4]
  const expected = crc16Modbus(frame.slice(2, -4));
  assert.equal(frame[frame.length - 4], expected & 0xff);
  assert.equal(frame[frame.length - 3], (expected >>> 8) & 0xff);
  assert.equal(frame.length, 15);
});

test('parseFrame round trip on built frames', () => {
  const cases = [
    { cmd: 0x10, type: 0x01, payload: new Uint8Array([]) },
    { cmd: 0x30, type: 0x02, payload: new Uint8Array([0x01]) },
    { cmd: 0x35, type: 0x02, payload: new Uint8Array([0x02, 0x00]) },
    { cmd: 0x36, type: 0x02, payload: new Uint8Array([0x14]) },
    { cmd: 0x62, type: 0x01, payload: new Uint8Array([]) },
  ];
  for (const c of cases) {
    const frame = buildFrame(c.cmd, c.type, c.payload);
    const parsed = parseFrame(frame);
    assert.ok(parsed, `parseFrame must accept built frame cmd 0x${c.cmd.toString(16)}`);
    assert.equal(parsed.cmd, c.cmd);
    assert.equal(parsed.type, c.type);
    assert.equal(parsed.valid, true);
    assert.deepStrictEqual(parsed.payload, Array.from(c.payload));
  }
});

test('parseFrame rejects corrupted frames', () => {
  const frame = buildFrame(0x30, 0x02, new Uint8Array([0x01]));
  const badCrc = new Uint8Array(frame);
  badCrc[badCrc.length - 4] ^= 0xff;
  assert.equal(parseFrame(badCrc), null);
  assert.equal(parseFrame(new Uint8Array([0x1a, 0xa1])), null);
  const badEof = new Uint8Array(frame);
  badEof[badEof.length - 1] = 0x00;
  assert.equal(parseFrame(badEof), null);
  const badSof = new Uint8Array(frame);
  badSof[0] = 0x00;
  assert.equal(parseFrame(badSof), null);
});

test('parseFrame accepts live §5 off-by-2 RX frames with full payload', () => {
  // Live 0x20 Meter1 (27 bytes, 18B payload)
  const f20 = hexToBytes('1aa120031218000062000000140000008021202003030dd3031ff1');
  const p20 = parseFrame(f20);
  assert.ok(p20, 'live 0x20 frame must parse');
  assert.equal(p20.cmd, 0x20);
  assert.equal(p20.type, 0x03);
  assert.equal(p20.len, 18);
  assert.equal(p20.payload.length, 18);
  assert.deepStrictEqual(p20.payload.slice(-2), [0x03, 0x0d]); // trailing 2 bytes preserved

  // Live 0x21 Meter2 (27 bytes, 18B payload)
  const f21 = hexToBytes('1aa12103120000c814000000001300000000000b0f030d31cf1ff1');
  const p21 = parseFrame(f21);
  assert.ok(p21, 'live 0x21 frame must parse');
  assert.equal(p21.cmd, 0x21);
  assert.equal(p21.type, 0x03);
  assert.equal(p21.payload.length, 18);
  assert.deepStrictEqual(p21.payload.slice(-2), [0x03, 0x0d]);

  // Live 0x62 Speed Limit response (11 bytes, 2B payload [0x06, 0x14])
  const f62 = hexToBytes('1aa16204020614531f1ff1');
  const p62 = parseFrame(f62);
  assert.ok(p62, 'live 11-byte 0x62 frame must parse');
  assert.equal(p62.cmd, 0x62);
  assert.equal(p62.type, 0x04);
  assert.deepStrictEqual(p62.payload, [0x06, 0x14]);
});
