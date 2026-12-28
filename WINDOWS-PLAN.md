# AstriCut Windows support plan

**Temporary. Remove this file when implementation is complete.** Keep the build, test and release instructions in `README.md`.

Build and test the Windows x64 ZIP on every PR update and every push to `main`. Ship the verified ZIP with every version, including prereleases. The first target is a Windows 11 x64 workstation running the simulator offline.

## 1. Start the services from AstriCut.exe

Keep `AstriCut.cmd` and `astricut` for WSL development. Adapt `bench/window.cjs` so the packaged Electron app takes the single-instance lock, starts the simulator on `127.0.0.1:9236`, and serves the built renderer and API on `127.0.0.1:5176`. Open the window when both services are ready. Preserve the navigation restrictions and the controller’s simulator-only destination check.

Separate argument parsing in `src/server-cli.js` from server startup. Start the factory in `bench/grbl.mjs` with explicit settings. If either port is busy, report it and close only the services this launch started. Never connect to an existing listener. A second launch should focus the first window.

Set profile, settings and log paths before loading services. Isolate development, installed and test data. Use disposable paths for Electron `userData` and home-directory settings in tests. Run as a standard user with a read-only application directory.

## 2. Build one portable ZIP

Choose a named Windows x64 build image and lock the Node, Yarn, Electron, electron-builder and workflow action versions. Install from frozen locks on Windows, including separate bench dependencies for automation. Fail on manifest or lock drift. Keep WSL dependencies out of the package.

Stage the desktop entry and runtime dependencies in one application directory. The root build writes `output/renderer`, while `esbuild.config.js` stages `dist/gsender` with `src/package.json`. Place the renderer beside the bundled server where `src/server/bench-app.js` resolves it. Include the preview assets, simulator, server resources, Electron runtime, DLLs and unpacked native bindings. Rebuild incompatible bindings for the pinned Electron x64 runtime before packaging.

Use electron-builder’s directory target. Include licenses, third-party notices and corresponding source information. Resolve signing before distribution and sign before archiving. ZIP the entire directory once per candidate. Record the commit, tool and image versions, lockfile hashes and ZIP SHA-256.

## 3. Require an extracted-app test on every update

Keep the WSL source suite. Make the Windows build and package test required on PR creation, reopening, every new PR head (including drafts), and every push to `main`. Run both on the current revision without path exclusions. Block merge on a missing or failed required check. A failed main build blocks release of that commit.

1. Transfer the ZIP to a separate Windows x64 test job. Check its digest and extract to a fresh path containing spaces outside the checkout. Disable external networking and retain loopback. Start the extracted `AstriCut.exe` as the user would. Keep the test driver outside the app.
2. Verify the process path and version. Load the required `serialport` and `usb` bindings inside packaged Electron without opening a device. Check that the app owns both loopback listeners and serves its bundled HTML, scripts, styles and preview assets.
3. Import the reference fixture through the window, check preview bounds and zoom, run the job to Idle and compare the transmitted bytes with the reference. Save a setting, quit, check that both ports are free and relaunch to verify persistence.
4. Fail on any missing resource, load error, timeout, unexpected listener, WSL invocation or fallback to developer tools. Capture process paths, listeners, logs, job trace and digest. Prove the check fails by removing a required binding and a renderer asset from separate disposable extractions.

The harness for the 16 cases in `bench/acceptance.mjs` starts Vite, an API on port 8106 and a test simulator. Split startup from assertions. Run the packaged cases against the executable’s own window, API and simulator with **no harness Vite, API or simulator**. Add test-only controls for faults and service restart, disabled during ordinary launch. Run all source and packaged cases twice and fail on skipped cases. Cover second launch, occupied ports, immediate relaunch and refusal of non-simulator destinations with test doubles.

Make the first milestone one offline job from the extracted ZIP with both native bindings loaded. Complete the full suite before enabling release publication.

## 4. Verify and ship every version

Require a protected version tag on a reviewed `main` commit. Match the AstriCut version across manifests, executable and tag, including any prerelease suffix. Record the upstream gSender base separately. Upload the candidate to a draft release and run the full Windows package suite on that archive.

For every version, restore a clean Windows 11 x64 VM with WSL disabled, no source checkout and no Node, Yarn or developer tools, and external networking off. Bring in only the ZIP, checksum and fixture. As a standard user, verify the digest, extract, launch from Explorer and repeat the offline job, persistence and shutdown checks. Check upgrade and rollback with a copy of the prior profile when available. Record the OS build, commit, digest and results.

Require both test reports to match the candidate commit and SHA-256. Missing, skipped, cancelled, failed or mismatched checks leave the release unpublished. Retry qualification on the same bytes. Any replacement starts qualification again. Publish the exact tested ZIP, checksum, source reference, results and simulator-only scope together. Verify the public download against the tested digest before marking the version shipped. A correction after publication takes a new version.

## 5. Qualify hardware separately

Keep COM ports and physical machine operation out of package tests. Require separate review and hardware qualification before enabling a machine. Record the ZIP digest, machine, controller, firmware, operator and result for that qualification.
