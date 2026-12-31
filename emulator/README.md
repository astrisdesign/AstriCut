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

Grbl 1.1 behaviour:
- G38.x, G10, G28.1, G30.1 and `$n=` wait for the planner to empty, so the probe-state check sees the position after any queued retract. Probing toward a closed switch (or away from an open one) raises `ALARM:4`, no contact raises `ALARM:5`.
- Zero Z (`G10 L20`) uses the position after queued motion.
- `G4` replies `ok` only after queued motion and the dwell (Grbl `mc_dwell`). The dwell runs in real time regardless of `--speed`. gSender stores its Fixed Tool Sensor reference from the status report it gets during `G4 P0.3`.
- `M6` reaching the controller returns `error:20`; the sender must intercept it. `T` words are stored only. The physical bit changes only through the `bit` control or `--tools`.
- Unsupported G/M codes and words return `error:20` and are logged as `UNSUPPORTED`. `%` returns `error:1`. Units (`G20`/`G21`) persist across programs as in Grbl, until a reset.
- Every axis is limited to its maximum rate (`$110`-`$112`).
- **Arcs** (`G2`/`G3` with `IJK` or `R`, in `G17`-`G19`, helical or full circle) run as chords within `$12` of the arc, one planner block each, as in Grbl's `mc_arc`. The `ok` comes when the last chord is in the planner. Bad arcs get Grbl's `error:26`, `27`, `33`, `34` and `35`. Checked against Grbl's source, not compared with the machine. One simplification: if a chord hits an axis limit, the whole arc slows down.
- The spindle stop override (`0x9E`) turns the spindle off and on in `Hold:0`. Turning it on again sends `[MSG:Restoring spindle]` (3 of 3 on the machine, 2026-12-29).

Not simulated: arc errors in check mode, acceleration at the start of a move or between moves, real homing time (2 to 39 s on the machine, depending on the distance), spindle spin-up, limit switches, door, EEPROM persistence across restarts. After an injected `ALARM:1` lines wait for a reset, as in Grbl, but status reports continue.
