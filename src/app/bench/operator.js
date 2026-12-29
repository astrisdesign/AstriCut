import { io } from 'socket.io-client';
import { viewer, drawPreview } from './preview.js';
import { inspectProgram, startIssue } from './program-checks.mjs';
import { loadProgram, saveProgram } from './file-store.js';
import { AXES, goToMoves, holdTarget, jogFeed, stepMove, words } from './jog.mjs';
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
let config = { machines: [], bindings: {}, problems: [] },
    machineProfile = null,
    speed = null,
    rates = {};
// referenced: machine coordinates are valid. homed: also valid for probing.
let status = {},
    modal = {},
    referenced = false,
    homed = false,
    homing = false;
let notice = '';
let probe,
    pending,
    timer,
    note = '';
// Tool offset D = active work Z zero (machine) − BitSetter trip (machine).
// measured: taken by probe against the work zero recorded in `wco`.
let tool = null;
const saveTool = () =>
    localStorage.setItem('astricut.tool.' + machineProfile.id, JSON.stringify(tool));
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
const canJog = () =>
    Boolean(speed) && !pending && !$('ask').open && !jogging?.goTo &&
    (available() ||
        (jogging && !jogging.stopping && !jogging.held && connected && !running() &&
            !statusStale && !fault && !probe && ['Idle', 'Jog'].includes(machine)));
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
    $('jog-info').textContent = speed
        ? (continuous ? '' : 'Step ' + Number(dim(speed.stepInches * 25.4, 4)) + ' ' + unit() + ' · ') +
          (speed.inchesPerMinute === 'max' ? 'full rapid' : Number(dim(speed.inchesPerMinute * 25.4, 2)) + ' ' + unit() + '/min')
        : '';
    $('jog-mode').textContent = continuous ? 'Continuous' : 'Step';
    $('jog-mode').title = 'Switch to ' + (continuous ? 'step' : 'continuous') + ' jogging';
    $('jog-mode').setAttribute('aria-label', 'Jog mode: ' + $('jog-mode').textContent + '. ' + $('jog-mode').title);
    for (const label of document.querySelectorAll('[data-unit]')) label.textContent = unit();
    for (const axis of ['x', 'y', 'z']) {
        const input = $('setter-' + axis);
        const [low, high] = machineProfile?.travel[axis] || [null, null];
        input.min = low / factor();
        input.max = high / factor();
    }
    document.querySelector('.setter-coordinates').setAttribute('aria-label', 'Machine coordinates (' + unit() + ')');
    $('offset').title = 'Offset must be a number within ±' + Number(dim(300, 6)) + ' ' + unit();
    $('offset').setAttribute('aria-label', 'Tool offset (' + unit() + ')');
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
    ['Jog', '#jog'],
    ['Tool offset', '#tool'],
    ['Job overrides', '#overrides'],
    ['Connection', '#connection'],
    ['Controller traffic', '#traffic'],
];
function showPage(name) {
    $('page').value = name;
    if (name === 'Tool offset') {
        for (const axis of ['x', 'y', 'z'])
            showDraft('setter-' + axis, setter()?.[axis]);
        render();
    }
    $('setter-settings').hidden = name !== 'Tool offset';
    const controls = {
        Window: ['Machine', machineProfile?.name || '—'],
        'Machine status': ['Position units', unit()],
        Toolpath: ['View', '[data-view]'],
        'Machine controls': ['Work system', '#wcs'],
        Connection: ['Configuration folder', config.dir || '—'],
        Jog: ['Jog mode', '#jog-mode', 'Jog speed', '#jog-speed'],
        'Job overrides': ['Feed', '[data-override="feedOverride"]'],
        'Controller traffic': ['Traffic log', '#clear'],
    };
    const box = $('setting-values');
    box.replaceChildren();
    if (!controls[name]) return;
    for (let i = 0; i < controls[name].length; i += 2) showControl(name, box, ...controls[name].slice(i, i + 2));
}
// The hotkeys work while Settings is open, so keep its copies current.
function refreshJogPage() {
    if ($('settings').open && $('page').value === 'Jog') showPage('Jog');
}
function showControl(name, box, label, target) {
    const heading = document.createElement('h3');
    heading.textContent = label;
    box.append(heading);
    if (!target.startsWith('#') && !target.startsWith('[')) {
        box.append(target);
        if (name === 'Connection') {
            const reload = document.createElement('button');
            reload.textContent = 'Reload configuration';
            reload.disabled = connected;
            reload.onclick = () => loadConfig().then(() => showPage(name));
            box.append(document.createElement('br'), reload);
        }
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
    return Boolean(p && machineProfile) && AXES.every((axis) => {
        const [low, high] = machineProfile.travel[axis];
        return Number.isFinite(p[axis]) && p[axis] >= low && p[axis] <= high;
    });
}
// The profile file holds the BitSetter position. Z is the approach height.
function setter() {
    const saved = machineProfile?.bitSetter;
    return saved && { x: saved.x, y: saved.y, z: saved.approachZ };
}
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
    socket.emit('config:save-setter', machineProfile.id, { x: pos.x, y: pos.y, approachZ: pos.z }, (err, saved) => {
        if (err) {
            note = 'Not saved: ' + err;
        } else {
            Object.assign(machineProfile, saved);
            for (const axis of AXES) showDraft('setter-' + axis, setter()[axis]);
        }
        render();
    });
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
    const warnings = program.warnings;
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
        ? homing
            ? 'Homing'
            : statusStale && machine
            ? 'No status'
            : fault
            ? 'Fault'
            : machine || 'Synchronizing'
        : 'Disconnected';
    $('connect').textContent = connected ? 'Disconnect' : 'Connect';
    $('connect').disabled = !socket.connected || !machineProfile || (running() && connected);
    $('machine-profile').disabled = connected;
    $('simulated').hidden = !machineProfile?.simulated;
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
        '[data-zero],#wcs,#send,#command',
    ))
        el.disabled = !available();
    // Stay enabled through a jog, or the browser drops the button release.
    for (const el of document.querySelectorAll('[data-jog]'))
        el.disabled = !(canJog() || jogging) || (el.dataset.jog === 'Z−' && probeContact);
    $('goto-wcs').textContent = $('wcs').value;
    $('go').textContent = jogging?.goTo ? 'Cancel' : 'Go';
    $('go').disabled = !jogging?.goTo && !available();
    for (const el of document.querySelectorAll('[data-probe]')) {
        const blocked = probeBlocker(el.dataset.probe);
        el.disabled = Boolean(blocked);
        el.title = blocked || 'Seek ' + Number(dim(machineProfile.bitSetter.seekFeed, 2)) + ', reprobe ' +
            Number(dim(machineProfile.bitSetter.probeFeed, 2)) + ' ' + unit() + '/min';
    }
    $('capture').disabled = !capturePosition();
    $('save-setter').disabled =
        $('capture').disabled || !validSetter(enteredSetter());
    $('setter-position').textContent = validSetter(setter())
        ? ['x', 'y', 'z']
              .map((a) => a.toUpperCase() + ' ' + dim(setter()[a]))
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
        notice ||
        (running()
            ? 'Job ' + (waiting ? 'awaiting controller Idle' : workflow)
            : [
                  sessionStorage.getItem('astricut.finished'),
                  (program.toolChange || connected) && programBlocker(),
              ].filter(Boolean).join(' · ') ||
              (!connected
                  ? 'Connect to start a job.'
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
    referenced = false;
    connected = false;
    machine = '';
    workflow = 'idle';
    waiting = false;
    releaseAll();
    jogging = null;
    controllerSettings = rates = {};
    warnMachine();
    clearTimeout(heartbeatTimer);
    statusStale = true;
    render();
}
function selectMachine(id) {
    machineProfile = config.machines.find((m) => m.id === id) ||
        config.machines.find((m) => m.simulated) || config.machines[0] || null;
    if (!machineProfile) return render();
    localStorage.setItem('astricut.machine', machineProfile.id);
    $('machine-profile').value = machineProfile.id;
    $('endpoint').textContent = machineProfile.connection.host + ':' + machineProfile.connection.port;
    tool = JSON.parse(localStorage.getItem('astricut.tool.' + machineProfile.id) || 'null');
    $('jog-speed').replaceChildren(...machineProfile.jogSpeeds.map((s) => new Option(s.name, s.name)));
    selectSpeed(machineProfile.defaultJogSpeed);
    render();
}
function selectSpeed(name) {
    speed = machineProfile.jogSpeeds.find((s) => s.name === name) || speed;
    $('jog-speed').value = speed.name;
    if (jogging?.held) {
        cancel();
        startIn(0);
    }
    renderDimensions();
    refreshJogPage();
}
$('machine-profile').onchange = () => selectMachine($('machine-profile').value);
// Leaving focus on a menu would swallow the next jog key.
$('jog-speed').onchange = () => {
    selectSpeed($('jog-speed').value);
    $('jog-speed').blur();
};
const describe = {
    home: () => 'Home all axes',
    'zero-all': () => 'Zero all axes',
    'jog-mode': () => 'Continuous / step jog',
    zero: (axis) => 'Zero ' + axis.toUpperCase(),
    jog: (axis, way) => 'Jog ' + axis.toUpperCase() + (way === 'plus' ? '+' : '−'),
    speed: (n) => 'Jog speed: ' + (machineProfile?.jogSpeeds[n - 1]?.name || n),
};
function actionLabel(action) {
    if (describe[action]) return describe[action]();
    const [verb, axis, way] = action.split('-');
    return axis === 'speed' ? describe.speed(way) : describe[verb](axis, way);
}
function showBindings() {
    const byAction = new Map();
    for (const [key, action] of Object.entries(config.bindings))
        byAction.set(action, [...(byAction.get(action) || []), key.length === 1 ? key.toUpperCase() : key.replace('Arrow', '')]);
    $('key-help').replaceChildren(...[...byAction].flatMap(([action, keys]) => {
        const key = document.createElement('b'), label = document.createElement('span');
        key.textContent = keys.join('  ');
        label.textContent = actionLabel(action);
        return [key, label];
    }), Object.assign(document.createElement('small'), {
        textContent: 'Continuous moves while a jog key is held. Step moves once per press.',
        style: 'grid-column: 1 / -1',
    }));
}
const loadConfig = () => new Promise((resolve) => socket.emit('config:get', (loaded) => {
    config = loaded;
    $('machine-profile').replaceChildren(...config.machines.map((m) => new Option(m.name, m.id)));
    selectMachine(localStorage.getItem('astricut.machine'));
    showBindings();
    warnMachine();
    resolve();
}));
// Compare the controller with its profile. Nothing is written.
let controllerSettings = {};
function warnMachine() {
    const wrong = connected ? Object.entries(machineProfile?.controllerSettings || {})
        .filter(([name, value]) => name in controllerSettings && Number(controllerSettings[name]) !== value)
        .map(([name, value]) => name + '=' + Number(controllerSettings[name]) + ' (profile ' + value + ')') : [];
    const lines = [...config.problems];
    if (wrong.length) lines.push('Controller settings differ from the machine profile: ' + wrong.join(', ') + '.');
    $('machine-warnings').textContent = lines.join(' ');
    $('machine-warnings').hidden = !lines.length;
}
socket.on('controller:settings', (_, reported) => {
    controllerSettings = reported?.settings || {};
    rates = Object.fromEntries(AXES.map((axis, i) => [axis, Number(controllerSettings['$11' + i])]));
    warnMachine();
});
socket.on('connect', () => {
    loadConfig();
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
    if (contact && jogging?.down) leave();
    const recovered = statusStale;
    statusStale = false;
    clearTimeout(heartbeatTimer);
    heartbeatTimer = setTimeout(() => {
        statusStale = true;
        leave();
        render();
    }, 1500);
    // Grbl rounds to whole motor steps, so a settled jog may miss its target slightly.
    if (jogging && machine === 'Idle' && Date.now() - jogging.sent > 700) {
        jogging = null;
        render();
    }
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
            (a) => Math.abs(Number(status.mpos?.[a]) - machineProfile.home[a]) < 0.02,
        )
    ) {
        homing = false;
        homed = referenced = true;
        clearTimeout(timer);
        fault = '';
        $('error-detail').hidden = $('source-line').hidden = true;
        note = 'Homed';
    }
    // A report sent before $H can still read Alarm. A failed homing sends its own ALARM line.
    if (machine === 'Alarm' && !homing) {
        referenced = false;
        invalidateSetup('Alarm. Inspect the machine and home again.');
    }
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
    if (fault || !['Idle', 'Jog', 'Run'].includes(machine)) leave();
    if (jogging?.target && machine === 'Idle' &&
        AXES.every((a) => jogging.target[a] === undefined || Math.abs(Number(pos?.[a]) - jogging.target[a]) < 0.02))
        jogging = null;
    if (pending && canApply()) settle();
    if (note.endsWith('Retract.') && !status.pinState?.P) note = '';
    if (waiting && machine === 'Idle') finish();
    render();
});
function finish() {
    waiting = false;
    sessionStorage.removeItem('astricut.active');
    sessionStorage.setItem('astricut.finished', 'Finished');
    showProgress({ total: progress.total, received: progress.total });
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
// Grbl answers a reset during motion with ALARM:3, or ALARM:6 while homing.
// After Stop that is expected and must not replace the Stopped message.
const stopAlarm = (line) => awaitingReset && /^ALARM:[36]\b/i.test(line);
socket.on('serialport:read', (line) => {
    // The server also reports the job lines it sends on this event.
    log((/^(ok|error|ALARM|Grbl |\[|<|\$\w+=)/i.test(line) ? '< ' : '> ') + line);
    if (/^Grbl /i.test(line)) {
        const stopped = awaitingReset;
        awaitingReset = false;
        if (stopped) loadingJob = null;
        else if (running() || sessionStorage.getItem('astricut.active')) {
            fault = 'Controller reset · Job interrupted. Inspect and home again.';
            loadingJob = null;
            waiting = false;
            sessionStorage.removeItem('astricut.active');
        }
    }
    if (/^Grbl /i.test(line) && !fault && (homed || probe || pending))
        fault = 'Controller reset. Inspect and home again.';
    // The server repeats its power-up lock note if a report from before $H still reads Alarm.
    if (homing && /^ALARM:Homing/i.test(line)) return;
    if (/^(Grbl |ALARM:)/i.test(line)) referenced = false;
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
    if (/^ALARM:Homing/i.test(line)) {
        // Power-up lock: nothing has moved or failed yet.
        notice = 'Home the machine to begin.';
        render();
    } else if (/^ALARM:/i.test(line) && !stopAlarm(line)) {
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
    if (e.code === 'Homing' || stopAlarm(e.type + ':' + e.code)) return;
    if (/ERROR/i.test(e.type) && !running() && !probe && !homing) {
        // A refused manual command moves nothing and keeps the position.
        notice = 'Command refused by the controller: error ' + e.code + ' · ' + e.description;
        log(notice);
        render();
        return;
    }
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
    fault = notice = '';
    socket.emit(
        'open',
        host,
        { machine: machineProfile.id },
        (err) => {
            if (err) {
                fault = String(err.message || err) + ' · ' + machineProfile.connection.host + ':' +
                    machineProfile.connection.port + '. ' + (machineProfile.connection.hint || '');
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
let progress = { total: 0, done: 0 };
function showProgress(sender) {
    const total = Number(sender?.total) || 0,
        done = Math.min(total, Number(sender?.received) || 0);
    progress = { total, done };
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
    // The sender rewinds when a job ends. Keep showing how far it got.
    if (file && sender?.name === file.name && (sender.received || !progress.done)) showProgress(sender);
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
        notice = '';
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
    const setup = machineProfile.bitSetter;
    // Half a motor step on the coarsest axis is 0.00625 mm.
    const at = (axis, target) => Math.abs(Number(pos?.[axis]) - target) < 0.01;
    const overSetter = at('x', p.x) && at('y', p.y);
    if (!homed || modal.spindle !== 'M5' || modal.feedrate !== 'G94' || modal.wcs !== p.wcs ||
        Math.abs(Number(status.wco?.z) - p.offset) >= 0.001) {
        $('stop').click();
        return;
    }
    if (modal.units !== 'G21' || modal.distance !== 'G90') return;
    if (p.stage === 'clearance' && at('z', p.clearance) && !status.pinState?.P) {
        p.stage = 'traverse';
        note = 'Moving to the BitSetter';
        cmd('gcode', 'G53 G0 X' + p.x + ' Y' + p.y);
    } else if (p.stage === 'traverse' && overSetter && at('z', p.clearance) && !status.pinState?.P) {
        p.stage = 'approach';
        note = 'Lowering to the approach height';
        cmd('gcode', 'G53 G0 Z' + p.approach);
    } else if (p.stage === 'approach' && overSetter && at('z', p.approach) && !status.pinState?.P) {
        p.stage = 'fast';
        note = 'Probing';
        p.from = p.approach;
        p.limit = setup.lowestZ;
        cmd('gcode', ['G91 G38.2 Z' + (p.limit - p.from).toFixed(3) + ' F' + setup.seekFeed, 'G90']);
    } else if (p.stage.endsWith('-contact') && overSetter && status.pinState?.P &&
        Number(pos.z) <= p.trip && p.trip - Number(pos.z) < 1 && Number(pos.z) >= setup.lowestZ) {
        if (p.stage === 'fast-contact') {
            p.stage = 'backoff';
            note = 'Backing off';
            p.from = Number(pos.z) + setup.backoff;
            if (p.from > machineProfile.travel.z[1]) {
                $('stop').click();
                return;
            }
            p.limit = Math.max(setup.lowestZ, p.from - setup.probeTravel);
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
        note = 'Probing slowly';
        cmd('gcode', ['G91 G38.2 Z' + (p.limit - p.from).toFixed(3) + ' F' + setup.probeFeed, 'G90']);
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
    if (parseFloat(p.z) > machineProfile.travel.z[1] + 0.01 || parseFloat(p.z) < machineProfile.travel.z[0]) return 'Outside referenced Z travel';
    if (!validSetter(setter())) return 'BitSetter position required';
    if (kind === 'update') {
        if (!tool) return 'Measure Offset first';
        if (tool.wcs !== modal.wcs) return 'Offset is for ' + tool.wcs;
        if (
            Number.isFinite(tool.x) &&
            Math.hypot(setter().x - tool.x, setter().y - tool.y) > 0.1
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
// Confirm has the focus, so Enter accepts. Escape cancels.
function ask(text) {
    const box = $('ask');
    if (box.open) return Promise.resolve(false);
    releaseAll();
    cancel();
    $('ask-text').textContent = text;
    box.returnValue = '';
    box.showModal();
    $('ask-yes').focus();
    render();
    return new Promise((resolve) => box.addEventListener('close', () => {
        document.activeElement?.blur();
        render();
        resolve(box.returnValue === 'yes');
    }, { once: true }));
}
$('ask-yes').onclick = () => $('ask').close('yes');
$('ask-no').onclick = () => $('ask').close('');
$('home').onclick = async () => {
    if (
        $('home').disabled ||
        !(await ask('Home all axes? Confirm the travel area is clear.')) ||
        $('home').disabled
    )
        return;
    notice = '';
    invalidateSetup('Homing…');
    homing = true;
    cmd('homing');
    render();
    timer = setTimeout(() => $('stop').click(), 90000);
};
document.querySelectorAll('[data-zero]').forEach(
    (button) =>
        (button.onclick = () => {
            zero(button.dataset.zero);
        }),
);
function zero(axes) {
    if (!available()) return;
    pending = null;
    notice = '';
    cmd('gcode', 'G10 L20 P0 ' + [...axes].map((a) => a + '0').join(' '));
    render();
}
// Status lags the machine, so a key can follow a finished jog before we know it ended.
async function jogDone() {
    releaseAll();
    if (jogging?.held) cancel();
    for (let i = 0; i < 30 && jogging; i++) await new Promise((r) => setTimeout(r, 50));
}
async function askZero(axes) {
    await jogDone();
    if (!available() || $('ask').open) return;
    const names = axes === 'XYZ' ? 'all axes' : axes;
    const now = [...axes].map((a) => a + ' ' + dim(status.wpos?.[a.toLowerCase()])).join('  ');
    if (await ask('Zero ' + names + ' in ' + modal.wcs + ' at the current position? Work position now: ' + now + ' ' + unit()))
        zero(axes);
}
$('wcs').onchange = () => {
    if (available()) {
        pending = null;
        cmd('gcode', $('wcs').value);
        render();
    }
    $('wcs').blur();
};
// Jogging. `held` maps each pressed key or button to its axis and direction.
// Continuous: runs towards the travel limit and is cancelled on release.
// Step: one step per press. CHORD ms lets two arrows start together as a
// diagonal. After one of them is let go, REGRIP ms lets the other follow.
const CHORD = 30, REGRIP = 50;
const held = new Map();
let continuous = localStorage.getItem('astricut.jogMode') !== 'step',
    tapped = false,
    startTimer,
    aliveTimer;
function setJogMode(on) {
    leave();
    continuous = on;
    localStorage.setItem('astricut.jogMode', on ? 'continuous' : 'step');
    renderDimensions();
    refreshJogPage();
}
$('jog-mode').onclick = () => {
    setJogMode(!continuous);
    $('jog-mode').blur();
};
function heldVector() {
    const last = [...held.values()].at(-1);
    const vector = {};
    for (const { axis, sign } of held.values())
        if ((axis === 'z') === (last.axis === 'z')) vector[axis] = (vector[axis] || 0) + sign;
    return vector;
}
const still = (vector) => !AXES.some((axis) => vector[axis]);
const position = () => Object.fromEntries(AXES.map((axis) =>
    [axis, jogging?.target?.[axis] ?? Number(status.mpos?.[axis])]));
// Without a reference only the lower Z limit applies.
const limited = (axis, sign) => referenced || (axis === 'z' && sign < 0);
function sendJog(vector, target, line, isHeld) {
    pending = null;
    notice = '';
    jogging = { target: { ...jogging?.target, ...target }, down: vector.z < 0, held: isHeld, sent: Date.now() };
    cmd('gcode', line, isHeld ? { held: true } : {});
    render();
}
function feedFor(vector) {
    const feed = jogFeed(vector, speed, rates);
    if (!feed) {
        notice = speed.name + ' needs the controller’s rates. Reconnect to read them.';
        render();
    }
    return feed;
}
function jog(vector, run) {
    if (!canJog() || still(vector) || (vector.z < 0 && probeContact)) return;
    const from = position();
    if (!AXES.every((axis) => Number.isFinite(from[axis]))) return;
    const feed = feedFor(vector);
    if (!feed) return;
    if (run) {
        const target = holdTarget(from, vector, machineProfile.travel, limited);
        if (!words(target)) return;
        sendJog(vector, target, '$J=G53 G90 G21 ' + words(target) + ' F' + feed, true);
        clearInterval(aliveTimer);
        aliveTimer = setInterval(() => cmd('jog:alive'), 150);
    } else {
        const move = stepMove(from, vector, speed.stepInches * 25.4, machineProfile.travel, limited);
        if (!words(move)) return;
        const target = Object.fromEntries(Object.entries(move).map(([axis, d]) => [axis, from[axis] + d]));
        sendJog(vector, target, '$J=G91 G21 ' + words(move) + ' F' + feed, false);
    }
}
// Go To: a typed work position, sent in machine coordinates like a held jog.
for (const axis of AXES) {
    const id = 'goto-' + axis;
    $(id).oninput = () => {
        const text = $(id).value.trim();
        drafts[id] = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) ? Number(text) * factor() : NaN;
    };
}
function goTo() {
    if (!canJog() || jogging) return;
    const refuse = (text) => {
        notice = 'Go To: ' + text;
        render();
    };
    const entered = AXES.filter((axis) => $('goto-' + axis).value.trim());
    if (!entered.length) return refuse('enter X, Y or Z. A blank axis stays where it is.');
    if (!referenced) return refuse('home the machine first.');
    const from = position(), target = {};
    for (const axis of entered) {
        const name = axis.toUpperCase(), work = drafts['goto-' + axis], zero = Number(status.wco?.[axis]);
        if (!Number.isFinite(work)) return refuse(name + ' must be a number.');
        if (!Number.isFinite(zero) || !Number.isFinite(from[axis])) return refuse('no position yet.');
        const [low, high] = machineProfile.travel[axis];
        // A position read off the screen is rounded, so allow for that at the limits.
        if (work + zero < low - 0.005 || work + zero > high + 0.005)
            return refuse(name + ' must be between ' + dim(low - zero) + ' and ' + dim(high - zero) + ' ' + unit() + '.');
        target[axis] = Math.min(high, Math.max(low, work + zero));
    }
    const moves = goToMoves(from, target).map(({ target, vector }) => ({ target, vector, feed: feedFor(vector) }));
    if (moves.some(({ feed }) => !feed)) return;
    if (!moves.length) return refuse('already there.');
    if (probeContact && moves.some(({ vector }) => vector.z < 0)) return refuse('probe contact. Raise Z first.');
    for (const { target, vector, feed } of moves)
        sendJog(vector, target, '$J=G53 G90 G21 ' + words(target) + ' F' + feed, false);
    jogging.goTo = true;
    render();
}
$('goto').onsubmit = (e) => {
    e.preventDefault();
    if (jogging?.goTo) cancel();
    else goTo();
    // Focus in a field would swallow the next jog key.
    if (jogging) document.activeElement?.blur();
};
function startIn(ms) {
    clearTimeout(startTimer);
    startTimer = setTimeout(startJog, ms);
}
function startJog() {
    clearTimeout(startTimer);
    startTimer = null;
    // jog:stopped calls again once the previous jog has stopped.
    if (!held.size || jogging?.stopping) return;
    tapped = false;
    const vector = heldVector();
    if (!continuous) held.clear();
    jog(vector, continuous);
}
function press(id, axis, sign) {
    if (held.has(id) || (!held.size && !canJog() && !jogging?.stopping)) return;
    if (!held.size) tapped = true;
    held.set(id, { axis, sign });
    if (jogging?.held) cancel();
    // Only arrow keys can pair up, so Z and the screen buttons need no wait.
    startIn(tapped && id !== 'button' && axis !== 'z' ? CHORD : 0);
}
function release(id) {
    if (!held.has(id)) return;
    // Let go before the pairing time was up.
    if (tapped) startJog();
    held.delete(id);
    if (jogging?.held) cancel();
    if (held.size) startIn(REGRIP);
    else releaseAll();
}
function releaseAll() {
    held.clear();
    tapped = false;
    clearTimeout(startTimer);
    startTimer = null;
    clearInterval(aliveTimer);
}
// The controller is idle again and no jog is left in its buffer.
socket.on('jog:stopped', () => {
    const resume = jogging?.stopping;
    jogging = null;
    if (!resume) releaseAll();
    else if (held.size && !startTimer) startJog();
    render();
});
document.querySelectorAll('[data-jog]').forEach((button) => {
    const direction = button.dataset.jog;
    const axis = direction[0].toLowerCase(), sign = direction.endsWith('−') ? -1 : 1;
    button.onpointerdown = (e) => {
        if (e.button !== 0 || button.disabled) return;
        button.setPointerCapture(e.pointerId);
        press('button', axis, sign);
    };
    button.onpointerup = button.onlostpointercapture = () => release('button');
    // Enter or Space on a focused button has no release, so it always steps.
    button.onclick = (e) => {
        if (e.detail === 0) jog({ [axis]: sign }, false);
    };
});
document.querySelectorAll('[data-probe]').forEach(
    (button) =>
        (button.onclick = async () => {
            const kind = button.dataset.probe;
            if (probeBlocker(kind)) return;
            if (
                kind === 'update' &&
                !fresh() &&
                !(await ask(
                    'The offset was not measured after the last Z zero. Update Tool with ' +
                        dim(tool.value) +
                        ' ' + unit() + '?',
                ))
            )
                return;
            if (probeBlocker(kind)) return;
            const { x, y, z } = setter();
            // A low saved height must not drive a longer tool into the setter.
            const approach = Math.max(z, -15);
            probe = {
                approach,
                clearance: Math.max(approach, machineProfile.bitSetter.clearanceZ, Number(status.mpos.z)),
                kind,
                units: modal.units,
                baseline: tool?.value,
                fresh: fresh(),
                x,
                y,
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
const typing = (target) =>
    target.closest?.('input, select, textarea, [contenteditable]');
// Opening Settings moves the focus into it. Only the jog mode and speed keys work there.
const inSettings = (target, action) => target.closest?.('#settings') && !/^jog-(mode|speed)/.test(action);
window.addEventListener('keydown', (e) => {
    const action = config.bindings[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!action || $('ask').open || typing(e.target) || inSettings(e.target, action) || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    if (e.repeat) return;
    const [verb, name, way] = action.split('-');
    if (verb === 'home') jogDone().then(() => $('home').onclick());
    else if (verb === 'zero') askZero(name === 'all' ? 'XYZ' : name.toUpperCase());
    else if (name === 'mode') setJogMode(!continuous);
    else if (name === 'speed') {
        const chosen = machineProfile?.jogSpeeds[way - 1];
        if (chosen) selectSpeed(chosen.name);
    } else press(e.code, name, way === 'plus' ? 1 : -1);
});
function cancel() {
    clearInterval(aliveTimer);
    if (jogging && !jogging.stopping) {
        jogging = { stopping: true, sent: Date.now() };
        cmd('jog:cancel');
        render();
    }
}
// Match releases by physical key: with Shift, + can be released as =.
window.addEventListener('keyup', (e) => release(e.code));
function leave() {
    releaseAll();
    cancel();
}
window.addEventListener('blur', leave);
window.addEventListener('pagehide', leave);
document.addEventListener('visibilitychange', () => {
    if (document.hidden) leave();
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

// Panels stay open or collapsed as they were left.
for (const panel of document.querySelectorAll('[data-panel]')) {
    const key = 'astricut.panel.' + panel.dataset.panel, saved = localStorage.getItem(key);
    if (saved) panel.open = saved === 'open';
    panel.ontoggle = () => localStorage.setItem(key, panel.open ? 'open' : 'closed');
}
