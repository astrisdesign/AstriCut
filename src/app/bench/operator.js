import { io } from 'socket.io-client';
import { viewer, drawPreview } from './preview.js';
import { inspectProgram, startIssue } from './program-checks.mjs';
import { loadProgram, saveProgram } from './file-store.js';
const $ = (id) => document.getElementById(id);
const host = '127.0.0.1',
    socket = io({ transports: ['websocket'] });
let connected = false,
    workflow = 'idle',
    machine = '',
    jogging = null,
    statusStale = true,
    probeContact = false,
    heartbeatTimer,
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
const readyForMotion = () =>
    connected &&
    !running() &&
    !statusStale &&
    !fault &&
    machine === 'Idle' &&
    !probe &&
    !homing;
const available = () => readyForMotion() && !jogging;
let inches = localStorage.getItem('astricut.displayUnits') === 'in';
const unit = () => inches ? 'in' : 'mm';
const factor = () => inches ? 25.4 : 1;
const dim = (mm, precision = 3) =>
    (Number(mm) / factor()).toFixed(precision + (inches ? 2 : 0));
// Settings retain canonical millimetres while the visible editor changes units.
const drafts = {};
function fieldMM(id) {
    return Object.hasOwn(drafts, id) ? drafts[id] : $(id).valueAsNumber * factor();
}
function showDraft(id, mm) {
    drafts[id] = mm;
    $(id).value = Number.isFinite(mm) ? Number(dim(mm, 6)) : '';
}
let previewSpan;
function renderCoordinates() {
    $('units').textContent = 'Controller ' + (modal.units || '—');
    $('feed-rate').textContent = Number.isFinite(status.feedrate)
        ? 'Feed ' + Number(dim(status.feedrate, 2)) + ' ' + unit() + '/min'
        : '';
    if (status.wpos) {
        for (const axis of ['x', 'y', 'z'])
            $('w' + axis).textContent = dim(status.wpos[axis]);
    }
    if (status.mpos) $('position').textContent = 'Machine　' +
        ['x','y','z'].map(a => a.toUpperCase() + ' ' + dim(status.mpos[a])).join('  ') + ' ' + unit();
}
function renderDimensions() {
    renderCoordinates();
    $('display-units').textContent = 'Units: ' + unit();
    $('display-units').title = 'Display in ' + (inches ? 'millimetres' : 'inches');
    $('display-units').setAttribute('aria-label', 'Display units: ' + unit() + '. ' + $('display-units').title);
    $('display-units').setAttribute('aria-pressed', String(inches));
    for (const button of document.querySelectorAll('[data-jog]')) {
        const speed = button.dataset.jog.startsWith('Z') ? 300 : 4000;
        button.title = Number(dim(speed, 2)) + ' ' + unit() + '/min';
    }
    for (const label of document.querySelectorAll('[data-unit]')) label.textContent = unit();
    for (const axis of ['x', 'y', 'z']) {
        const input = $('setter-' + axis);
        input.min = (axis === 'z' ? -155 : -1250) / factor();
        input.max = -1.5 / factor();
    }
    document.querySelector('.setter-coordinates').setAttribute('aria-label', 'Machine coordinates (' + unit() + ')');
    $('offset').title = 'Offset must be a number within ±' + Number(dim(300, 6)) + ' ' + unit();
    $('offset').setAttribute('aria-label', 'Tool offset (' + unit() + ')');
    for (const option of $('step').options) {
        option.textContent = Number(dim(option.value, 5));
    }
    if (previewSpan) $('bounds').textContent = previewSpan.map(n => dim(n, 2)).join(' × ') + ' ' + unit();
}
$('display-units').onclick = () => {
    inches = !inches;
    localStorage.setItem('astricut.displayUnits', unit());
    for (const [id, mm] of Object.entries(drafts)) showDraft(id, mm);
    camera.grid(factor());
    renderDimensions();
    if ($('settings').open && $('page').value !== 'Tool offset') showPage($('page').value);
    render();
};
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
            showDraft('setter-' + axis, setter?.[axis]);
        render();
    }
    $('setter-settings').hidden = name !== 'Tool offset';
    const controls = {
        Window: ['Simulator', 'Shapeoko 5 Pro'],
        'Machine status': ['Position units', unit()],
        Toolpath: ['View', '[data-view]'],
        'Machine controls': ['Work system', '#wcs'],
        Connection: ['Simulator endpoint', '127.0.0.1:9236'],
        Jog: ['Increment (' + unit() + ')', '#step'],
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
        !['G20', 'G21'].includes(modal.units)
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
            fieldMM('setter-' + axis),
        ]),
    );
}
function saveSetter(pos) {
    if (!capturePosition() || !validSetter(pos)) return;
    localStorage.setItem('astricut.sim.setter', JSON.stringify(pos));
    setter = pos;
    for (const axis of ['x', 'y', 'z']) showDraft('setter-' + axis, pos[axis]);
    render();
}
$('capture').onclick = () => saveSetter(capturePosition());
$('save-setter').onclick = () => saveSetter(enteredSetter());
for (const axis of ['x', 'y', 'z']) {
    const id = 'setter-' + axis;
    $(id).oninput = () => {
        drafts[id] = $(id).valueAsNumber * factor();
        render();
    };
}
let file, program = inspectProgram('');
function setFile(selected) {
    file = selected;
    program = inspectProgram(file?.text || '');
    const warnings = [...program.warnings];
    if (program.spindle) warnings.push('Verify the VFD switch is on before Start.');
    $('program-warnings').textContent = warnings.join(' ');
    $('program-warnings').hidden = !warnings.length;
}
function programBlocker() {
    return startIssue(program, status.wpos?.z, modal.wcs, Number(dim(15.24)) + ' ' + unit());
}
let loading = true;
let loadingJob;
const cmd = (verb, ...args) => socket.emit('command', host, verb, ...args);
const running = () => workflow !== 'idle' || waiting || Boolean(loadingJob);
function render() {
    $('machine').textContent = connected
        ? statusStale && machine
            ? 'No status'
            : fault
            ? 'Fault'
            : machine || 'Synchronizing'
        : 'Disconnected';
    $('connect').textContent = connected ? 'Disconnect' : 'Connect';
    $('connect').disabled = !socket.connected || (running() && connected);
    const startBlocked =
        loading ||
        !file ||
        Boolean(programBlocker()) ||
        !!jogging ||
        !connected ||
        statusStale ||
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
                statusStale ||
                !!fault ||
                machine !== 'Hold' ||
                status.subState !== 0
              : startBlocked;
    $('stop').disabled = !connected;
    $('home').disabled =
        awaitingReset ||
        jobFaulted ||
        !!jogging ||
        statusStale ||
        !connected ||
        running() ||
        probe ||
        homing ||
        !['Idle', 'Alarm'].includes(machine);
    for (const el of document.querySelectorAll(
        '[data-zero],[data-jog],#wcs,#send,#command',
    ))
        el.disabled = !available() || (el.dataset.jog === 'Z−' && probeContact);
    for (const el of document.querySelectorAll('[data-probe]')) {
        const blocked = probeBlocker(el.dataset.probe);
        el.disabled = Boolean(blocked);
        el.title = blocked || 'Seek ' + Number(dim(800, 2)) + ', reprobe ' +
            Number(dim(200, 2)) + ' ' + unit() + '/min';
    }
    $('capture').disabled = !capturePosition();
    $('save-setter').disabled =
        $('capture').disabled || !validSetter(enteredSetter());
    $('setter-position').textContent = validSetter(setter)
        ? ['x', 'y', 'z']
              .map((a) => a.toUpperCase() + ' ' + dim(setter[a]))
              .join('  ') + ' ' + unit()
        : 'Unconfigured';
    const field = $('offset');
    field.disabled = !!probe || !!pending || running();
    if (document.activeElement !== field)
        field.value = tool ? dim(tool.value) : '';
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
        (!running() && (program.toolChange || connected) && programBlocker()) ||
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
camera.grid(factor());
document.querySelectorAll('[data-view]').forEach((button) => {
    button.onclick = () => camera.fit(button.dataset.view);
});
function draw() {
    if (!file) return;
    $('name').textContent = [file.name, ...program.tools].join(' · ');
    previewSpan = null;
    $('bounds').textContent = '';
    camera.clear();
    showProgress();
    drawPreview(
        file.text,
        (vertices, colors, units, frames) => {
            previewSpan = camera.load(vertices, colors, frames);
            renderDimensions();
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
    jogging = null;
    clearTimeout(heartbeatTimer);
    statusStale = true;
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
socket.on('controller:heartbeat', (contact) => {
    const changed = probeContact !== contact;
    probeContact = contact;
    if (contact && jogging?.direction === 'Z−') cancel();
    const recovered = statusStale;
    statusStale = false;
    clearTimeout(heartbeatTimer);
    heartbeatTimer = setTimeout(() => {
        statusStale = true;
        cancel();
        render();
    }, 1500);
    if (recovered || changed) render();
});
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
    const pos = status.mpos;
    renderCoordinates();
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
    if (probe && machine === 'Idle') advanceProbe(pos);
    if (fault || !['Idle', 'Jog', 'Run'].includes(machine)) cancel();
    if (jogging && readyForMotion() &&
        Math.abs(Number(pos?.[jogging.axis]) - jogging.target) < 0.002) {
        const previous = jogging;
        jogging = null;
        if (previous.key) jog(previous.direction, previous.key);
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
socket.on('controller:reported-units', (units) => {
    if (probe?.stage === 'restore' && units === probe.units) {
        clearTimeout(timer);
        note = probe.completed;
        probe = null;
        render();
    }
});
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
    if (/^Grbl /i.test(line)) {
        awaitingReset = false;
        if (running() || sessionStorage.getItem('astricut.active')) {
            fault = 'Controller reset · Job interrupted. Inspect and home again.';
            loadingJob = null;
            waiting = false;
            sessionStorage.removeItem('astricut.active');
        }
    }
    if (/^Grbl /i.test(line) && !fault && (homed || probe || pending))
        fault = 'Controller reset. Inspect and home again.';
    if (/^(Grbl |ALARM:|error:)/i.test(line))
        invalidateSetup('Controller reset or fault. Home again.');
    const hit = /^\[PRB:([-+\d.]+),([-+\d.]+),([-+\d.]+):([01])\]/.exec(line);
    if (probe && ['fast', 'slow'].includes(probe.stage) && hit) {
        const trip = Number(hit[3]);
        if (
            hit[4] !== '1' ||
            !Number.isFinite(trip) ||
            trip > probe.from ||
            trip < probe.limit ||
            !(Math.hypot(Number(hit[1]) - probe.x, Number(hit[2]) - probe.y) < 0.1)
        ) {
            $('stop').click();
            return;
        }
        probe.trip = trip;
        probe.stage += '-contact';
        note = 'Confirming BitSetter contact';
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
        if (available() && !programBlocker()) cmd('gcode:start');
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
// Each positioning move must reach its machine-coordinate target before descent.
function advanceProbe(pos) {
    const p = probe;
    if (p.stage === 'restore') return;
    const at = (axis, target) => Math.abs(Number(pos?.[axis]) - target) < 0.002;
    const overSetter = at('x', p.x) && at('y', p.y);
    if (!homed || modal.spindle !== 'M5' || modal.feedrate !== 'G94' || modal.wcs !== p.wcs ||
        Math.abs(Number(status.wco?.z) - p.offset) >= 0.001) {
        $('stop').click();
        return;
    }
    if (modal.units !== 'G21' || modal.distance !== 'G90') return;
    if (p.stage === 'clearance' && at('z', p.clearance) && !status.pinState?.P) {
        p.stage = 'traverse';
        cmd('gcode', 'G53 G0 X' + p.x + ' Y' + p.y);
    } else if (p.stage === 'traverse' && overSetter && at('z', p.clearance) && !status.pinState?.P) {
        p.stage = 'approach';
        cmd('gcode', 'G53 G0 Z' + p.approach);
    } else if (p.stage === 'approach' && overSetter && at('z', p.approach) && !status.pinState?.P) {
        p.stage = 'fast';
        p.from = p.approach;
        p.limit = -155;
        cmd('gcode', ['G91 G38.2 Z' + (p.limit - p.from).toFixed(3) + ' F800', 'G90']);
    } else if (p.stage.endsWith('-contact') && overSetter && status.pinState?.P &&
        Number(pos.z) <= p.trip && p.trip - Number(pos.z) < 1 && Number(pos.z) >= -155) {
        if (p.stage === 'fast-contact') {
            p.stage = 'backoff';
            p.from = Number(pos.z) + 6;
            if (p.from > -1.5) {
                $('stop').click();
                return;
            }
            p.limit = Math.max(-155, p.from - 7.3);
            cmd('gcode', 'G53 G0 Z' + p.from.toFixed(3));
        } else {
            pending = p;
            probe = null;
        }
    } else if (p.stage === 'backoff' && overSetter && at('z', p.from)) {
        if (status.pinState?.P) {
            $('stop').click();
            return;
        }
        p.stage = 'slow';
        cmd('gcode', ['G91 G38.2 Z' + (p.limit - p.from).toFixed(3) + ' F200', 'G90']);
    }
}
// The unmet condition for a probe action, or '' when it may run.
function probeBlocker(kind) {
    const p = status.mpos;
    if (!available()) return probe || pending ? 'Probing' : 'Machine not ready';
    if (!homed) return 'Not homed';
    if (pending) return 'Confirming contact';
    if (status.pinState?.P) return 'Probe contact: retract';
    if (!['G21', 'G20'].includes(modal.units) || modal.distance !== 'G90')
        return 'Requires known units and G90';
    if (modal.spindle !== 'M5') return 'Spindle must be off';
    if (modal.feedrate !== 'G94') return 'Requires G94 feed per minute';
    if (
        ![status.wco?.z, status.wpos?.z, p?.z].every((v) =>
            Number.isFinite(Number(v)),
        )
    )
        return 'No position';
    if (
        !['x', 'y', 'z'].every((axis) => Number.isFinite(parseFloat(p?.[axis])))
    )
        return 'No machine position';
    if (parseFloat(p.z) > -1.5 || parseFloat(p.z) < -155) return 'Outside referenced Z travel';
    if (!validSetter(setter)) return 'BitSetter position required';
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
    if (p.units === 'G20') {
        probe = { stage: 'restore', units: p.units, completed: note };
        note = 'Restoring controller units';
        cmd('gcode', ['G20', '$G']);
    } else {
        clearTimeout(timer);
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
function jog(direction, key = '') {
    if (!available() || jogging || (direction === 'Z−' && probeContact)) return;
    const axis = direction[0].toLowerCase();
    const sign = direction.endsWith('−') ? -1 : 1;
    const start = Number(status.mpos?.[axis]);
    if (!Number.isFinite(start)) return;
    const length = key ? (axis === 'z' ? 1 : 10) : Number($('step').value);
    let distance = length * sign;
    if (homed || direction === 'Z−') {
        const limit = sign > 0 ? -1.5 : axis === 'z' ? -155 : -1250;
        distance = sign * Math.min(length, Math.max(0, (limit - start) * sign));
    }
    if (Math.abs(distance) < 0.001) return;
    pending = null;
    jogging = { key, direction, axis, target: start + distance };
    cmd('gcode', '$J=G91 G21 ' + direction[0] + distance.toFixed(3) +
        (axis === 'z' ? ' F300' : ' F4000'));
    render();
}
document.querySelectorAll('[data-jog]').forEach((button) => {
    button.onclick = () => jog(button.dataset.jog);
});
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
                        dim(tool.value) +
                        ' ' + unit() + '?',
                )
            )
                return;
            const approach = Math.max(setter.z, -15);
            probe = {
                approach,
                clearance: Math.max(approach, -5, Number(status.mpos.z)),
                kind,
                units: modal.units,
                baseline: tool?.value,
                fresh: fresh(),
                x: setter.x,
                y: setter.y,
                wcs: modal.wcs,
                offset: Number(status.wco.z),
                stage: 'clearance',
            };
            note = 'Retracting to clearance';
            cmd('gcode', ['G21 G90', 'G53 G0 Z' + probe.clearance]);
            timer = setTimeout(() => $('stop').click(), 180000);
            render();
        }),
);
// Typed offset: kept, never marked measured.
$('offset').onchange = () => {
    const value = Number($('offset').value.trim()) * factor();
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
        $('offset').value = tool ? dim(tool.value) : '';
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
    ArrowRight: 'X+', ArrowLeft: 'X−', ArrowUp: 'Y+', ArrowDown: 'Y−',
    PageUp: 'Z+', PageDown: 'Z−',
};
window.addEventListener('keydown', (e) => {
    if (!arrows[e.key] || e.target.closest?.('#settings, input, select, textarea, [contenteditable]') ||
        e.ctrlKey || e.altKey || e.metaKey || pending || !available()) return;
    e.preventDefault();
    if (!e.repeat) jog(arrows[e.key], e.key);
});
function cancel() {
    if (jogging) {
        jogging = null;
        cmd('jog:cancel');
        render();
    }
}
window.addEventListener('keyup', (e) => {
    if (jogging?.key === e.key) cancel();
});
window.addEventListener('blur', cancel);
window.addEventListener('pagehide', cancel);
document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancel();
});
renderDimensions();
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
