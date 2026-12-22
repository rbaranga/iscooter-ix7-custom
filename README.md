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
| Speed, gear, battery display | Yes (simulated) | Yes (live telemetry). Asks for location: at the speed limit of a gear the scooter speed is not valid, so the higher of scooter and GPS speed is shown and used for shifting. Without GPS: scooter speed only |
| Lights, lock, cruise, e-brake | Yes (simulated) | Yes (BLE write) |
| Riding mode / 2WD / unit (km/h = auto, mph = manual) | Yes (simulated) | Yes (BLE write) |
| Gearbox Open/Closed shifting | Yes (simulated) | Yes (BLE + wake lock). |
| Real scooter telemetry | No | Yes |
| Real scooter control | No | Yes |
| Range on main screen, odometer in Settings | Yes (simulated) | Yes (live telemetry) |
| Fault code warning (number only, no meaning) | No (simulator sends no fault) | Yes (live telemetry) |
| Ride history: last 30 finished rides on this device, delete, interrupted rides kept | Yes (phone sensors) | No (no BLE needed) |
| Route drawn in the ride history and GPX 1.1 export (saved on the device, no map tiles or network) | Yes (phone GPS) | No |
| Find my scooter: last seen position, saved on an accidental link loss (phone GPS at that moment, shown with accuracy, opens a map only when tapped). Not on Disconnect or in demo mode. Not recorded if the app is backgrounded or killed, or GPS is denied | Demo: No | Yes (phone GPS, saved on loss) |
| Auto headlight at sunset (opt-in, off by default): switched on once per dark period from sunset to sunrise, from the phone position (sun times computed on the device, never turned off by the app, a manual light press wins) | Demo: No | Yes (phone GPS, BLE write) |

## Safety (DE ABE)

This build targets the German market (DE.1.00, country byte `0x03`).

**DE ABE `P668*00`**: The 20 km/h speed cap applies. Exceeding 20 km/h voids
road approval (ABE) and may make the scooter illegal on public roads.
The app has no speed-limit setting: a test with the limit set to 60 km/h still stopped at 20 km/h
(the controller caps the gears at 6/10/15/20 km/h). Always respect local regulations.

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
- `app/testplan.js` — Test plan: format check, counting, storage
- `tools/load-testplan.mjs` — Loads a test plan on the phone over adb
- `tests/*.test.mjs` — Unit tests

## License

MIT. See Niz0m/iscooter-ix4-custom (MIT) for the original iX4 inspiration.

## Debug log

Settings → *Debug log* switches on a local log (BLE connect attempts, link loss, reconnects, writes, non-telemetry frames, gear shifts, a 1 s telemetry summary, page visibility). It stays on the device (localStorage, newest 3000 lines) until you press *Download*.

While the log is on, a flag button on the main screen adds a marker (`[mark] marker 1`) with the time, speed, gear and power of that moment. A text field opens; it closes after 3 s if you do not tap it. The marker is saved in all cases.

## Test plan

With the debug log on, the *Plan* button on the main screen shows a list of tests for the ride. The app counts a test when the telemetry shows it, writes `[plan]` to the log, and ticks the step off. The counts survive an app restart. Demo mode does not count.

Load a plan over adb (USB debugging on, app open in Chrome on the phone, Node 22 or later). This sets all counts to 0:

```
node tools/load-testplan.mjs testplans/2026-12-next-ride.json
```

Each step has `text`, `count` and a `type`:

| `type` | Counts when | Fields |
|---|---|---|
| `pull` | the speed rises from `from` or less to `to` or more (km/h), without brake; cruise control must be off at the start | `from`, `to`, `maxSeconds` (optional) |
| `coast` | the speed falls from `from` or more to `to` or less, without cruise control or brake | `from`, `to`, `maxSeconds` (optional) |
| `cruise-end` | active cruise control ends | `by`: `gear` (gear button: drop to gear 1), `unit`, `drive` or `brake`; `minSpeed`, `maxSpeed` (all optional) |

Scooter controls: the km/h-mph button selects auto (km/h) or manual (mph); the app always shows km/h. Two light switches within 5 s select the next recuperation level (A, 1, 2, 3). In auto mode the app keeps cruise control off below gear 4. Settings -> *Auto shift setup* selects the gears auto uses per drive mode (1-2-3-4, 1-2-4, 1-3-4, 1-4; default 1WD 1-2-3-4, 2WD 1-2-4). Without gear 3, cruise control comes on only from 14 km/h. The connect screen opens the user manual (`manual.html`).

Optional conditions for every type: `drive` (`1wd`, `2wd`), `mode` (`auto`, `manual`), `gear` (1 to 4), `ebrake` (0 to 3).

Ride history is off by default: switch on *Record ride history* in Settings.

## Landscape

On phones in landscape the speedometer and battery sit on the left, the gearbox and info cards on the right.


## Phone sensors and alerts (Settings)

- **Ride (phone sensors):** GPS distance and climb, scooter speed stats, accelerometer smoothness and "kicks"
  (a jerk spike within 1.5 s after a gear shift is logged to the debug log as `[ride] shift kick`).
- **Record raw motion:** every accelerometer sample with speed and gear (`t` in ms since 1970; `gear` 0-3), gyroscope
  (`rot*`, deg/s) and GPS speed (km/h) and heading, saved as
  `ix7-motion-*.csv` when you stop. Memory only, so save before a reload.
- **Alerts:** *Alarm alert* makes the phone vibrate, sound a siren and notify when the scooter alarm goes
  off (phone movement plays no part). The scooter sends no alarm bit; the app detects "locked, wheel held, but 0x21 shows power/current > 0" in 2 frames within 5 s.
  On by default. *Test alert* checks the channels. Works only while the app is open.
- **Finding the scooter's own alarm flag:** with the debug log on, park the scooter, trigger the alarm and download
  the log; changes of the unmapped bytes of the 0x20 frame appear as `[tel] frame byte N changed`.
