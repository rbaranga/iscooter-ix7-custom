import { t as tr } from './i18n.js';

// Telemetry parsing per protocol map §5 / spec R7.
// Indexing is absolute frame-relative: the telemetry payload starts at frame[5]
// (after 0x1A 0xA1 CMD TYPE LEN).

function s16LE(b, offset) {
  const v = b[offset] | (b[offset + 1] << 8);
  return v & 0x8000 ? v - 0x10000 : v;
}

// Fault byte (frame[7]). The protocol map lists codes but no meanings, so show the number only.
export function faultText(code) {
  return code ? tr('fault.code', { code }) : null;
}

export class Telemetry {
  static parse(frame) {
    const b = new Uint8Array(frame);
    if (b.length < 22) return null;
    if (b[0] !== 0x1a || b[1] !== 0xa1 || b[2] !== 0x20) return null;

    const speedRaw = b[9] | ((b[13] & 0x03) << 8);
    const avgSpeedRaw = b[10] | ((b[13] & 0x0c) << 6);
    const remCharge = b[11] | ((b[13] & 0x30) << 4);
    const status1 = b[6];
    const modeByte = b[15];
    const flagByte = b[16];

    return {
      lights: b[5],
      lowPower: (status1 & 0x01) !== 0,
      forceUnbind: (status1 & 0x02) !== 0,
      brake: (status1 & 0x08) !== 0,
      lockHasPwd: (status1 & 0x10) !== 0,
      locked: (status1 & 0x20) !== 0, // R8: locked = bytes[6] b5 (0x20), never bytes[6] b4
      cruisingStatus: (status1 & 0x40) !== 0,
      charging: (status1 & 0x80) !== 0,
      fault: b[7],
      battery: b[8],
      speed: Number((speedRaw * 0.1).toFixed(1)), // km/h
      avgSpeed: Number((avgSpeedRaw * 0.1).toFixed(1)),
      remCharge,
      currentSpeedLimit: b[12],
      speedLimit: b[12],
      bmsData: b[14],
      speedMode: modeByte & 0x07,
      unit: (modeByte >>> 3) & 0x01, // 0 km/h, 1 mph
      twoWheelDrive: ((modeByte >>> 4) & 0x01) !== 0, // R8: b4 = 2WD (singleModel)
      ebrake: (modeByte >>> 5) & 0x07,
      zeroStart: (flagByte & 0x80) !== 0, // b7: 1 = kick-start, 0 = zero-start
      cruise: (flagByte & 0x40) !== 0,
      protocol: b[17],
      meter: b[18],
      controller: b[19],
      country: b[20], // 0x03 = DE
      meterSupplier: b[21], // 0x03 = BSW
      controllerSupplier: b.length > 22 ? b[22] : 0,
    };
  }

  // Opcode 0x21 extended telemetry (Meter2) per §5.
  // Accepts either a full 0x21 frame (>= 21 bytes, payload at offset 5)
  // or a raw 0x21 payload (>= 16 bytes, offset 0).
  static parseExtended(frameOrPayload) {
    const b = new Uint8Array(frameOrPayload);
    const isFrame = b.length >= 2 && b[0] === 0x1a && b[1] === 0xa1;
    if (isFrame) {
      if (b.length < 21 || b[2] !== 0x21) return null;
    } else if (b.length < 16) {
      return null;
    }
    const off = isFrame ? 5 : 0;

    return {
      power: Number((s16LE(b, off) * 0.1).toFixed(1)),
      voltage: Number((s16LE(b, off + 2) * 0.01).toFixed(2)),
      current: Number((s16LE(b, off + 4) * 0.01).toFixed(2)),
      trip: Number((s16LE(b, off + 6) * 0.1).toFixed(1)),
      odo: s16LE(b, off + 8),
      rangeRemaining: b[off + 10],
      avgCurrent: Number((b[off + 11] * 0.1).toFixed(1)),
      gaugeBrightness: b[off + 12],
      batteryTemp: b[off + 13],
      motorTemp: b[off + 14],
      gearsMask: b[off + 15],
      motorTemp2: b.length > off + 16 ? b[off + 16] : 0,
    };
  }
}
