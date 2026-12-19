# iScooter iX7 Pro Custom PWA (`iX7Pro-DE`)

Progressive Web App for the iScooter iX7 / iX4 (DE.1.00, protocol 1.01).
Zero build, zero npm runtime dependencies, native ES modules.

## Inspiration

Inspired by [Niz0m/iscooter-ix4-custom](https://github.com/Niz0m/iscooter-ix4-custom) (MIT).
This project is **not a fork** of that repository; it is a separate implementation
for the iX7 Pro DE protocol.

## Hosting

Web Bluetooth requires a **secure context (HTTPS)**. Host on GitHub Pages
(`https://rbaranga.github.io/iscooter-ix7-custom/`) or any HTTPS server.
All resource URLs are relative (`./`, `./manifest.json`, `./sw.js`, `./app/...`)
so the app works both at root `/` and under a GitHub Pages subpath.

## Features

| Feature | Offline (Demo / Simulator) | Requires Active BLE Connection |
|---|---|---|
| Speed, gear, battery display | Yes (simulated) | Yes (live telemetry) |
| Lights, lock, cruise, e-brake | Yes (simulated) | Yes (BLE write) |
| Riding mode / 2WD / unit / speed limit | Yes (simulated) | Yes (BLE write) |
| Gearbox Open/Closed shifting | Yes (simulated) | Yes (BLE + wake lock) |
| Real scooter telemetry | No | Yes |
| Real scooter control | No | Yes |

## Safety (DE ABE)

This build targets the German market (DE.1.00, country byte `0x03`).

**DE ABE `P668*00`**: The 20 km/h speed cap applies. Exceeding 20 km/h voids
road approval (ABE) and may make the scooter illegal on public roads.
The speed-limit opcode (`0x36`) is blocked while moving and bounded by the
`0x62` min/max. Always respect local regulations.

Opcode `0x39` (zero-start) is never sent by this firmware — DE.1.00 blocks it.

## Protocols

- GATT service: `0xFF60`, notify `0xFF61`, write `0xFF62` (WriteNoRsp), mirror `0xFF63`
- Framing: `[0x1A, 0xA1, CMD, TYPE, LEN, PAYLOAD, CRC_LO, CRC_HI, 0x1F, 0xF1]`
- CRC-16/Modbus over `frame[2:-4]`; RX off-by-2 quirk over `frame[2:-6]`

## Tests

```
npm test
# or: node --test --test-timeout=5000 tests/*.test.mjs
```

## Files

- `index.html`, `styles.css`, `manifest.json`, `sw.js` — PWA frontend
- `app/ble.js` — BLE link layer (scan, connect, write queue, heartbeat, reconnect)
- `app/crc.js` — CRC-16/Modbus, frame build/parse
- `app/telemetry.js` — Telemetry.parse / parseExtended
- `app/controls.js` — Opcode builders (0x32/0x33/0x35/0x36/0x37/0x38/0x3B/0x3C)
- `app/gearbox.js` — Open/Closed gearbox state machine
- `app/wake-lock.js` — Screen wake lock
- `app/simulator.js` — Demo mode (zero BLE)
- `app/dashboard.js` — DOM dashboard + controls wiring
- `tests/*.test.mjs` — Unit tests

## License

MIT. See Niz0m/iscooter-ix4-custom (MIT) for the original iX4 inspiration.

## Debug log

Settings → *Debug log* switches on a local log (BLE connect attempts, link loss, reconnects, writes, non-telemetry frames, gear shifts, a 1 s telemetry summary, page visibility). It stays on the device (localStorage, newest 3000 lines) until you press *Download*.

## Landscape

On phones in landscape the speedometer and battery sit on the left, the gearbox and info cards on the right.


## Phone sensors and alerts (Settings)

- **Ride (phone sensors):** GPS distance and climb, scooter speed stats, accelerometer smoothness and "kicks"
  (a jerk spike within 1.5 s after a gear shift is logged to the debug log as `[ride] shift kick`).
- **Alerts:** *Parked guard* is armed only while the scooter reports "locked" (parked mode) - it never arms by
  itself. If the scooter is then moved (phone motion or scooter speed) the phone vibrates, beeps and notifies. The
  scooter's own alarm and wheel lock are unaffected. Works only while the app is open. *Test alert* checks the channels.
- **Finding the scooter's own alarm flag:** with the debug log on, park the scooter, trigger the alarm and download
  the log; changes of the unmapped bytes of the 0x20 frame appear as `[tel] frame byte N changed`.
