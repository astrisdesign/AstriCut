# AstriCut

Gcode sender for CNC machinery. The portable Windows x64 application runs its own Grbl 1.1 simulator. The development launcher uses WSL. The Windows Electron window uses gSender v1.6.6’s controller, TCP transport, character-counting sender and visualization worker. The operator view displays XYZ toolpath segments with an interactive orthographic camera. The server accepts only the loopback simulator at 127.0.0.1:9236.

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

Close AstriCut before running the socket suite. The harness starts its own API, renderer and simulator, uses a temporary server profile, and runs the simulator cases twice. A failure exits nonzero and prints the case, observed job state and last controller lines.

```bash
export PATH="$HOME/.local/astricut-tools/node_modules/.bin:$PATH"
bench/node_modules/.bin/playwright-core install chromium
# To use an existing Chromium installation, set ASTRICUT_CHROME to its executable.
node bench/acceptance.mjs
node --test bench/program-checks.test.mjs
yarn test --runInBand
```

`bench/reference.mjs` records the clean-job bytes. Run it with WSL Node for AstriCut or with Windows Node and `--installed` for the installed gSender 1.6.6 server. The reference harness opens the shipped server bundle under its Electron runtime in Node mode and supplies a temporary profile path. It never opens a COM port.

`bench/window-smoke.mjs` exercises the Windows window with `./astricut --services` running. It accepts a screenshot output directory and optional `--hmr`, which temporarily changes and restores the operator stylesheet.

The laptop passed all twelve simulator cases in two consecutive rounds. The upstream Jest suite reported 227 passing and three skipped tests. The clean comparison matched all 666 program bytes across 45 lines. The remaining bytes were periodic Grbl status and parser-state queries.

## Provenance and scope

Modified from Sienci Labs’ gSender v1.6.6, commit `45eedd4b51e7f81df8c9fa4ba47adfaef20e275e`. Astris Design adapted the operator view, launcher and simulator bench in December 2026. The software is GPL-3.0-only. See LICENSE, COPYING and THIRD-PARTY-NOTICES for gSender and CNCjs attribution. The dark palette follows the observed AstriSense Pro view. The AstriCut mark adapts the folded triangle from Astris Design’s AstrisLogo.png (Astris Internal), with two cut marks. Firmware binaries, vendor artwork, the tool mesh and private Astris assets are excluded.

This build qualifies the simulated Grbl workflow. Real COM/USB, machine motion and grblHAL remain unqualified. PLAN.md records the reviewed scope and the later bench milestones.

## Shapeoko setup on the simulator

The bar under the toolpath holds **Start**/**Pause**, **Stop**, the work system (G54 through G59), **∅ All**, **Home** and the job status, with the X, Y and Z work position below, each with its ∅ (zero) button at the right of the value. The top-bar Units button switches work and machine positions, feed, jog increments, offsets, preview grid and bounds, and open settings between millimetres and inches. The controller label shows its independent G20/G21 mode. MDI and file commands retain their original units. ∅ zeroes that axis at the current position. Zeroing sends an offset write without moving the tool or visiting the BitSetter. Jog buttons use the selected step. Hold an arrow key to jog X or Y and release it to cancel. Page Up and Page Down jog Z. Stop/reset interrupts the controller. After a controller or probe alarm, inspect the setup and home again. After a latched streaming fault, disconnect and reconnect before homing.

**Tool offset** is the active work Z zero minus the machine Z where the BitSetter trips. After homing, open Tool offset settings and record the machine position above the setter or enter the known machine XY and approach Z. The cycle retracts to machine Z −5 mm or keeps its current height when already above clearance. It then traverses to the saved XY and approaches Z −15 mm. A shallower saved Z raises the approach and, when needed, the clearance. The controller must report Idle at the expected coordinates before each descent. The fast probe seeks at 800 mm/min to a limit of machine Z −155 mm. Once contact is confirmed it backs off 6 mm, verifies release, and probes again at 200 mm/min. The slow pass travels up to 7.3 mm and uses the same machine Z limit. Only its confirmed trip sets the measured offset. Probing temporarily selects G21 and restores G20 after measurement or after writing the updated work zero when the preceding job used inches. For a tool change, switch off the physical VFD and verify the probe circuit. Use **Update Tool** after the change: it probes the new tool and sets work Z zero to the new trip plus the stored offset, so the new tip reaches the same plane at Z 0. The offset is then recomputed against the corrected zero, so successive changes keep the plane. The field takes a typed offset. A solid green border means measured after the most recent Z zero; a dashed orange border means it was typed, or Z was zeroed or changed since, and **Update Tool** asks before using it. A probe failure, reset or disconnect writes no work Z. Use separate single-tool files. Embedded M6 jobs require splitting before Start.

The bench defaults to a 1 mm radius switch centered at machine X −1.5, Y −1.5, with a trip at Z −103.5 mm. For a first simulated measurement, home, capture the setter position, then use Measure Offset. The plane, overshoot and tool-length changes in the tests are simulated. The shop's observed BitSetter location and release distance have not been qualified in AstriCut. USB, automatic in-file tool changes, and hardware recovery remain outside this simulator build.

Open `fixtures/terraces.nc` for a nonplanar preview. Drag to orbit, Shift-drag to pan, scroll to zoom, and Fit to recenter. Thick orange lines are remaining cuts, thin lines are completed cuts, and dashed lines are rapid moves. The file row shows the current line and percent complete. [Desktop workstation](docs/screenshots/workstation-1440.png) · [Compact workstation](docs/screenshots/workstation-800.png).

### Shapeoko file checks and handover

The file row lists the tool numbers found in executable T words. AstriCut warns if motion follows M3/M4 before five seconds of dwell, or if the final positioning block uses G28. For spindle jobs, Start checks for at least 15.24 mm (0.6 in) of work Z and the work system selected by the file at spindle start. Verify the physical VFD is switched on before starting a cut. The simulator cannot sense its switch.

On ASTE-CN-0001, plugging in the USB cable or opening the serial port with DTR has spun the spindle. Switch off the VFD before either action. Before returning to Carbide Motion, inspect the controller offsets with `$#` and verify G54 is 0,0,0. Carbide Motion's BitSetter moves assume that offset.

## Portable Windows candidate

The Windows portable workflow builds the x64 Electron directory on Windows Server 2025. Download the complete `windows-candidate` artifact from the run for the desired commit. Compare `Get-FileHash AstriCut-x64.zip` with `AstriCut-x64.sha256`, extract the whole ZIP, then open `AstriCut.exe`. Keep the executable beside its resources and DLLs. Quit before relaunching. The desktop profile is under `%APPDATA%\AstriCut Desktop`. The bundled controller accepts only the local simulator.

To reproduce the build in a fresh Windows x64 checkout, use Node 24.21.0 and Yarn 1.22.22. Run these commands in PowerShell:

```powershell
$env:CYPRESS_INSTALL_BINARY = '0'
yarn install --frozen-lockfile
npm --prefix bench ci
npm run build
yarn electron-builder --config bench/windows-builder.cjs --win dir --x64 --publish never
```

The CI workflow archives the entire `desktop-dist/win-unpacked` directory. Its separate qualification job records the loaded bindings, owning process, listener addresses, simulator traffic and ZIP digest. `fixtures/reference-stream.nc` contains the 666 program bytes captured from gSender 1.6.6 by `bench/reference.mjs --installed`, excluding its periodic status and parser-state requests.

For releases, configure the Windows signing certificate and password in the `WINDOWS_CERTIFICATE` and `WINDOWS_CERTIFICATE_PASSWORD` repository secrets. Require the package, extracted and source checks on main, protect version tags, and restrict approval of the windows-releases environment. Match the version in both manifests and the tag, including any prerelease suffix. The version workflow retrieves the successful main build for that commit and stages the signed ZIP and qualification evidence in a draft.

On a restored Windows 11 x64 guest, disable WSL and external networking. Use a standard account without developer tools. Transfer the draft ZIP, checksum and reference fixture. Verify the digest, extract under a fresh path with spaces, launch from Explorer, import the fixture, verify its preview and run to Idle. Change a setting, quit, check both ports are free, relaunch and check persistence. When a prior profile is available, test upgrade and rollback against a copy. Record the OS build, tag, commit, digest, operator, prior-profile result and test evidence. Attach the report as `windows11-qualification.json` using the fields checked by `bench/qualify-release.mjs`. Run Qualify version manually on the same protected tag for publication. A changed ZIP requires fresh qualification.
