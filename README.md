# AstriCut

Gcode sender for CNC machinery. This version runs a Grbl 1.1 simulator bench on Windows with WSL. The Windows Electron window uses gSender v1.6.6’s controller, TCP transport, character-counting sender and visualization worker. The operator view displays XYZ toolpath segments with an interactive orthographic camera. The server accepts only the loopback simulator at 127.0.0.1:9236.

## Launch and edit

After setup, run from the checkout in WSL:

```bash
./astricut
```

Click **Connect**, select **Load file**, open `fixtures/metric.nc` or `fixtures/inch.nc`, then select **Start**. During a job the same button reads **Pause**, then **Resume** once the hold completes. **Stop** stays separate. Both files describe a 25.40 × 12.70 mm rectangle. The console shows controller traffic. Select an error’s line number to inspect the rejected command. Close the window to stop the services.

Edit `src/app/bench/operator.css` for the skin, `src/app/index.html` for layout and `src/app/bench/operator.js` for interactions. Vite refreshes the running view. Close the app and relaunch after server or visualization-worker changes.

To run the compiled renderer, append `--built` to the launch command. It uses the existing build under `output/`, building once if missing. To rebuild after an edit:

```bash
export PATH="$HOME/.local/astricut-tools/node_modules/.bin:$PATH"
npm run build
./astricut --built
```

Both modes start the simulator. The compiled mode serves the renderer and Socket.IO on 127.0.0.1:5176. In edit mode Vite serves that address and proxies the socket to 127.0.0.1:8106. The native window uses %APPDATA%\AstriCut. The WSL server uses ~/.astricut_rc. The launcher and Electron each enforce one AstriCut instance.

## Set up a checkout

On x64 Windows with WSL and Windows interop enabled, open a WSL shell with Git, npm, curl, unzip, flock and native Node build tools installed. Clone onto the WSL filesystem:

```bash
git clone https://github.com/astrisdesign/AstriCut.git
cd AstriCut
npm install --prefix "$HOME/.local/astricut-tools" node@24.21.0 yarn@1.22.22
export PATH="$HOME/.local/astricut-tools/node_modules/.bin:$PATH"
CYPRESS_INSTALL_BINARY=0 yarn install --frozen-lockfile
bash bench/install-windows-runtime.sh
npm --prefix bench ci
npm run build
```

The setup script checks the official Windows Electron archive against the SHA-256 supplied by the pinned Electron package. It installs under %LOCALAPPDATA%\AstriCut. The Windows runtime, generated bundles and dependencies stay outside git.

## Verification

Close AstriCut before running the socket suite. The harness starts its own API, renderer and simulator, uses a temporary server profile, and runs all thirteen cases twice. A failure exits nonzero and prints the case, observed job state and last controller lines.

```bash
export PATH="$HOME/.local/astricut-tools/node_modules/.bin:$PATH"
bench/node_modules/.bin/playwright-core install chromium
# To use an existing Chromium installation, set ASTRICUT_CHROME to its executable.
node bench/acceptance.mjs
yarn test --runInBand
```

`bench/reference.mjs` records the clean-job bytes. Run it with WSL Node for AstriCut or with Windows Node and `--installed` for the installed gSender 1.6.6 server. The reference harness opens the shipped server bundle under its Electron runtime in Node mode and supplies a temporary profile path. It never opens a COM port.

`bench/window-smoke.mjs` exercises the Windows window with `./astricut --services` running. It accepts a screenshot output directory and optional `--hmr`, which temporarily changes and restores the operator stylesheet.

The laptop passed all twelve simulator cases in two consecutive rounds. The upstream Jest suite reported 227 passing and three skipped tests. The clean comparison matched all 666 program bytes across 45 lines. The remaining bytes were periodic Grbl status and parser-state queries.

## Provenance and scope

Modified from Sienci Labs’ gSender v1.6.6, commit `45eedd4b51e7f81df8c9fa4ba47adfaef20e275e`. Astris Design adapted the operator view, launcher and simulator bench in December 2026. The software is GPL-3.0-only. See LICENSE, COPYING and THIRD-PARTY-NOTICES for gSender and CNCjs attribution. The dark palette follows the observed AstriSense Pro view. The AstriCut mark adapts the folded triangle from Astris Design’s AstrisLogo.png (Astris Internal), with two cut marks. Firmware binaries, vendor artwork, the tool mesh and private Astris assets are excluded.

This build qualifies the simulated Grbl workflow. Real COM/USB, machine motion and grblHAL remain unqualified. PLAN.md records the reviewed scope and the later bench milestones.

## Shapeoko setup on the simulator

The bar under the toolpath holds **Start**/**Pause**, **Stop**, the work system (G54 through G59), **∅ All**, **Home** and the job status, with the X, Y and Z work position below, each with its ∅ (zero) button at the right of the value. The status strip shows machine position. ∅ zeroes that axis at the current position. Zeroing sends an offset write without moving the tool or visiting the BitSetter. Jog in three axes using the selected metric step. Stop/reset interrupts the controller. After a controller or probe alarm, inspect the setup and home again. After a latched streaming fault, disconnect and reconnect before homing.

**Tool offset** is the active work Z zero minus the machine Z where the BitSetter trips. After homing the simulator, open Tool offset settings and record the machine position above the simulated sensor once, or enter the known machine X, Y and search Z directly. Search Z can be entered for the shortest expected tool without a setup jog down to the sensor. The saved XY locates the setter and the recorded Z sets the lower probing limit together with the selected stroke. Measure Offset and Update Tool retract to simulator home clearance, traverse in machine coordinates, then probe the descent at 75 mm/min. Each move waits for the previous target and Idle. For a tool change, switch off the physical VFD and verify the probe circuit. Use **Update Tool** after the change: it probes the new tool and sets work Z zero to the new trip plus the stored offset, so the new tip reaches the same plane at Z 0. The offset is then recomputed against the corrected zero, so successive changes keep the plane. The field takes a typed offset. A solid green border means measured after the most recent Z zero; a dashed orange border means it was typed, or Z was zeroed or changed since, and **Update Tool** asks before using it. A probe failure, reset or disconnect writes no work Z. Use separate single-tool files. Embedded M6 jobs require splitting before Start.

The bench's synthetic contact plane is Z −3.5 mm, two millimetres below its home. For the first simulated probe, stay at home XY and use a 3 mm stroke. The plane, overshoot and tool-length changes in the tests are simulated. The shop's observed BitSetter location and release distance have not been qualified in AstriCut. USB, automatic in-file tool changes, and hardware recovery remain outside this simulator build.

Open `fixtures/terraces.nc` for a nonplanar preview. Drag to orbit, Shift-drag to pan, scroll to zoom, and Fit to recenter. Thick orange lines are remaining cuts, thin lines are completed cuts, and dashed lines are rapid moves. The file row shows the current line and percent complete. [Desktop workstation](docs/screenshots/workstation-1440.png) · [Compact workstation](docs/screenshots/workstation-800.png).
