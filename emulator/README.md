# Shapeoko 5 Pro emulator

A loopback-only TCP emulator of a Shapeoko 5 Pro (Grbl 1.1h, BitSetter), for testing G-code senders without the machine. It needs Node 20 or later and nothing else. It never opens a serial port or a LAN socket and refuses non-loopback clients.

| File | Use |
|---|---|
| `grblsim.js` | The emulator, on its own or as a module |
| `simulator.mjs` | Starts it for AstriCut: simulator mode, development and the cases in `bench/acceptance.mjs`, which add a trace and faults |
| `replay.js`, `client.js` | Stream files through it without a sender |

## In AstriCut

It starts with AstriCut on `127.0.0.1:9236`, unlocked, with nothing under the tool but the BitSetter. `ASTRICUT_SIM_PORT` changes the port. Moves take their real time; `ASTRICUT_SIM_SPEED=20` runs everything except jogs and dwells 20 times faster. The machine keeps its position and work offsets when AstriCut disconnects.

## On its own, for gSender (Windows)

```
node grblsim.js --port 23                                     (or double-click start-grblsim.cmd)
powershell -ExecutionPolicy Bypass -File stop-grblsim.ps1     (stop)
```

In gSender: Settings > Ethernet, IP `127.0.0.1`, port `23`, then connect through the Ethernet entry. The controller boots in Alarm; home with `$H`.

Tool change (Settings > Tool Change, strategy *Fixed Tool Sensor*): sensor X `-1.5`, Y `-1221.5` (machine). Start Z and probe distance must reach the trip: the reference tool trips at Z `-144.144`, and a longer bit trips higher by its extra length.

Operator controls, typed into the emulator console:

| Command | Effect |
|---|---|
| `bit 3.25` | Swap the bit in the spindle: now 3.25 mm longer than the reference tool |
| `release 3` | BitSetter switch reopens 3 mm above its trip point |
| `stuck on` / `stuck off` | Switch never reopens (fault) |
| `show` | Print position, trip Z, switch state |

Options: `--speed N` (motion N times real time), `--release MM` (default 0.044), `--stuck`, `--trip-z Z`, `--sensor X,Y`, `--overtravel F:MM,F:MM`, `--tools T:MM,...` (let T words change the bit), `--m6 error|ok`, `--stock-z Z`, `--settings FILE`, `--logdir DIR`, `--quiet`.

Logs: `logs/traffic-<UTC>.log` (readable; `SENDER >>`, `SIM <<`, `SIM ##` decisions) and `.jsonl` (every byte, including status polls).

## Tests and replay (Linux or Windows, Node 20+)

```
node --test --test-force-exit grblsim.test.mjs
node replay.js <file.nc>...      # home, zero at a work origin, stream, report errors and unsupported commands
```

## What is modelled, and from what

Measured on one Shapeoko 5 Pro with Carbide Motion 640, 2026-12-19:
- `$$` settings (`fixtures/shapeoko5pro-settings.txt`); homes to MPos -1.5 on all axes; `Bf:14,128` idle.
- BitSetter at X-1.5 Y-1221.5. Reference-tool `[PRB]` Z -144.144 at both F800 and F200.
- The machine stops past the trip: 0.719 mm at F800, 0.162 mm at F200 (linear between, through zero). `[PRB]` reports the latched trip, the status report the stop, with `Pn:P` while the switch is pressed.
- Release height: 0.044 mm above the trip (`G38.4` at F50). Set another per test.

From a log of AstriCut driving the machine, 2026-12-28:
- **Feed hold** slows down (`Hold:1`), then rests (`Hold:0`). The spindle stays on at the programmed speed.
- **Soft reset:** at rest, including in `Hold:0`, it keeps the position and returns to `Idle` with no alarm. In motion it raises `ALARM:3`, during homing `ALARM:6`. It always restores G54, G21, G90, M5, F0 and S0.
- **Jog cancel** slows the jog down at `$120`-`$122`. It is ignored until the jog has been acknowledged, about 8 ms after it was sent.
- **First jog after a probe**, with no other move between: it runs as an ordinary move. It reports `Run` and ignores a jog cancel (3 of 3, 2026-12-28 and 29). A feed hold stops it.
- **Homing** sends nothing, not even status reports, until it ends. Then come one `Home` report, if any `?` was sent, and the `ok`.
- `FS` shows the spindle speed after the override, capped at `$30`. `A:S` follows `Ov` while the spindle is on.
- `$I` reports `1.1h.20190830` and `VN2,14,128`.

Measured in the middle of the travel, 2026-12-31, by running the same moves on the machine and here:
- **Motion** follows Grbl's planner: acceleration `$120`-`$122`, corner speed from the junction deviation `$11`, and a look-ahead of 14 blocks. Test moves from 1 mm to 100 mm, squares and zigzags take the machine's time within 45 ms. The first drag knife job (448 lines with arcs) took 200.6 s on both.
- **Dense programs:** Grbl needs about 2.0 ms plus 0.067 ms per character for a line, and a reply and its answer take about 6 ms over USB. A program of 30,000 short moves ran at 245 lines a second on the machine and runs at about 240 here. Shorter tests of this kind came within 11%.
- **Arcs:** 145 positions reported by the machine on `G2` arcs lie within 0.012 mm of the path here.
- **Homing** takes 1.90 s, plus the Z distance, plus the longer of the X and Y distances, at `$25`.
- **Stopping:** a feed hold or a jog cancel starts to slow the machine down about 35 ms late, because Grbl has that much motion prepared.
- **A hold** also works at rest (`Hold:0`). Lines sent during a hold, `$G` included, get their replies after the resume.
- **`M0`, `M30` and a changed work system** wait for the motion before them. The `ok` for `M0` comes after the resume, the one for `M30` after `[MSG:Pgm End]`.
- **A cancelled jog** slows down before Grbl reads the next line, so a jog left in the buffer then starts. Cancels that arrive meanwhile are lost.
- **A dwell** reports `Idle`.
- **During a jog** a program line gets `error:9`.
- **Overrides:** the same override byte sent again at once counts once. Five -10% bytes together gave 90%.
- **Positions** are whole steps (0.0125 mm in X and Y, 0.00625 mm in Z). `G10 L20` uses the exact programmed target, so an axis can read up to half a step from zero right after it is zeroed.

Grbl 1.1 behaviour:
- G38.x, G10, G28.1, G30.1, G92, G43.1, `$n=` and a changed spindle or coolant state wait for the planner to empty, so the probe-state check sees the position after any queued retract. Probing toward a closed switch (or away from an open one) raises `ALARM:4`, no contact raises `ALARM:5`.
- Zero Z (`G10 L20`) uses the position after queued motion.
- `G4` replies `ok` only after queued motion and the dwell (Grbl `mc_dwell`). The dwell runs in real time regardless of `--speed`. gSender stores its Fixed Tool Sensor reference from the status report it gets during `G4 P0.3`.
- `M6` reaching the controller returns `error:20`; the sender must intercept it. `T` words are stored only. The physical bit changes only through the `bit` control or `--tools`.
- Unsupported G/M codes and words return `error:20` and are logged as `UNSUPPORTED`. `%` returns `error:1`. Units (`G20`/`G21`) persist across programs as in Grbl, until a reset.
- Every axis is limited to its maximum rate (`$110`-`$112`).
- **Arcs** (`G2`/`G3` with `IJK` or `R`, in `G17`-`G19`, helical or full circle) run as chords within `$12` of the arc, one planner block each, as in Grbl's `mc_arc`. The `ok` comes when the last chord is in the planner. Bad arcs get Grbl's `error:26`, `27`, `33`, `34` and `35`. The error codes are from Grbl's source, not compared with the machine.
- The spindle stop override (`0x9E`) turns the spindle off and on in `Hold:0`. Turning it on again sends `[MSG:Restoring spindle]` (3 of 3 on the machine, 2026-12-29).

Not simulated: the lockup when a jog cancel arrives just as a jog comes to rest (`Idle`, but no line is read until a reset), arc errors in check mode, spindle spin-up, the 9 ms before a status report arrives over USB, the speed-up and slow-down within homing, conflicting words in one line (Grbl's `error:21` and `error:24`, for example), limit switches, door, EEPROM persistence across restarts. After an injected `ALARM:1` lines wait for a reset, as in Grbl, but status reports continue.
