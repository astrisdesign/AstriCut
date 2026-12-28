# Tauri migration

Keep Electron for the first Windows ZIP. Revisit Tauri after the extracted Electron application completes an offline simulator job. This recommendation comes from source review. A Windows Tauri prototype has yet to establish runtime behavior.

## What carries over

The active window in `bench/window.cjs` is a sandboxed browser pointed at a loopback URL. It has no preload or IPC bridge. The renderer already runs under Chromium in the acceptance suite. The upstream Electron main process is outside the bench launch path. Preserve the operator view, reference traffic, simulator-only destination check and acceptance assertions. [Reviewed source](https://github.com/astrisdesign/AstriCut/tree/1283230d8a258d5fe2d8f9e81f60eed874b50d98)

The controller uses Express, Socket.IO, gSender’s streaming logic and native serialport bindings. A Tauri shell could ship Node and run the existing services as a child process. Supply a profile path independently of the Electron import in CNCEngine, stage the external dependencies and qualify the native bindings against the bundled Node runtime. Removing Node would require a separate controller and transport rewrite and renewed qualification of the transmitted bytes. [Tauri Node sidecars](https://v2.tauri.app/learn/sidecar-nodejs/)

## Windows qualification

The shell must own both listeners, focus the existing window on a second launch and preserve navigation restrictions. Test ordinary exit and forced termination. A surviving child could hold either port and prevent immediate relaunch.

Evergreen WebView2 can run offline once installed, but its version can change independently of the ZIP. A fixed runtime makes the renderer version part of the qualified artifact and increases its size. Verify the extracted ZIP on the target guest since Tauri documents MSI and NSIS installer workflows. [Tauri Windows distribution](https://v2.tauri.app/distribute/windows-installer/) · [Microsoft WebView2 distribution](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)

Keep the browser-level cases. Replace the Electron-specific window driver with a Tauri WebDriver test and provision the matching Edge driver before disconnecting the guest. [Tauri WebDriver testing](https://v2.tauri.app/develop/tests/webdriver/)

## Prototype decision

On clean offline Windows 11, wrap the qualified service directory with Tauri and a bundled Node runtime. Import the reference fixture, inspect its preview and compare the completed job traffic. Launch a second instance and confirm it focuses the first. After normal exit and after killing the shell, confirm the child has exited, both ports are free and immediate relaunch succeeds. Reconsider the shell only with these results and the measured ZIP size for the chosen WebView2 mode.
