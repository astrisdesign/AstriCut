# AstriCut configuration files

AstriCut reads machine profiles and key bindings from JSON files. On first start it copies the files in this folder to your configuration folder and reads them from there. It never overwrites a file that already exists.

| Build | Configuration folder |
|---|---|
| Packaged app | `%APPDATA%\AstriCut Desktop\config` |
| `npm run dev` | `%APPDATA%\AstriCut\config` |

`ASTRICUT_CONFIG_DIR` overrides the folder. The path in use is shown under **Connection settings** in the app, next to **Reload configuration**, which rereads the files without a restart. Disconnect first. If a file is invalid, AstriCut names the file and the field, and uses the shipped copy where there is one. To return to a shipped file, delete yours and restart.

## Machine profiles: `machines/<id>.json`

One file per machine. `id` must match the file name. Lengths are millimetres in machine coordinates and feeds are mm/min, except in `jogSpeeds`, which uses inches.

| Field | Meaning |
|---|---|
| `simulated` | Shows the SIMULATED badge |
| `connection` | TCP address of the relay or simulator, and the hint shown when it cannot be reached. Only loopback addresses are accepted |
| `travel` | Lowest and highest machine position for jogging, per axis. Jogs stop at these limits once the machine is homed. Program files are not checked against them |
| `home` | Machine position after homing. Homing counts as complete only here |
| `jogSpeeds` | The entries in the Jog Speed menu, in order. `inchesPerMinute` may be `"max"`: the controller's own maximum rate (`$110`–`$112`), read on connecting |
| `defaultJogSpeed` | The speed selected at start-up |
| `bitSetter` | Tool-setter XY, approach and clearance heights, lowest probing height, feeds, back-off and slow-probe distance. The slow probe must travel further than the back-off, or it never reaches the switch. **Save coordinates** in the app writes `x`, `y` and `approachZ` here |
| `controllerSettings` | Grbl settings expected on this machine. AstriCut warns if the controller reports something else. It never writes them |

## Key bindings: `keybindings.json`

Each entry maps a key to an action. Keys use the browser's [`KeyboardEvent.key`](https://developer.mozilla.org/docs/Web/API/UI_Events/Keyboard_event_key_values) names; letters are not case-sensitive. Number-pad keys match the character they type. `Space` is the space bar. Combinations are written like `Shift+Alt+S`; Shift needs Ctrl or Alt with it. Keys are ignored while a prompt is open, and plain keys while you type in a field. `pause` always works while a job runs.

| Action | Effect |
|---|---|
| `home` | Home all axes, after a prompt |
| `zero-x`, `zero-y`, `zero-z`, `zero-all` | Zero the active work system at the current position, after a prompt |
| `jog-x-minus`, `jog-x-plus`, `jog-y-minus`, `jog-y-plus`, `jog-z-minus`, `jog-z-plus` | Jog that way: while held in continuous mode, one step per press in step mode. An X and a Y key together jog at 45° |
| `pause` | Pause the job and stop the spindle. With no job running, stop a jog and the spindle |
| `spindle` | Turn the spindle on at the speed in the Spindle RPM field, or off |
| `jog-mode` | Switch between continuous and step jogging |
| `jog-speed-1` … `jog-speed-9` | Select that entry of `jogSpeeds` |
