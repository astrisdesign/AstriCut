# AstriCut

G-code sender for CNC machinery, based on gSender v1.6.6. It runs on Windows x64 and drives a Grbl 1.1 controller through a local USB relay. A built-in simulator lets you try everything without a machine.

## Build and install on Windows

You need Windows x64 and Git. WSL, a compiler and administrator rights are not required.

```powershell
git clone https://github.com/astrisdesign/AstriCut.git
cd AstriCut
.\build.cmd -Install
```

This installs AstriCut in `%LOCALAPPDATA%\Programs\AstriCut` and adds it to the Start menu. The first build downloads a pinned Node.js to `%LOCALAPPDATA%\AstriCut\tools` (checked against its SHA-256) and the dependencies, which takes several minutes. Later builds take under a minute. To update, close AstriCut, run `git pull`, and run the same command again.

| Command | Result |
|---|---|
| `.\build.cmd` | Builds `desktop-dist\win-unpacked\AstriCut.exe` |
| `.\build.cmd -Install` | Builds and installs for the current user |
| `.\build.cmd -Zip` | Also writes `release\AstriCut-x64.zip` and its SHA-256. Extract the whole folder and open `AstriCut.exe` |
| `.\build.cmd -Test` | Also runs the unit tests and every simulator case |
| `.\build.cmd -Dev` | Runs from source. The view reloads after an edit; restart after a server edit |

`build-info.json` beside `AstriCut.exe` records the version and commit of a build.

## Connect to a machine

1. Under **Connection**, choose the machine. **Simulator** needs nothing else.
2. For **Shapeoko 5 Pro**, close every other program that uses the machine, then switch off the VFD. Opening the USB port resets the controller and can spin the spindle.
3. Select **Connect**. The first time, AstriCut finds the Shapeoko on USB and asks you to confirm that the VFD is off. Then select **Home**. The controller starts locked and has no position until it is homed.

AstriCut connects only to addresses on this computer, and only to those in a machine profile. The USB port is opened by a background relay, described below.

### USB relay

AstriCut starts a background relay that holds the USB port and logs every byte. It keeps running when AstriCut closes, crashes or is updated, so the controller is not reset and keeps its position. There is nothing to start or manage by hand.

The **Connection** panel shows the USB port and the state of the log. **Open logs** opens the log folder. **Release USB**, available after **Disconnect**, stops the relay so that another program can use the machine. After an AstriCut update that changes the relay, the panel says so: switch off the VFD, select **Release USB**, connect again and home.

If the controller stops answering on USB, AstriCut says so within a few seconds. If the machine is moving, use the emergency stop, because **Stop** may not reach it. Otherwise switch off the VFD, select **Disconnect**, then **Connect**, and confirm the prompt: the old relay exits and a new one opens the port. If that fails, unplug the USB cable, plug it back in and connect again. Home afterwards. The port is never reopened and the controller never reset without that confirmation.

The relay calls the port stuck when a write has not completed for 2 seconds (longer for a large write), or when a `?` has had no reply for 2 seconds. Grbl does not answer `?` while it homes, after a limit alarm until it is reset, or while it starts. In those cases only a write counts, except that 90 seconds of silence while homing is also a fault. The log and the status name the side that is stuck (`stuck`: `write` or `read`), with `writePendingMs`, `queuedBytes`, `pollUnansweredMs` and `sinceReceivedMs`. A reply clears it.

If AstriCut disappears during a jog, the relay cancels the jog at once, and again after each `ok` until a sender returns. Grbl ignores a cancel until the jog runs, and a jog still in its buffer starts after the one before it has stopped. A new sender waits half a second for that. The relay never repeats a cancel on a timer: one that arrives just as a jog comes to rest can lock Grbl until a reset (seen once on the machine, 2026-12-31). A running program or spindle is not stopped.

The relay holds the port at 115200 8N1 with DTR and RTS on, and one sender can connect to `127.0.0.1:23`. For another sender such as gSender, `start-grbltap.cmd` beside `AstriCut.exe` starts the same relay without AstriCut, and `start-grbltap.cmd status` prints its state.

Under `%LOCALAPPDATA%\AstriCut\relay\logs`, each session has a readable log, line JSONL and raw JSONL. Raw records carry UTC and monotonic nanoseconds (`ns`), hex bytes toward Grbl (`rx`) or from Grbl (`tx`), and flags for injected cancels and absent senders. Write failures reference the original timestamp. Check `error`, `pending` and cumulative `dropped` in status. A slow or failed disk can leave gaps. The worker marks them when writing resumes.

### Before live USB use

1. Follow the machine precautions below. Switch off the VFD at its power switch, remove the tool and chuck, and clear the travel area. Keep the VFD off throughout. Opening USB can reset Grbl.
2. With each relay separately, home if locked, enter `$C` and verify `Check` with `?` before streaming. Compare p99 and worst round trip over 1,000 `G4 P0` lines, then throughput and missing raw bytes over 20,000 lines. Stop on any unexpected state, reset or log gap.
3. Restart AstriCut twice and update the closed app while the relay runs. Verify the same relay PID, no boot banner and unchanged check state and position. Exiting check mode with `$C` resets Grbl. Home again.
4. Check mode cannot prove a moving jog stops. Only with separate motion clearance, test a short, slow jog near the centre above fixtures, with the emergency stop at hand. Terminate the sender before and after jog acknowledgement in separate trials. Send several jogs at once in some trials. Verify the cancels in the trace and that motion stopped before the endpoint.

## Jogging and keys

| Key | Action |
|---|---|
| Arrow keys | Jog X and Y. Two arrows together jog at 45° |
| `-` / `+`, or Page Down / Page Up | Jog Z down / up |
| Space | Pause the job and stop the spindle. With no job running, stop a jog and the spindle |
| Shift+Alt+`S` | Spindle on / off |
| `J` | Switch between continuous and step jogging |
| `1` `2` `3` `4` | Jog speed: Micro, Slow, Normal, Rapid |
| `X` `Y` `Z` | Zero that axis, after a prompt |
| Home | Home all axes, after a prompt |

In a prompt, Enter confirms and Escape cancels. In continuous mode the machine moves while a jog key is held. In step mode each press moves one step. The button in the Jog header shows the mode and switches it, and the choice is remembered. The on-screen jog buttons work the same way. On a homed machine a jog ends at the travel limits. **Before homing AstriCut does not know where those limits are, so a held jog can run into the end of the machine.** A held jog also stops if the window loses focus or stops responding, or if AstriCut exits.

Jogging works whenever the controller is connected and no program, homing or probing is moving the machine. No fault, alarm or missing home position blocks it: if the controller is locked after an alarm, the first jog unlocks it.

Hover over a control to see its hotkey.

**Job overrides** take a typed percentage, applied with Enter or on leaving the field; Escape restores the old one. The arrow beside each field lists presets. Feed and spindle accept 10% to 200%, and rapid 25%, 50% or 100%. These are Grbl's own limits, and a value outside them is rounded to the nearest one allowed. The field shows what the controller reports. The controller returns all three to 100% after Stop and at the end of a program.

**Spindle RPM** takes a speed up to the controller's maximum (`$30`), and the button beside it turns the spindle on and off. **On** and **Off** show the speed the controller commands, not a measured speed. A new speed applies at once while the spindle is on. Pausing a job stops the spindle once the motion has stopped. **Resume** starts the spindle, waits 5 seconds, then continues the job. A pause from the pendant does not stop the spindle.

Open **Controller → Program** to follow the loaded file. **Executing line** uses the controller's line report when it matches a unique N number. **Acknowledged line** shows how far the controller has accepted the file. Buffered motion can still be running. Click a row or use the arrow keys to select a starting line. **Follow live** releases the selection.

**Resume** in the Program tab starts from the selected motion block on a homed, idle machine. Verify the tool, work zero and clear approach path. AstriCut raises Z to the machine's upper travel position and moves XY to the preceding endpoint. It starts the spindle, dwells for five seconds, feeds to the preceding Z, restores the motion mode and feed, then sends the selected block. Resume supports single-tool linear programs with a known position, feed and spindle speed. The panel gives a reason when the preceding blocks cannot establish a safe start.

**Stop** brings the machine to a controlled halt, then resets the controller. That stops the spindle and keeps the position, so there is no need to home again. A power cut or an alarm can lose the position; then a job needs homing before it starts.

**Go To** in the Jog panel moves to a typed position in the selected work system, in the display units. A blank axis stays where it is. **∅ XY**, beside the jog buttons, goes to X0 Y0 of the work system and leaves Z alone. Both first show the full X, Y and Z target in a prompt. They use the selected jog speed. Z rises before X and Y move, and lowers after them. Once the machine is homed, a position outside the travel is refused; before that, the prompt says the limits are not checked. After an alarm or power-up the machine must be homed first, because the position is unknown. If AstriCut refuses a move, the reason appears under the fields. While it moves, **Go** becomes **Cancel**. Like a jog, it also stops if the window loses focus.

**Typed positions:** click X, Y or Z in the position readout, type a value in the display units and press Enter. After a prompt, the current position takes that value in the selected work system. The machine does not move; its work zero does. Escape restores the reading.

**Machine** in the work system menu shows machine coordinates in the readout, and Go To then uses them too. The controller keeps its work system, and a job runs as before. Machine coordinates cannot be zeroed or typed over.

| Jog speed | Step (step mode) | Feed |
|---|---|---|
| Micro | 0.001 in | 2 in/min |
| Slow | 0.005 in | 10 in/min |
| Normal | 0.010 in | 40 in/min |
| Rapid | 0.100 in | The controller's maximum for each axis (`$110`–`$112`) |

Machine profiles, jog speeds and key bindings are JSON files you can edit. See [config/README.md](config/README.md).

## Work on the source

Edit `src/app/bench/operator.css` for the skin, `src/app/index.html` for layout, `src/app/bench/operator.js` for interactions, and `src/server/services/machineconfig` for the configuration files. `./astricut` is the older launcher for a WSL checkout and still works with the simulator.

## Changing AstriCut with a machine in the loop

For anyone, person or agent, who updates AstriCut while it is connected to a real machine.

**Test everything live, now.** When the operator says the machine is clear to experiment with, run *every* feature on it with the new build: the ones you changed and the ones you did not. Do not leave tests for a later session, and do not let a simulator pass stand in for one. The simulator only knows what someone has already measured. If something truly cannot be tested, for example because it needs a tool fitted, say so in the same message, with the reason. Spindle tests do not need the VFD on: checking that the right commands reach Grbl, and that it reports the commanded speed, is enough. Anything past Grbl is not AstriCut's.

**Know the one real hazard.** On the Shapeoko 5 Pro the thing to avoid is hitting the BitSetter from the side. It stands in the south-east corner (front right, high X and low Y), at machine X -3.5 Y -1222. Before any X or Y move into the 10 in (254 mm) square in that corner, retract Z as the BitSetter routine does, to machine Z -5 mm or higher. That square is machine X above -255 and Y below -983. Check where the spindle is before the first move as well: it may already be in there and low.

Before moving:

- Ask what is fitted and what is clear: tool, chuck, fixtures, stock, VFD switch. Permission covers what was said and lasts until the setup changes. If a height limit was given, such as staying above the work Z zero, keep to it.
- Opening the USB port or plugging in the cable resets the controller and can start the spindle. Keep the VFD off for that, and leave the relay running between builds.
- Run test jogs and jobs near the centre of the travel. Read back the position and work zero before Start: a job is not checked against the travel limits, and the Shapeoko's soft limits are off, so a wrong zero runs the machine into its end stop.
- Note the work zeros (`$#`) before testing anything that writes them. Put them back afterwards unless told otherwise.
- Send units with every coordinate (`G20` or `G21`). A number read in the wrong units has already caused a collision with the BitSetter.

For each change:

1. Reproduce the complaint first, from the relay log or on the machine. Check the USB relay raw log and its gap count. It shows waits, ignored commands and moves nobody asked for.
2. Fix it, add a simulator case that fails without the fix, then build and install the real package.
3. Use the installed app as the operator does, with mouse and keyboard through computer control. Press every button and hotkey, and try each prompt with Enter and with Escape. The operator may be typing in another window, so check that AstriCut has the focus before sending keys.
4. Compare the relay log with what you meant to happen: the lines sent, the time between them and where the machine stopped. A screen that looks right is not enough.
5. Fix what you find and repeat, without waiting to be told.
6. Commit and push at each working point, and get finished work onto `main` through a pull request with passing checks.
7. Write findings into the machine's equipment record as you go. If the machine behaves differently from the simulator, correct the simulator (`emulator/`) and add a test there.

Profiles are copied to the user's configuration folder only once. When a shipped value in `config/machines` changes, change the installed copy as well, or the machine keeps the old one.

**Do not regress these.** Each was asked for by the operator, some more than once:

- Nothing locks out jogging: no alarm, Stop, fault or missing home position.
- Stop keeps the position. No re-homing afterwards.
- A jog key moves the machine at once and smoothly, with no step first, and letting go always stops it.
- Pause stops the spindle. Motion waits for the spindle to reach speed.
- Prompts share one style and open with **Confirm** selected, so Enter accepts.
- Every length on screen follows the display units.
- A button never does nothing: it acts, or says why not.
- The BitSetter cycle wastes no time and stays as high as it can: fast probe, short back-off, slow probe, then an immediate full-speed retract. The starting point was `programs/BitSetter_Measure.nc` in the equipment folder; compare any change with it.
- No `G28` at the end of programs, and no text or panels that do not earn their space.

## Verification

`.\build.cmd -Test` runs the unit tests, then 25 simulator cases twice against the packaged app, four at a time, each with its own ports and profile. A failure exits nonzero and prints the case, the job state and the last controller lines. To run some cases once: `ONLY` (names separated by commas), `ROUNDS` and `WORKERS` are environment variables of `bench/acceptance.mjs`, and `ASTRICUT_PACKAGE_EXE` names the app.

The simulator is an emulator of a Shapeoko 5 Pro, built from measurements on the machine: its Grbl settings, BitSetter trip and overtravel, feed hold and jog-cancel deceleration, silent homing and reset behaviour. The app, the development launchers and the test cases all use it, and it also runs on its own for other senders. See [emulator/README.md](emulator/README.md).

On Linux, install the dependencies with Yarn 1.22.22 and Node 24.21.0, build, then run the same cases from source:

```bash
bench/node_modules/.bin/playwright-core install chromium
node bench/acceptance.mjs
node --test bench/jog.test.mjs bench/program-checks.test.mjs bench/run-time.test.mjs emulator/grblsim.test.mjs
yarn test --runInBand
```

`bench/reference.mjs` records the clean-job bytes. Run it with WSL Node for AstriCut or with Windows Node and `--installed` for the installed gSender 1.6.6 server. The reference harness opens the shipped server bundle under its Electron runtime in Node mode and supplies a temporary profile path. It never opens a COM port.

`bench/window-smoke.mjs` exercises the Windows window with `./astricut --services` running. It accepts a screenshot output directory and optional `--hmr`, which temporarily changes and restores the operator stylesheet.

## Provenance and scope

Modified from Sienci Labs’ gSender v1.6.6, commit `45eedd4b51e7f81df8c9fa4ba47adfaef20e275e`. Astris Design adapted the operator view, launcher and simulator bench, and wrote the emulator, in December 2026. The software is GPL-3.0-only. See LICENSE, COPYING and THIRD-PARTY-NOTICES for gSender and CNCjs attribution. The dark palette follows the observed AstriSense Pro view. The AstriCut mark adapts the folded triangle from Astris Design’s AstrisLogo.png (Astris Internal), with two cut marks. Firmware binaries, vendor artwork, the tool mesh and private Astris assets are excluded.

This build is tested against the simulated Grbl workflow. grblHAL is not supported. PLAN.md is the original development plan, kept for its reasoning; this file describes the current state.

## Operator view

The bar under the toolpath holds **Start**/**Pause**, **Stop**, the work system (G54 through G59, or Machine), **∅ All**, **Home** and the job status, with the X, Y and Z work position below, each with its ∅ (zero) button at the right of the value. The top-bar Units button switches work and machine positions, feed, jog increments, offsets, preview grid and bounds, and open settings between millimetres and inches. The controller label shows its independent G20/G21 mode. MDI and file commands retain their original units. ∅ zeroes that axis at the current position. Zeroing sends an offset write without moving the tool or visiting the BitSetter. Stop halts the machine, then resets the controller. After an error in a job AstriCut stops the machine and clears the moves left in the controller. After an alarm, inspect the setup and home before starting a job.

**Tool offset** is the active work Z zero minus the machine Z where the BitSetter trips. The machine profile holds the setter's position. To change it, home, open Tool offset settings, and record the position above the setter or type it. **Measure Offset** and **Update Tool** both ask before the machine moves. The cycle retracts to machine Z −5 mm or keeps its current height when already above clearance. It then traverses to the saved XY, unless it is already there, and approaches Z −15 mm. A shallower saved Z raises the approach and, when needed, the clearance. The controller must report Idle at the expected coordinates before each descent. The fast probe seeks at 800 mm/min to a limit of machine Z −155 mm. Once contact is confirmed it backs off 4 mm, verifies release, and probes again at 100 mm/min. The slow pass travels up to 5.3 mm, which ends about 2 mm below the first trip, and uses the same machine Z limit. Only its confirmed trip sets the measured offset. The tool then retracts at full speed to the clearance height, with no wait. Probing temporarily selects G21 and restores G20 after measurement or after writing the updated work zero when the preceding job used inches. For a tool change, switch off the physical VFD and verify the probe circuit. Use **Update Tool** after the change: it probes the new tool and sets work Z zero to the new trip plus the stored offset, so the new tip reaches the same plane at Z 0. The offset is then recomputed against the corrected zero, so successive changes keep the plane. The field takes a typed offset. A solid green border means measured after the most recent Z zero; a dashed orange border means it was typed, or Z was zeroed or changed since, and **Update Tool** asks before using it. A probe failure, reset or disconnect writes no work Z. Use separate single-tool files. Embedded M6 jobs require splitting before Start.

The simulated BitSetter trips at machine Z −144.144 mm within 10 mm of X −1.5, Y −1221.5, as measured. Moves run in real time; see [emulator/README.md](emulator/README.md) to speed them up. Automatic in-file tool changes are not supported.

Open `fixtures/terraces.nc` for a nonplanar preview. Drag to orbit, Shift-drag to pan, scroll to zoom, and Fit to recenter. Click a vertex, the programmed end of a move or arc, to mark it with a white dot and show its X, Y and Z at the top right of the toolpath in the display units. These are the program's own work coordinates, whichever of G54 to G59 it selects. Click empty space to clear it. Thick orange lines are remaining cuts, thin lines are completed cuts, and dashed lines are rapid moves. The file row shows the current line. [Desktop workstation](docs/screenshots/workstation-1440.png) · [Compact workstation](docs/screenshots/workstation-800.png).

The top left of the toolpath shows the program's estimated duration, percent complete and time remaining. All three are in time, not lines. The estimate follows Grbl's planner: the controller's maximum rates, acceleration, junction deviation and arc tolerance (`$11`, `$12`, `$100`-`$122`), rapids, arcs, dwells, corner slowdown and the present feed and rapid overrides. Before connecting it uses the machine profile and the Shapeoko 5 Pro's settings. While a job runs, the number of moves waiting in the controller shows which move is being cut, and a clock counts within that move. The clock stops in a hold or pause. 100% appears only when the job has finished. After **Stop** the place is kept until the next start. A later start begins at that line's place in the program. Not counted: travel from where the machine stands to the first position, the approach and dwell of a later start, moves in machine coordinates (`G53`, `G28`, `G30`), `M0` pauses, and the spindle start after a pause.

### Shapeoko file checks and handover

The file row lists the tool numbers found in executable T words. AstriCut warns if motion follows M3/M4 before five seconds of dwell, or if the final positioning block uses G28. For spindle jobs, Start checks for at least 15.24 mm (0.6 in) of work Z and the work system selected by the file at spindle start. Verify the physical VFD is switched on before starting a cut. The simulator cannot sense its switch.

On ASTE-CN-0001, plugging in the USB cable or opening the serial port with DTR has spun the spindle. Switch off the VFD before either action. Before returning to Carbide Motion, inspect the controller offsets with `$#` and verify G54 is 0,0,0. Carbide Motion's BitSetter moves assume that offset.

## Continuous integration

The Windows workflow runs `build.cmd -Zip` on Windows Server 2025 and tests the extracted archive in a separate job without developer tools, network access or write access to the application folder. The tested archive is the run's `windows-candidate` artifact. `fixtures/reference-stream.nc` holds the 666 program bytes captured from gSender 1.6.6 by `bench/reference.mjs --installed`, excluding its periodic status and parser-state requests.

Every pull request update, push to main and version tag (`v*`) runs the Windows build and extracted-package tests. For a version tag, both package manifests must match the tagged version. Download the tested ZIP from that run.
