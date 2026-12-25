import { io } from 'socket.io-client';
import { viewer, drawPreview } from './preview.js';
import { loadProgram, saveProgram } from './file-store.js';
const $ = (id) => document.getElementById(id);
const host = '127.0.0.1',
    socket = io({ transports: ['websocket'] });
let connected = false,
    workflow = 'idle',
    machine = '',
    jogging = false,
    fault = '',
    waiting = false;
let jobFaulted = false,
    awaitingReset = false;
let status = {},
    modal = {},
    homed = false,
    homing = false;
let probe,
    pending,
    timer,
    note = '';
// Tool offset D = active work Z zero (machine) − BitSetter trip (machine).
// measured: taken by probe against the work zero recorded in `wco`.
let tool = JSON.parse(localStorage.getItem('astricut.tool') || 'null');
const saveTool = () =>
    localStorage.setItem('astricut.tool', JSON.stringify(tool));
// Fresh: measured, same work system, and work Z zero unchanged since.
const fresh = () =>
    Boolean(tool?.measured) &&
    tool.wcs === modal.wcs &&
    Math.abs(Number(status.wco?.z) - tool.wco) < (tool.rebase ? 0.002 : 0.001);
const available = () =>
    connected &&
    !running() &&
    !fault &&
    machine === 'Idle' &&
    !probe &&
    !homing;
const pages = [
    ['Window', 'header'],
    ['Machine status', '.strip'],
    ['Toolpath', 'article'],
    ['Machine controls', '.bar'],
    ['Connection', 'aside section:nth-child(1)'],
    ['Jog', 'aside section:nth-child(2)'],
    ['Tool offset', '#tool'],
    ['Job overrides', 'aside section:nth-child(4)'],
    ['Controller traffic', '.console'],
];
function showPage(name) {
    $('page').value = name;
    if (name === 'Tool offset') {
        for (const axis of ['x', 'y', 'z'])
            $('setter-' + axis).value = setter?.[axis] ?? '';
        render();
    }
    $('setter-settings').hidden = name !== 'Tool offset';
    const controls = {
        Window: ['Simulator', 'Shapeoko 5 Pro'],
        'Machine status': ['Position units', 'mm'],
        Toolpath: ['View', '[data-view]'],
        'Machine controls': ['Work system', '#wcs'],
        Connection: ['Simulator endpoint', '127.0.0.1:9236'],
        Jog: ['Increment (mm)', '#step'],
        'Job overrides': ['Feed', '[data-override="feedOverride"]'],
        'Controller traffic': ['Traffic log', '#clear'],
    };
    const box = $('setting-values');
    box.replaceChildren();
    if (!controls[name]) return;
    const [label, target] = controls[name];
    const heading = document.createElement('h3');
    heading.textContent = label;
    box.append(heading);
    if (!target.startsWith('#') && !target.startsWith('[')) {
        box.append(target);
        return;
    }
    const source = document.querySelector(target);
    if (source.tagName === 'SELECT') {
        const select = source.cloneNode(true);
        select.removeAttribute('id');
        select.removeAttribute('data-override');
        select.value = source.value;
        select.setAttribute('aria-label', label);
        select.onchange = () => {
            if (!source.disabled) {
                source.value = select.value;
                source.dispatchEvent(new Event('change'));
            }
            select.value = source.value;
        };
        box.append(select);
    } else
        for (const button of document.querySelectorAll(target)) {
            const action = document.createElement('button');
            action.textContent = button.textContent;
            action.onclick = () => button.click();
            box.append(action);
        }
}
for (const [name, selector] of pages) {
    const host = document.querySelector(selector);
    host.classList.add('settings-host');
    const cog = document.createElement('button');
    cog.className = 'cog';
    cog.textContent = '⚙';
    cog.title = name + ' settings';
    cog.setAttribute('aria-label', cog.title);
    cog.onclick = () => {
        showPage(name);
        if (!$('settings').open) $('settings').show();
    };
    host.append(cog);
    $('page').add(new Option(name, name));
}
$('page').onchange = () => showPage($('page').value);
$('close-settings').onclick = () => $('settings').close();
function validSetter(p) {
    return (
        p &&
        ['x', 'y', 'z'].every(
            (axis) =>
                Number.isFinite(p[axis]) &&
                p[axis] <= -1.5 &&
                p[axis] >= (axis === 'z' ? -155 : -1250),
        )
    );
}
let setter;
try {
    setter = JSON.parse(localStorage.getItem('astricut.sim.setter'));
} catch {}
function capturePosition() {
    if (
        !homed ||
        !available() ||
        pending ||
        status.pinState?.P ||
        modal.units !== 'G21'
    )
        return;
    const pos = Object.fromEntries(
        ['x', 'y', 'z'].map((axis) => [axis, parseFloat(status.mpos?.[axis])]),
    );
    if (validSetter(pos)) return pos;
}
function enteredSetter() {
    return Object.fromEntries(
        ['x', 'y', 'z'].map((axis) => [
            axis,
            $('setter-' + axis).valueAsNumber,
        ]),
    );
}
function saveSetter(pos) {
    if (!capturePosition() || !validSetter(pos)) return;
    localStorage.setItem('astricut.sim.setter', JSON.stringify(pos));
    setter = pos;
    for (const axis of ['x', 'y', 'z']) $('setter-' + axis).value = pos[axis];
    render();
}
$('capture').onclick = () => saveSetter(capturePosition());
$('save-setter').onclick = () => saveSetter(enteredSetter());
for (const axis of ['x', 'y', 'z']) $('setter-' + axis).oninput = render;
let file,
    requiresToolChange = false;
function setFile(selected) {
    file = selected;
    requiresToolChange = /M0*6(?![\d.])/i.test(
        (file?.text || '').replace(/\([^)]*\)|;[^\r\n]*/g, ''),
    );
}
let loading = true;
let loadingJob;
const cmd = (verb, ...args) => socket.emit('command', host, verb, ...args);
const running = () => workflow !== 'idle' || waiting || Boolean(loadingJob);
function render() {
    $('machine').textContent = connected
        ? fault
            ? 'Fault'
            : machine || 'Synchronizing'
        : 'Disconnected';
    $('connect').textContent = connected ? 'Disconnect' : 'Connect';
    $('connect').disabled = !socket.connected || (running() && connected);
    const startBlocked =
        loading ||
        !file ||
        requiresToolChange ||
        !connected ||
        machine !== 'Idle' ||
        running() ||
        !!fault ||
        !!probe ||
        homing ||
        !!pending;
    const run = $('run');
    run.textContent =
        workflow === 'running'
            ? 'Pause'
            : workflow === 'paused'
              ? 'Resume'
              : 'Start';
    run.className = 'big ' + workflow;
    run.title =
        workflow === 'running'
            ? 'Pause · controlled deceleration, not a stop'
            : run.textContent;
    run.disabled =
        workflow === 'running'
            ? !connected
            : workflow === 'paused'
              ? // Grbl ignores cycle start until the hold completes (Hold:0).
                !connected ||
                !!fault ||
                machine !== 'Hold' ||
                status.subState !== 0
              : startBlocked;
    $('stop').disabled = !connected;
    $('home').disabled =
        awaitingReset ||
        jobFaulted ||
        !connected ||
        running() ||
        probe ||
        homing ||
        !['Idle', 'Alarm'].includes(machine);
    for (const el of document.querySelectorAll(
        '[data-zero],[data-jog],#wcs,#send,#command',
    ))
        el.disabled = !available();
    for (const el of document.querySelectorAll('[data-probe]')) {
        const blocked = probeBlocker(el.dataset.probe);
        el.disabled = Boolean(blocked);
        el.title = blocked || el.textContent;
    }
    $('capture').disabled = !capturePosition();
    $('save-setter').disabled =
        $('capture').disabled || !validSetter(enteredSetter());
    $('setter-position').textContent = validSetter(setter)
        ? ['x', 'y', 'z']
              .map((a) => a.toUpperCase() + ' ' + setter[a].toFixed(3))
              .join('  ') + ' mm'
        : 'Unconfigured';
    const field = $('offset');
    field.disabled = !!probe || !!pending || running();
    if (document.activeElement !== field)
        field.value = tool ? tool.value.toFixed(3) : '';
    $('offset-field').className =
        'axis offset ' + (!tool ? '' : fresh() ? 'fresh' : 'stale');
    $('tool-state').textContent = !tool
        ? 'Not measured'
        : fresh()
          ? 'Measured after Z zero'
          : tool.measured
            ? 'Stale: Z zero changed after measuring'
            : '';
    $('probe-note').textContent =
        note || (probe || pending ? '' : probeBlocker('measure'));
    for (const el of document.querySelectorAll('[data-override]'))
        el.disabled =
            !connected || !!fault || !Array.isArray(status.ov) || !!probe;

    $('file').disabled = loading || running();
    $('job').textContent =
        fault ||
        (requiresToolChange
            ? 'Embedded M6: load separate single-tool files and measure between jobs.'
            : '') ||
        (running()
            ? 'Job ' + (waiting ? 'awaiting controller Idle' : workflow)
            : sessionStorage.getItem('astricut.finished') ||
              (!connected
                  ? 'Connect to the simulator to start a job.'
                  : file
                    ? 'Ready'
                    : 'Load a file to start.'));
}
const camera = viewer($('preview'));
document.querySelectorAll('[data-view]').forEach((button) => {
    button.onclick = () => camera.fit(button.dataset.view);
});
function draw() {
    if (!file) return;
    $('name').textContent = file.name;
    camera.clear();
    showProgress();
    drawPreview(
        file.text,
        (vertices, colors, units, frames) => {
            $('units').textContent = units;
            const span = camera.load(vertices, colors, frames);
            $('bounds').textContent =
                span.map((n) => n.toFixed(2)).join(' × ') + ' mm';
            $('empty').hidden = true;
        },
        (message) => {
            $('bounds').textContent = '';
            $('empty').hidden = false;
            $('empty').textContent = message;
        },
    );
}
function log(text) {
    const el = $('log');
    el.textContent = (el.textContent + text + '\n').slice(-6000);
    el.scrollTop = el.scrollHeight;
}
function interrupt(reason) {
    if (running() || sessionStorage.getItem('astricut.active'))
        fault = reason + ' · Job interrupted. Buffered moves may still run.';
    invalidateSetup(reason);
    connected = false;
    machine = '';
    workflow = 'idle';
    waiting = false;
    jogging = false;
    render();
}
socket.on('connect', () => {
    if (sessionStorage.getItem('astricut.paired'))
        socket.emit('reconnect', host);
    render();
});
socket.on('task:error', (reason) => {
    interrupt(String(reason));
});
socket.on('disconnect', () => interrupt('Server disconnected'));
socket.on('serialport:close', () => interrupt('Controller disconnected'));
socket.on('controller:state', (_, state) => {
    connected = true;
    machine = state?.status?.activeState || '';
    status = state.status || {};
    modal = state.parserstate?.modal || {};
    if (modal.wcs) $('wcs').value = modal.wcs;
    if (Array.isArray(status.ov)) {
        for (const [i, key] of ['feed', 'rapid', 'spindle'].entries())
            document.querySelector(
                '[data-override="' + key + 'Override"]',
            ).value = status.ov[i];
    }
    if (
        homing &&
        machine === 'Idle' &&
        ['x', 'y', 'z'].every(
            (a) => Math.abs(Number(status.mpos?.[a]) + 1.5) < 0.02,
        )
    ) {
        homing = false;
        homed = true;
        clearTimeout(timer);
        fault = '';
        $('error-detail').hidden = $('source-line').hidden = true;
        note = 'Homed';
    }
    if (machine === 'Alarm')
        invalidateSetup('Alarm. Inspect the simulator and home again.');
    if (status.wpos)
        for (const a of ['x', 'y', 'z'])
            $('w' + a).textContent = Number(status.wpos[a]).toFixed(3);
    const pos = state?.status?.mpos;
    if (pos)
        $('position').textContent =
            'Machine　' +
            ['x', 'y', 'z']
                .map(
                    (axis) =>
                        axis.toUpperCase() +
                        ' ' +
                        Number(pos[axis] || 0).toFixed(3),
                )
                .join('  ');
    if (
        tool?.rebase &&
        tool.wcs === modal.wcs &&
        Math.abs(Number(status.wco?.z) - tool.wco) < 0.002
    ) {
        // Recompute against the work zero the controller reports.
        tool.wco = Number(status.wco.z);
        tool.value = tool.wco - tool.trip;
        delete tool.rebase;
        saveTool();
    }
    if (probe?.stage && machine === 'Idle') {
        const at = (axis, target) =>
            Math.abs(parseFloat(pos?.[axis]) - target) < 0.002;
        if (
            !homed ||
            modal.spindle !== 'M5' ||
            modal.units !== 'G21' ||
            modal.distance !== 'G90' ||
            status.pinState?.P ||
            modal.wcs !== probe.wcs
        ) {
            $('stop').click();
            return;
        }
        if (probe.stage === 'clearance' && at('z', probe.start)) {
            probe.stage = 'traverse';
            note = 'Positioning over BitSetter';
            cmd('gcode', 'G53 G0 X' + probe.x + ' Y' + probe.y);
        } else if (
            probe.stage === 'traverse' &&
            at('z', probe.start) &&
            at('x', probe.x) &&
            at('y', probe.y)
        ) {
            delete probe.stage;
            note = 'Probing at 75 mm/min…';
            cmd('gcode', [
                'G21 G91 G38.2 Z-' + probe.stroke.toFixed(3) + ' F75',
                'G90',
            ]);
        }
    }
    if (pending && canApply()) settle();
    if (note.endsWith('Retract.') && !status.pinState?.P) note = '';
    if (waiting && machine === 'Idle') finish();
    render();
});
function finish() {
    waiting = false;
    sessionStorage.removeItem('astricut.active');
    sessionStorage.setItem('astricut.finished', 'Finished');
}
socket.on('workflow:state', (state) => {
    const wasRunning = workflow !== 'idle';
    workflow = state;
    if (state !== 'idle') {
        connected = true;
        sessionStorage.setItem('astricut.active', '1');
    }
    if (wasRunning && state === 'idle' && !fault) {
        waiting = true;
        if (machine === 'Idle') finish();
    }
    render();
});
socket.on('serialport:read', (line) => {
    log('< ' + line);
    if (/^Grbl /i.test(line)) awaitingReset = false;
    if (/^Grbl /i.test(line) && (homed || probe || pending))
        fault = 'Controller reset. Inspect and home again.';
    if (/^(Grbl |ALARM:|error:)/i.test(line))
        invalidateSetup('Controller reset or fault. Home again.');
    const hit = /^\[PRB:([-+\d.]+),([-+\d.]+),([-+\d.]+):([01])\]/.exec(line);
    if (probe && !probe.stage && hit) {
        clearTimeout(timer);
        const attempt = probe;
        probe = null;
        const trip = Number(hit[3]);
        if (
            hit[4] !== '1' ||
            !Number.isFinite(trip) ||
            trip > attempt.start + 0.01 ||
            trip < attempt.start - attempt.stroke - 0.01 ||
            Math.hypot(Number(hit[1]) - attempt.x, Number(hit[2]) - attempt.y) >
                0.1
        ) {
            invalidateSetup('Invalid contact. Inspect and home again.');
        } else {
            pending = { ...attempt, trip };
            note = 'Contact at ' + trip.toFixed(3) + ' mm. Confirming…';
        }
        render();
    }
    if (/^Grbl /i.test(line)) render();
    if (/^ALARM:/i.test(line)) {
        fault = line + ' · Buffered moves may still run.';
        render();
    }
});
socket.on('job:fault', (reason) => {
    jobFaulted = true;
    invalidateSetup(reason);
    if (!fault)
        fault =
            reason +
            ' · Job interrupted. Buffered moves may still run. Disconnect and reconnect to recover.';
    render();
});
socket.on('error', (e) => {
    invalidateSetup('Controller error. Home again.');
    let label = 'Controller error';
    if (Number.isInteger(e.lineNumber) && e.origin === file?.name) {
        // Sender indexes nonempty lines. Display the operator's source line.
        let index = -1;
        const physical = file.text
            .split(/\r?\n/)
            .findIndex((line) => line.trim() && ++index === e.lineNumber);
        if (physical >= 0) label = 'Line ' + (physical + 1);
    }
    fault =
        label +
        ': ' +
        e.line +
        ' · ' +
        e.description +
        ' · Buffered moves may still run.';
    log(fault);
    $('error-detail').hidden = false;
    $('error-detail').textContent = label;
    $('error-detail').onclick = () => {
        const source = $('source-line');
        source.textContent = e.line;
        source.hidden = false;
    };
    render();
});
socket.on('serialport:write', (line) => log('> ' + line.trim()));
$('connect').onclick = () => {
    if (connected) {
        sessionStorage.removeItem('astricut.paired');
        socket.emit('close', host, () => interrupt('Disconnected'));
        return;
    }
    socket.emit(
        'open',
        host,
        {
            network: true,
            ethernetPort: 9236,
            baudrate: 115200,
            defaultFirmware: 'Grbl',
        },
        (err) => {
            if (err) {
                fault = String(err.message || err);
                render();
                return;
            }
            connected = true;
            awaitingReset = jobFaulted = false;
            fault = '';
            sessionStorage.removeItem('astricut.active');
            sessionStorage.setItem('astricut.paired', '1');
            render();
        },
    );
};
$('file').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f || running()) return;
    if (f.size > 38_000_000) {
        $('job').textContent = 'File exceeds the 38 MB simulator job limit.';
        return;
    }
    loading = true;
    render();
    try {
        const selected = { name: f.name, text: await f.text() };
        await saveProgram(selected);
        setFile(selected);
        sessionStorage.removeItem('astricut.finished');
        draw();
    } catch (err) {
        log('Could not save the selected program: ' + err.message);
    } finally {
        loading = false;
        render();
    }
};
// Line progress reported by the sender. Completed cuts draw thin on the toolpath.
function showProgress(sender) {
    const total = Number(sender?.total) || 0,
        done = Math.min(total, Number(sender?.received) || 0);
    $('progress').textContent = total
        ? 'Line ' +
          done.toLocaleString() +
          ' of ' +
          total.toLocaleString() +
          ' · ' +
          Math.floor((100 * done) / total) +
          '%'
        : '';
    camera.progress(total ? done : 0);
    $('legend-done').hidden = !done;
    $('legend-todo').textContent = done ? 'Remaining' : 'Cut';
}
socket.on('sender:status', (sender) => {
    if (file && sender?.name === file.name) showProgress(sender);
});
$('run').onclick = () => {
    if ($('run').disabled) return;
    if (workflow === 'running') return cmd('gcode:pause');
    if (workflow === 'paused') return cmd('gcode:resume');
    sessionStorage.removeItem('astricut.finished');
    showProgress();
    pending = null;
    const request = Symbol();
    loadingJob = request;
    render();
    cmd('gcode:load', { name: file.name }, file.text, {}, (err) => {
        if (loadingJob !== request) return;
        loadingJob = null;
        render();
        if (err) {
            fault = String(err);
            render();
            return;
        }
        if (available()) cmd('gcode:start');
    });
};
$('mdi').onsubmit = (e) => {
    e.preventDefault();
    if (!$('send').disabled && $('command').value.trim()) {
        invalidateSetup('Manual command. Home before probing again.');
        cmd('gcode', $('command').value.trim());
        $('command').value = '';
    }
};
function invalidateSetup(reason) {
    loadingJob = null;
    clearTimeout(timer);
    probe = pending = null;
    homing = homed = false;
    note = reason;
}
// The unmet condition for a probe action, or '' when it may run.
function probeBlocker(kind) {
    const stroke = $('stroke').valueAsNumber;
    const p = status.mpos;
    if (!available()) return probe || pending ? 'Probing' : 'Machine not ready';
    if (!homed) return 'Not homed';
    if (pending) return 'Confirming contact';
    if (status.pinState?.P) return 'Probe contact: retract';
    if (modal.units !== 'G21' || modal.distance !== 'G90')
        return 'Requires G21 G90';
    if (modal.spindle !== 'M5') return 'Spindle must be off';
    if (
        ![status.wco?.z, status.wpos?.z, p?.z].every((v) =>
            Number.isFinite(Number(v)),
        )
    )
        return 'No position';
    if (!(stroke >= 0.1 && stroke <= 10)) return 'Stroke 0.1 to 10 mm';
    if (
        !['x', 'y', 'z'].every((axis) => Number.isFinite(parseFloat(p?.[axis])))
    )
        return 'No machine position';
    if (parseFloat(p.z) > -1.5) return 'Outside referenced Z travel';
    if (!validSetter(setter)) return 'BitSetter position required';
    if (setter.z - stroke < -155) return 'Stroke exceeds Z travel';
    if (kind === 'update') {
        if (!tool) return 'Measure Offset first';
        if (tool.wcs !== modal.wcs) return 'Offset is for ' + tool.wcs;
        if (
            Number.isFinite(tool.x) &&
            Math.hypot(setter.x - tool.x, setter.y - tool.y) > 0.1
        )
            return 'Measure Offset at this BitSetter';
    }
    return '';
}
// After contact: store the offset, or shift work Z for the new tool.
function settle() {
    const p = pending;
    pending = null;
    const zero = Number(status.wco.z);
    if (p.kind === 'measure') {
        tool = {
            value: zero - p.trip,
            measured: true,
            wcs: p.wcs,
            wco: zero,
            trip: p.trip,
            x: p.x,
            y: p.y,
        };
        note = 'Offset measured. Retract.';
    } else {
        // New work zero T + D puts the new tip on the old plane.
        const target = p.trip + p.baseline,
            work = Number(status.mpos.z) - target;
        if (!Number.isFinite(work)) return;
        cmd('gcode', 'G10 L20 P0 Z' + work.toFixed(3));
        tool = {
            value: p.baseline,
            measured: p.fresh,
            wcs: p.wcs,
            wco: target,
            trip: p.trip,
            x: p.x,
            y: p.y,
            rebase: true,
        };
        note = 'Work Z updated. Retract.';
    }
    saveTool();
}
function canApply() {
    // Contact still held at the same place, work zero unchanged since start.
    return (
        pending &&
        available() &&
        status.pinState?.P &&
        Number(status.mpos?.z) <= pending.trip &&
        modal.units === 'G21' &&
        pending.wcs === modal.wcs &&
        Math.abs(Number(status.mpos?.z) - pending.trip) < 1 &&
        Math.hypot(
            Number(status.mpos?.x) - pending.x,
            Number(status.mpos?.y) - pending.y,
        ) < 0.1 &&
        Math.abs(Number(status.wco?.z) - pending.offset) < 0.001
    );
}
$('stop').onclick = () => {
    invalidateSetup('Stopped. Inspect the setup and home again.');
    fault = 'Stopped · Re-home before continuing.';
    waiting = false;
    sessionStorage.removeItem('astricut.active');
    awaitingReset = true;
    cmd('reset');
    render();
};
$('home').onclick = () => {
    if (
        $('home').disabled ||
        !confirm('Home all axes? Confirm the travel area is clear.')
    )
        return;
    invalidateSetup('Homing…');
    homing = true;
    cmd('homing');
    render();
    timer = setTimeout(() => $('stop').click(), 90000);
};
document.querySelectorAll('[data-zero]').forEach(
    (button) =>
        (button.onclick = () => {
            if (!available()) return;
            pending = null;
            cmd(
                'gcode',
                'G10 L20 P0 ' +
                    [...button.dataset.zero].map((a) => a + '0').join(' '),
            );
            render();
        }),
);
$('wcs').onchange = () => {
    if (available()) {
        pending = null;
        cmd('gcode', $('wcs').value);
        render();
    }
};
document.querySelectorAll('[data-jog]').forEach(
    (button) =>
        (button.onclick = () => {
            if (!available()) return;
            pending = null;
            const [axis, sign] = button.dataset.jog;
            cmd(
                'gcode',
                '$J=G91 G21 ' +
                    axis +
                    (sign === '−' ? '-' : '') +
                    $('step').value +
                    ' F100',
            );
            render();
        }),
);
document.querySelectorAll('[data-probe]').forEach(
    (button) =>
        (button.onclick = () => {
            const kind = button.dataset.probe;
            if (probeBlocker(kind)) return;
            if (
                kind === 'update' &&
                !fresh() &&
                !confirm(
                    'The offset was not measured after the last Z zero. Update Tool with ' +
                        tool.value.toFixed(3) +
                        ' mm?',
                )
            )
                return;
            // Traverse at referenced simulator home Z. Probe the full descent,
            // so a longer replacement tool cannot hit the setter on a rapid.
            const start = -1.5;
            const stroke = start - setter.z + $('stroke').valueAsNumber;
            probe = {
                kind,
                start,
                stroke,
                baseline: tool?.value,
                fresh: fresh(),
                x: setter.x,
                y: setter.y,
                wcs: modal.wcs,
                offset: Number(status.wco.z),
                stage: 'clearance',
            };
            note = 'Retracting to clearance';
            cmd('gcode', 'G53 G0 Z' + start);
            timer = setTimeout(() => $('stop').click(), 180000);
            render();
        }),
);
$('stroke').oninput = () => {
    note = '';
    render();
};
// Typed offset: kept, never marked measured.
$('offset').onchange = () => {
    const value = Number($('offset').value.trim());
    if (
        $('offset').value.trim() &&
        /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test($('offset').value.trim()) &&
        Number.isFinite(value) &&
        Math.abs(value) <= 300
    ) {
        tool = {
            value,
            measured: false,
            wcs: modal.wcs,
            wco: Number(status.wco?.z),
        };
        saveTool();
        note = '';
    }
    $('offset').blur();
    render();
};
$('offset').onkeydown = (e) => {
    if (e.key === 'Enter') $('offset').blur();
    if (e.key === 'Escape') {
        $('offset').value = tool ? tool.value.toFixed(3) : '';
        $('offset').blur();
    }
};
document.querySelectorAll('[data-override]').forEach(
    (el) =>
        (el.onchange = () => {
            if (!el.disabled) cmd(el.dataset.override, Number(el.value));
        }),
);
socket.on('command:refused', (verb) => {
    invalidateSetup('Command refused: ' + verb);
    fault = 'Command refused: ' + verb;
    render();
});
$('clear').onclick = () => {
    $('log').textContent = '';
};
const arrows = {
    ArrowRight: 'X1',
    ArrowLeft: 'X-1',
    ArrowUp: 'Y1',
    ArrowDown: 'Y-1',
};
window.addEventListener('keydown', (e) => {
    if (
        !available() ||
        pending ||
        e.target.closest?.('#settings') ||
        !arrows[e.key] ||
        e.repeat ||
        jogging ||
        ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)
    )
        return;
    e.preventDefault();
    jogging = true;
    cmd('gcode', '$J=G91 G21 ' + arrows[e.key] + ' F100');
});
function cancel() {
    if (jogging) {
        jogging = false;
        cmd('jog:cancel');
    }
}
window.addEventListener('keyup', (e) => {
    if (arrows[e.key]) cancel();
});
window.addEventListener('blur', cancel);
loadProgram()
    .then((stored) => {
        setFile(stored);
        draw();
    })
    .catch((err) => log('Could not restore the program: ' + err.message))
    .finally(() => {
        loading = false;
        render();
    });
render();

for (const tab of ['connection', 'keys']) {
    $(tab + '-tab').onclick = () => {
        const keys = tab === 'keys';
        $('key-help').hidden = !keys;
        $('connection-panel').hidden = keys;
        $('keys-tab').setAttribute('aria-pressed', String(keys));
        $('connection-tab').setAttribute('aria-pressed', String(!keys));
    };
}
