# AstriCut local development plan

Reviewed 2026-12-24 against a fresh clone of upstream gSender and the Windows laptop. Statements below are marked **checked** (read in the upstream source or observed on the laptop) or **not yet run**. This is the pre-implementation review. See [README.md](README.md) for the implemented WSL setup and simulator results.

## Recommendation

Fork gSender at the `v1.6.6` release tag and change as little as possible:

1. Rebrand and reskin it to the AstriSense Pro look using gSender's existing dark theme and layout.
2. Leave the controller, sender and visualizer code untouched until tests describe their current behavior.
3. Test against a simulated controller over gSender's existing TCP connection path before any COM port or machine is involved.

A rewrite in Vue/Tauri (the AstriSense stack) would put serial streaming and the toolpath preview back on the critical path for no operator benefit. It is not planned.

## Baseline

- **Pin:** tag `v1.6.6`, commit `45eedd4b51e7f81df8c9fa4ba47adfaef20e275e` (2026-12-02). Checked. [Source at tag](https://github.com/Sienci-Labs/gsender/tree/45eedd4b51e7f81df8c9fa4ba47adfaef20e275e)
- The first draft pinned `cba05a910392866a3125549f1a50e0810bcadf20` and called it 1.6.6. That commit is the tip of `master` on 2026-12-16, six commits after the tag (two rotary/laser fixes and a README edit). `package.json` still reads 1.6.6 there, which is why it looked like the release. Use the tag: it matches the installer already on the laptop, so the fork can be compared with a known release.
- **Installed reference:** gSender 1.6.6 is installed at `C:\Program Files\gSender`. This is the unchanged baseline for side-by-side comparison. Checked.
- Stack at the pin (checked): Electron 38, React 18, Vite 7, Tailwind, Socket.IO, `serialport` 13, Jest 30, Yarn Classic 1.22.22. Controllers exist for Grbl and grblHAL only.

## What AstriSense Pro shows

Evidence is one 800 × 630 capture of the disconnected AstriSense Pro 0.1.0 window.

Observed:

- Dark flat theme. Sampled colors: window `#1e1e1e`, side pane `#252525`, panel headers and buttons `#2a2a2a`, borders about `#3c3c3c`, logo red about `#86222e`, light grey text.
- Header row: logo left, large centered product name, italic version and two round icon buttons right (a sun and a circular arrow; their functions are not established).
- Left: one large "Data View" panel with Load / Export / Clear in its header and an empty-state line that tells the operator what to do next.
- Right: tabbed panels stacked vertically. Serial Connection (Port, Refresh, Baud Rate 115200, Connect) beside Key Bindings; below, Received Data beside Messages with a Reset button; an MDI entry with Send at the bottom.
- Rounded thin-bordered panels, geometric sans-serif type (looks like Montserrat; not confirmed).
- At this size the right pane already clips its tabs and the Send button and shows nested scrollbars.

Not established by the capture: live plotting, keyboard behavior, any connected-state layout. Pro is a Tauri app and its source is not in the monorepo, so exact fonts and style values are not available from here. Getting Pro's stylesheet from its maintainers would replace the sampled values.

**Correction to the first draft.** It told the implementer to avoid Pro's graphics and to invent distinct icons and a new look. Pro is an Astris product and the request is that AstriCut look like it. Match the look deliberately. The one real constraint is licensing: anything copied into AstriCut is published under GPL once the repository is public, and the Astris logo is a trademark question. Clayton decides whether the logo ships in the public tree (see Open issues).

## UI plan

gSender already groups the screen the way a sender needs (visualizer left, DRO and jog right, file / job / console along the bottom). Keep that layout. Change the skin and four behaviors.

**Skin (first milestone).**

- Tailwind is configured with `darkMode: 'class'`, the source carries about 680 `dark:` classes, and a `useDarkMode` hook exists. Checked. Force dark on and retune the dark palette to the Pro colors above. Expect gaps where a component has no dark variant; fix them as found.
- Header: AstriCut name centered, version right, Astris-style logo left (subject to the logo decision).
- Panel treatment from Pro: thin rounded borders, panel title bar with its actions on the right, flat buttons.
- Remove Sienci branding, the machine-vendor artwork and the splash screen.

**Ideas borrowed from Pro.**

- Empty states that say what to do next ("Load a file to preview it", "Connect to a controller to jog").
- Connection as a compact card: port, refresh, baud, Connect in one place, collapsing to a status line once connected.
- Raw traffic and MDI together in one console panel, with a Reset.
- A Key Bindings tab beside the connection card instead of a settings page.

**Improvements over both.**

- Machine state, units and Hold stay visible in every view and at every window size.
- A clear "SIMULATED" marker whenever the connection is not a real controller.
- Selecting a controller error in the console shows the G-code line that caused it.
- No nested scrollbars. Verify at 800 × 630 and at 125% Windows scaling, where Pro already clips.

## Windows edit / build / run loop

Not yet run. The commands are derived from the upstream scripts and release CI, with the laptop checked for tools.

**Laptop state (checked 2026-12-24).** Node 26.13.1 and Git for Windows are installed. Yarn is not on PATH. `bash` on the Windows PATH resolves to the WSL launcher (`WindowsApps\bash.exe`), not Git Bash.

**Consequences.**

- Upstream release CI pins Node 24.21.0, Yarn 1.22.22 and node-gyp 13.0.2. Vite 7 needs Node 20.19+ or 22.12+, so the `>=18` in `package.json` is not a usable floor. Node 26 is untested upstream. Try it first; if install or the serial module fails, install Node 24.21.0 beside it rather than debugging.
- Several scripts shell out to `bash`, `rm`, `cp` and `curl`, including `prepare`, which runs during install. Run every command from **Git Bash**. From PowerShell or cmd those scripts would execute inside WSL against the wrong filesystem.
- Keep the checkout on the Windows filesystem (for example `C:\dev\AstriCut`) so Electron and COM ports are native.

```bash
# Git Bash
npm install -g yarn@1.22.22
git clone https://github.com/Sienci-Labs/gsender.git AstriCut
cd AstriCut
git switch -c astricut v1.6.6
yarn install --frozen-lockfile
yarn electron:dev
```

Corrections to the first draft's commands (all checked against the scripts):

- `(cd src/app && yarn install --frozen-lockfile)` is removed. `src/app` has no lockfile. The second lockfile is `src/yarn.lock`, and it is used only when packaging.
- `yarn prebuild-dev` is removed. `electron:dev` runs `build-dev`, whose pre-hook already runs it.

**What `electron:dev` starts.** esbuild in watch mode for the server and main process, the server under nodemon on port 8000, Vite on port 5173, and Electron pointed at Vite. React and CSS edits hot-reload in the open window. Server edits restart the server under the running window, which drops any open connection.

**Fix before first run with anything attached (checked in source).**

- In development the server is started outside Electron and listens on `0.0.0.0:8000`, and Vite runs with `--host`. Anyone on the LAN can reach the controller API. Add `-H 127.0.0.1` to the `start-dev` scripts and remove `--host` from `vite:dev`.
- The fork shares the installed gSender's identity. Both use the app name `gSender`, so they share `%APPDATA%\gSender` settings and the single-instance lock: one will refuse to start while the other runs, and the fork would edit the installed app's machine profile. Change `name`, `productName` and `appId` to AstriCut as the first commit after the baseline.
- Sentry starts when `NODE_ENV=production` with Sienci's DSN hardcoded in `src/main.js`, and the Windows build checks GitHub for updates at startup. Neither runs in the dev loop. Remove both before making any packaged build. PostHog needs build-time tokens that a local build does not have; remove it anyway.

**Packaged build.** For a binary to run without the dev servers, build an unpacked directory first. Upstream's `build:windows` goes through `scripts/electron-builder.sh` and a DigiCert signing hook (`WindowsSigner.js`) that will not work locally. Use a local config with signing and publishing off and target `--dir`. Not yet run; record the working command here after the first success.

**Daily loop.** Open the dev app with a file loaded and the simulator connected. Edit a component or CSS. The change should appear without losing the loaded file. Server or main-process edits happen only with no machine connected.

## Controller behavior: keep upstream

The first draft described a new service layer with an ordered writer, an injectable transport and its own byte accounting. Most of that already exists upstream, and rewriting it is the riskiest thing this project could do. Simplify:

- Upstream's `Sender` already streams by character counting. For Grbl it starts with a 100-byte window and widens it from the buffer size the controller reports. Realtime commands (status, hold, resume, jog cancel) already bypass the queue. Checked in `src/server/lib/Sender.js` and `controllers/Grbl/GrblController.js`.
- Do not modify `src/server/controllers` or `src/server/lib/Sender.js` in the first milestones. If a behavior below fails, write the failing test first, then make the smallest fix.
- No new transport abstraction. The simulator attaches where a real device does.

Scope: Grbl 1.1 three-axis first, grblHAL qualified separately. A MAYA Gateway speaks a different protocol; the MAYA emulator being built in parallel cannot stand in for a CNC controller.

**Behaviors AstriCut must show.** Each maps to a simulator case below. These are requirements to test, not claims about what upstream does today.

1. A job is finished only after the last line is acknowledged and the controller reports Idle.
2. On `error:` or `ALARM:` during a job, sending stops and the operator is told that already-buffered moves may still run.
3. A lost port or controller reset ends the job. Reconnecting never resumes, unlocks or re-homes by itself.
4. Jogging stops on key release and on window focus loss.
5. MDI, zeroing and macros are blocked while a job runs.
6. Hold is labelled as a controlled deceleration, not a stop.
7. After a renderer reload or server restart mid-job, the UI shows the true job state or a fault. It never shows "idle" while the controller is moving.

Software Hold is not an emergency stop: the machine decelerates, and a controller that has lost its host keeps executing what it has buffered. A reachable physical e-stop and a supervised first run are prerequisites for live motion. [Grbl v1.1 interface](https://github.com/gnea/grbl/wiki/Grbl-v1.1-Interface)

## Simulator and acceptance

**Simulator.** gSender can connect to a controller over TCP as well as a COM port (checked in `SerialConnection.js`). So the first simulator is a small Grbl 1.1 emulator listening on `127.0.0.1`, with no virtual COM driver needed. It must model the receive buffer, status reports, hold / resume / reset, alarms and timed motion, and accept scripted faults: delayed or split replies, an `error:` on line N, an alarm mid-job, a dropped socket. grblHAL publishes a firmware simulator ([grblHAL/Simulator](https://github.com/grblHAL/Simulator)) that would give real firmware behavior instead of an imitation; whether it builds and exposes a socket on this laptop is unverified, so the scripted emulator is the baseline.

**What upstream's tests cover (checked).** `yarn test` runs Jest: 25 test files, mostly parsers, firmware detection and a few UI features, none covering a full job stream. The Cypress suite drives the UI at `localhost:8000` against a connected machine. It is not an offline check until the simulator stands in for that machine, and its report scripts use Windows cmd syntax.

**Milestone 1: offline reskin demo. Exit: reproducible on the laptop.**

- Dev app starts from the commands above; the working Node version is recorded.
- AstriCut identity and its own settings folder; installed gSender still starts beside it.
- Dark Pro-style skin on the main screen, usable at 800 × 630 and at 125% scaling.
- A metric and an inch file load and preview offline, and the bounds match the known geometry of the fixture.
- A CSS edit is visible in under two seconds with the file still loaded.
- Server and Vite listen on loopback only (confirm with `netstat`).

**Milestone 2: simulated job loop. Exit: every case passes twice in a row.**

| Case | Pass condition |
| --- | --- |
| Clean job | Lines sent equal lines acknowledged; "finished" appears only after Idle |
| Buffer pressure (slow simulated motion) | Unacknowledged bytes never exceed the simulator's buffer |
| `error:` on line N | Sending stops; the console names line N and its text |
| Alarm mid-job | Job ends; no automatic unlock; no further writes |
| Hold, then resume | State shows Hold; nothing new is sent until resume |
| Socket dropped mid-job | Job marked interrupted; file stays loaded; Start disabled with a reason |
| Reconnect after drop | No automatic resume, unlock or homing |
| Reply split across packets | Parsed the same as an unsplit reply |
| Jog held, then window loses focus | Jog cancel is sent |
| MDI, zero or macro during a job | Refused |
| Renderer reload mid-job | UI returns to the true job state |
| Server restart mid-job | UI shows a fault, never a false idle |

Compare the bytes sent for the clean job between AstriCut and the installed gSender 1.6.6 against the same simulator. Any difference must be explained.

**Milestone 3: COM port bench.** Repeat the clean, drop and hold cases through a real Windows COM port: a virtual pair to the emulator, then a real Grbl board with motors and spindle disconnected. This is the only step that exercises the Windows serial driver, port-busy handling and USB unplug.

**Milestone 4: first supervised motion.** Operator checks offsets and the e-stop, then runs a spindle-off air job with clear travel. Record travel, end position and units against the fixture. Sign off Grbl and grblHAL separately, naming the board and firmware version.

**Deferred until each has its own cases.** Probing, tool changing, rotary, laser, start-from-line, firmware flashing, remote / phone control, gamepad and macros. Hide these in the UI, including their keyboard shortcuts, until qualified. Firmware flashing and remote control are the first to remove outright.

## License and provenance

Checked at the pin:

- `LICENSE` is a seven-line notice: Copyright (C) 2025 Sienci Labs Inc., GPL "under version 3 of the License". That is version 3 only, with no "or later". The full GPL text is not in the repository.
- Source files carry the same GPLv3 header with Copyright (C) 2021 Sienci Labs Inc. The README says GPLv3.
- `package.json`, `src/package.json` and `src/app/package.json` all say `MIT`. That conflicts with the LICENSE file and the file headers and is almost certainly a leftover from CNCjs. Treat the code as GPL-3.0-only and correct the fork's manifests.
- gSender descends from CNCjs (MIT). The README says so, and `src/app/src/lib/GCodeParser.ts` is marked as forked from `cncjs/gcode-parser`. No CNCjs copyright or MIT notice was found in the tree. MIT requires that notice to travel with the code, so add the CNCjs notice to AstriCut's third-party notices.
- Binary and vendor assets in the tree: four firmware images under `src/server/lib/Firmware/Flashing/` (`slb_orange.hex`, `mk1_20220214.hex`, `mk2_20220214.hex`, `grblsept15.hex`), `examples/grblflashing/filetoflashuno.hex`, `src/app/assets/models/stl/bit.stl`, splash screens, icons, and Sienci and machine-vendor artwork. None has separate terms. The firmware has no corresponding source in the repository.

Rules for AstriCut:

1. Licence is GPL-3.0-only. Add the full GPLv3 text as `COPYING`, keep Sienci's notices and file headers, and state in the README that AstriCut is modified from gSender v1.6.6, with dates carried by git history.
2. Remove the firmware images and the flashing feature rather than try to source them. Replace Sienci and vendor branding. Keep `bit.stl` only if its origin is confirmed.
3. Sienci's and gSender's names and logos are not licensed by the GPL. Describe AstriCut as "based on gSender" and nothing more.
4. Private local use triggers no obligation. Obligations start when a binary or the source is given to someone else: from then on, every binary needs its exact source (lockfiles and build scripts included) available with it.
5. Before the first binary release, inventory what actually ships (Electron and Chromium licence files, npm dependency notices) from the unpacked build. That inventory is open until a packaged build exists.

A lawyer has not reviewed this section. It is an engineering reading of the upstream files.

## Open issues

1. **Logo and Pro assets in a GPL tree.** Does the Astris logo ship in the public repository, and may Pro's stylesheet and fonts be copied in? Needed before the repository is published, not before local work.
2. **Pro's source or stylesheet.** Without it the palette and font are sampled from one screenshot.
3. **Node version.** Node 26 on the laptop against upstream's pinned 24.21.0 is untested.
4. **Target machine.** Which controller board and firmware AstriCut will first drive. This sets whether Grbl or grblHAL is qualified first and what the simulator imitates.
5. **Dark theme coverage.** How complete upstream's dark styling is will only be known once it is switched on.
6. **Only the disconnected Pro view has been seen.** Any borrowing from Pro's connected or plotting views needs a capture of them.
