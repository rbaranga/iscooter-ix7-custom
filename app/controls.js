// Control-frame builders per protocol map §4 / spec R6/R12.
// Every builder returns { cmd, type, payload } ready for crc.buildFrame.
// Opcode 0x39 (zero-start) is intentionally NOT implemented here: DE.1.00 blocks
// it and gearbox/auto paths must never send it (see controls.test.mjs).

export const OP = {
  HEARTBEAT: 0x10,
  CONNECT: 0x30,
  LOCK: 0x32,
  LIGHT: 0x33,
  GEAR: 0x35,
  SPEED_LIMIT: 0x36,
  EBRAKE: 0x37,
  CRUISE: 0x38,
  ZERO_START: 0x39, // reserved; blocked in DE.1.00, never built by this module
  DRIVE: 0x3B,
  UNIT: 0x3C,
  CURRENT_USER_CAR: 0x41,
  QUERY: 0x61,
  QUERY_SN: 0x61,
  QUERY_SPEED_LIMIT: 0x62,
  QUERY_PRO: 0x66,
};

export const TYPE = 0x02;       // Control / Set TX (§3/§4)
export const QUERY_TYPE = 0x01; // Query / Heartbeat TX (§3/§4)

function checkRange(value, min, max, what) {
  if (Number.isInteger(value) && value >= min && value <= max) return value;
  throw new Error(`${what} must be an integer in [${min}, ${max}], got ${value}`);
}

export function heartbeat() {
  return { cmd: OP.HEARTBEAT, type: QUERY_TYPE, payload: [] };
}

export function connect(on = true) {
  return { cmd: OP.CONNECT, type: TYPE, payload: [on ? 1 : 0] };
}

export function currentUserCar(owner = 0) {
  return { cmd: OP.CURRENT_USER_CAR, type: TYPE, payload: [owner ? 1 : 0] };
}

export function hello() {
  return [currentUserCar(0), connect(true)];
}

export function setRidingMode(gear) {
  // Walk 6 / Eco 10 / Race 15 / Sport 20 km/h (gear 0..3)
  return { cmd: OP.GEAR, type: TYPE, payload: [checkRange(gear, 0, 3, 'gear'), 0] };
}

export function cruise(enabled) {
  return { cmd: OP.CRUISE, type: TYPE, payload: [enabled ? 5 : 0, 3] };
}

export function ebrake(level) {
  // 0 Adaptive / 1 Weak / 2 Medium / 3 Strong
  return { cmd: OP.EBRAKE, type: TYPE, payload: [checkRange(level, 0, 3, 'ebrake level')] };
}

export function driveMode(mode) {
  // 0 = 1WD / 1 = 2WD
  return { cmd: OP.DRIVE, type: TYPE, payload: [checkRange(mode, 0, 1, 'drive mode')] };
}

export function unit(unit) {
  // 0 = km/h / 1 = mph
  return { cmd: OP.UNIT, type: TYPE, payload: [checkRange(unit, 0, 1, 'unit')] };
}

export function speedLimit(value) {
  return { cmd: OP.SPEED_LIMIT, type: TYPE, payload: [checkRange(value, 0, 255, 'speed limit')] };
}

export function light(on) {
  // ch0: [0,250,0,0,0,0] ON / [0,0,0,0,0,0] OFF (headlight + rear light)
  return { cmd: OP.LIGHT, type: TYPE, payload: on ? [0, 250, 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0] };
}

export function lock(locked) {
  return { cmd: OP.LOCK, type: TYPE, payload: [locked ? 0x02 : 0x00] };
}

export function query(opcode = 0x61, target = 1) {
  if (opcode === OP.ZERO_START) {
    throw new Error('0x39 zero-start is blocked and must never be built');
  }
  if (opcode === OP.QUERY_PRO) {
    return { cmd: opcode, type: QUERY_TYPE, payload: [checkRange(target, 1, 2, 'query pro target')] };
  }
  if (opcode === 0x60 || opcode === 0x61 || opcode === 0x62 || opcode === 0x63 || opcode === 0x67) {
    return { cmd: opcode, type: QUERY_TYPE, payload: [] };
  }
  throw new Error(`unsupported query opcode: 0x${Number(opcode).toString(16)}`);
}

// Daytime brake-flash: pulses ch0 ON when braking while the headlight is OFF,
// restores OFF on release. Suppressed while the headlight is manually ON.
export class BrakeFlash {
  constructor() {
    this.flashing = false;
    this.headlightOn = false;
  }

  setHeadlight(on) {
    this.headlightOn = on;
    if (on) this.flashing = false;
  }

  update(braking) {
    if (this.headlightOn) return null; // suppressed when headlight manually ON
    if (braking && !this.flashing) {
      this.flashing = true;
      return light(true);
    }
    if (!braking && this.flashing) {
      this.flashing = false;
      return light(false);
    }
    return null;
  }
}
