// CRC-16/Modbus (init 0xFFFF, poly 0xA001, reflected, no final XOR, LE output)
// Frame: [0x1A, 0xA1, CMD, TYPE, LEN, PAYLOAD..., CRC_LO, CRC_HI, 0x1F, 0xF1]
// TX: CRC over frame[2:-4] (CMD..PAYLOAD). RX: verify off-by-2 over frame[2:-6]
// (iScooter quirk: last two payload bytes are not CRC-covered on RX).

export function crc16Modbus(bytes) {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) {
      if (crc & 1) {
        crc = (crc >>> 1) ^ 0xa001;
      } else {
        crc = crc >>> 1;
      }
    }
  }
  return crc;
}

export function buildFrame(cmd, type, payload) {
  const len = payload.length;
  const frame = new Uint8Array(9 + len);
  frame[0] = 0x1a;
  frame[1] = 0xa1;
  frame[2] = cmd;
  frame[3] = type;
  frame[4] = len;
  if (len) {
    frame.set(new Uint8Array(payload), 5);
  }
  const crc = crc16Modbus(frame.slice(2, 5 + len)); // frame[2:-4]
  frame[5 + len] = crc & 0xff;
  frame[6 + len] = (crc >>> 8) & 0xff;
  frame[7 + len] = 0x1f;
  frame[8 + len] = 0xf1;
  return frame;
}

export function parseFrame(bytes) {
  const b = new Uint8Array(bytes);
  const minLen = 9; // SOF2 + CMD + TYPE + LEN + CRC2 + EOF2 (empty payload)
  if (b.length < minLen) return null;
  if (b[0] !== 0x1a || b[1] !== 0xa1) return null;
  if (b[b.length - 2] !== 0x1f || b[b.length - 1] !== 0xf1) return null;

  const len = b[4];
  const end = 5 + len;
  if (b.length !== end + 4) return null;

  const stored = b[end] | (b[end + 1] << 8);
  const crcNormal = crc16Modbus(b.slice(2, end));
  const crcOffBy2 = crc16Modbus(b.slice(2, Math.max(3, end - 2)));

  if (stored !== crcNormal && stored !== crcOffBy2) return null;

  const payload = b.slice(5, end);
  return { cmd: b[2], type: b[3], len, payload: Array.from(payload), crc: stored, valid: true };
}
