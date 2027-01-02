import { programList } from './program-list.js';
import { resolveLine, resumeLead } from './line-resume.mjs';
import { io } from 'socket.io-client';
import { viewer, drawPreview } from './preview.js';
import { inspectProgram, startIssue } from './program-checks.mjs';
import { machineFor, progressClock, clockText } from './run-time.mjs';
import { loadProgram, saveProgram } from './file-store.js';
import { AXES, goToMoves, holdTarget, jogFeed, stepMove, words } from './jog.mjs';
const $ = (id) => document.getElementById(id);
// In the single-column layout the Program list scrolls the controls off screen.
const narrow = matchMedia('(max-width: 560px)');
function placeStop() {
    if (narrow.matches) document.querySelector('.strip').prepend($('stop'));
    else $('run').after($('stop'));
}
narrow.addEventListener('change', placeStop);
placeStop();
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
let awaitingReset = false,
    resetTimer,
    // An alarm lost the position. Blocks Start, never jogging.
    lost = false,
    // Resuming: the spindle is getting up to speed.
    spindleWait = false;
let config = { machines: [], bindings: {}, problems: [] },
    machineProfile = null,
    opening = false,
    speed = null,
    rates = {};
// referenced: machine coordinates are valid. homed: also valid for probing.
let status = {},
    modal = {},
    referenced = false,
    homed = false,
    homing = false,
    homingSince = 0;
let notice = '';
// The background relay that holds the USB port and logs its traffic.
let relay = null;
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
    !awaitingReset &&
    machine === 'Idle' &&
    !probe &&
    !homing;
const available = () => readyForMotion() && !jogging;
// Jogging is never locked out by a fault, an alarm or a missing home position.
// It waits only while a program, homing or probing moves the machine.
const canJog = () =>
    Boolean(speed) && connected && !statusStale && !running() && !probe && !homing && !awaitingReset &&
    !$('ask').open && !jogging?.goTo && !jogging?.stopping && !jogging?.held &&
    ['Idle', 'Jog', 'Alarm'].includes(machine);
const spindleSpeed = () => Number(status.spindle) || 0;
// On from the moment it is asked for: the controller reports the speed later, and
// Space or Off in between must still stop it.
let spindleRequest = 0,
    spindleAsked = 0;
const spindleOn = () => spindleSpeed() > 0 || Date.now() < spindleAsked;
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
// The work system menu can also show machine coordinates. The controller keeps its work system.
let showMachine = false;
const zeroOf = (axis) => showMachine ? 0 : Number(status.wco?.[axis]);
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
let previewSpan, vertex;
function renderVertex() {
    $('vertex').hidden = !vertex;
    // A sum of relative moves can end just below zero. Show that as 0, not −0.
    $('vertex').textContent = vertex
        ? AXES.map((axis, i) => axis.toUpperCase() + ' ' + dim(vertex[i]).replace(/^-(?=[0.]+$)/, '')).join('  ') + ' ' + unit()
        : '';
}
const displayedXYZ = () => AXES.map(axis => $('w' + axis).value);
$('copy-xyz').onclick = async () => {
    try {
        await navigator.clipboard.writeText(displayedXYZ().join(' '));
    } catch {
        notice = 'Could not copy XYZ.';
        render();
    }
};
function renderCoordinates() {
    $('units').textContent = 'Controller ' + (modal.units || '—');
    $('feed-rate').textContent = Number.isFinite(status.feedrate)
        ? 'Feed ' + Number(dim(status.feedrate, 2)) + ' ' + unit() + '/min'
        : '';
    if (status.wpos) {
        for (const axis of AXES)
            if (document.activeElement !== $('w' + axis))
                // Without the work zero, the server's work position is only the machine position.
                $('w' + axis).value = showMachine ? dim(status.mpos?.[axis]) : status.wco ? dim(status.wpos[axis]) : '—';
    }
    $('copy-xyz').disabled = !displayedXYZ().every(value => NUMBER.test(value));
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
    renderVertex();
    showHotkeys();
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
        'Job overrides': ['Feed and spindle', '10% to 200%', 'Rapid', '25%, 50% or 100%'],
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
    const typed = AXES.map((axis) => drafts['setter-' + axis]);
    socket.emit('config:save-setter', machineProfile.id, { x: pos.x, y: pos.y, approachZ: pos.z }, (err, saved) => {
        if (err) {
            note = 'Not saved: ' + err;
        } else {
            Object.assign(machineProfile, saved);
            // Keep what was typed while the save was on its way.
            if (AXES.every((axis, i) => Object.is(drafts['setter-' + axis], typed[i])))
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
let source = [], mapping = [], selected = -1, live = -1, resolved, resolvedWcs, jobName = '';
let numberedRows = new Map(), lookup, fullMapping = [];
let acknowledged = -1;
const list = programList($('program-lines'), index => {
    selected = index;
    resolvedWcs = modal.wcs;
    resolved = selected < 0 ? null : resolveLine(source, selected, modal.wcs, lookup);
    render();
});
const tabs = [$('traffic-tab'), $('program-tab')];
function selectTab(active) {
    for (const tab of tabs) {
        const selected = tab === active;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        $(tab.getAttribute('aria-controls')).hidden = !selected;
    }
}
for (const tab of tabs) {
    tab.onclick = () => selectTab(tab);
    tab.onkeydown = (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const next = { Home: tabs[0], End: tabs[1], ArrowLeft: tabs[1 - tabs.indexOf(tab)],
            ArrowRight: tabs[1 - tabs.indexOf(tab)] }[event.key];
        if (!next) return;
        event.preventDefault();
        event.stopPropagation();
        selectTab(next);
        next.focus();
    };
}
function markLive(index) {
    live = index;
    list.mark(index);
}
$('follow-line').onclick = () => list.follow();
function linePlan() {
    if (selected < 0) return { error: 'Select a line' };
    if (!available() || fault || lost || pending || loading || loadError || probeContact || spindleOn()) return { error: 'Machine must be idle and spindle off' };
    if (!homed) return { error: 'Home before resuming' };
    if (program.toolChange || !/^G5[4-9]$/.test(modal.wcs) || !status.wco) return { error: 'Verify tool and work origin' };
    if (modal.plane !== 'G17' || modal.feedrate !== 'G94') return { error: 'Resume requires G17 and G94' };
    if (programBlocker()) return { error: programBlocker() };
    if (resolvedWcs !== modal.wcs) {
        resolvedWcs = modal.wcs;
        resolved = resolveLine(source, selected, resolvedWcs, lookup);
    }
    if (resolved.error) return resolved;
    return resumeLead(resolved, { wcs: modal.wcs, wco: status.wco, travel: machineProfile.travel, height: machineProfile.home.z });
}
function mapJob(index = 0, prefix = 0) {
    jobName = prefix ? file.name + ' · line ' + (index + 1) : file?.name;
    mapping = prefix ? Array(prefix).fill(null).concat(fullMapping.filter(i => i >= index)) : fullMapping;
    runClock.job(mapping, prefix ? index : 0);
    renderTime();
}
// Program time. A worker estimates it for the controller's settings and the present overrides.
const runClock = progressClock();
let timeWorker, timedFor, timeTimer, sent = null, answeredBefore = null, plannerSize = 14, ticked = performance.now();
function estimateTime(text) {
    const machine = machineFor(controllerSettings, machineProfile?.controllerSettings, status.ov);
    const key = JSON.stringify(machine);
    if (text === undefined) {
        if (!timeWorker || key === timedFor) return;
    } else {
        timeWorker?.terminate();
        runClock.set(null);
        timeWorker = new Worker(new URL('./time-worker.js', import.meta.url), { type: 'module' });
        timeWorker.onmessage = ({ data }) => {
            runClock.set(data);
            renderTime();
        };
        timeWorker.onerror = (event) => log('Could not estimate the program time: ' + event.message);
    }
    timedFor = key;
    timeWorker.postMessage({ text, machine });
}
// Overrides change in steps. Wait for the last one.
function retime() {
    clearTimeout(timeTimer);
    timeTimer = setTimeout(estimateTime, 300);
}
function renderTime() {
    const now = runClock.read();
    $('time').hidden = !now;
    const text = now ? 'Duration ' + clockText(now.total) + '\nComplete ' + now.percent + '%\nRemaining ' + clockText(now.left) : '';
    if ($('time').textContent !== text) $('time').textContent = text;
}
setInterval(() => {
    const now = performance.now(), seconds = (now - ticked) / 1000;
    ticked = now;
    // A dwell reports Idle.
    if (workflow !== 'running' || statusStale || fault || !['Run', 'Idle'].includes(machine)) return;
    runClock.tick(seconds);
    renderTime();
}, 250);
async function setFile(loaded, save = false) {
    if (!loaded) return;
    const worker = new Worker(new URL('./program-worker.js', import.meta.url), { type: 'module' });
    let result;
    try {
        result = await new Promise((resolve, reject) => {
            worker.onmessage = event => resolve(event.data);
            worker.onerror = event => reject(new Error(event.message || 'Program check failed'));
            worker.onmessageerror = () => reject(new Error('Unreadable program checks'));
            worker.postMessage(loaded.text);
        });
    } finally {
        worker.terminate();
    }
    if (save) {
        await saveProgram(loaded);
        sessionStorage.removeItem('astricut.lineResume');
    }
    file = loaded;
    source = file.text.split(/\r\n|[\r\n]/);
    ({ program, lookup, numbered: numberedRows, mapping: fullMapping } = result);
    selected = live = acknowledged = -1;
    resolved = null;
    list.load(source);
    sent = answeredBefore = null;
    estimateTime(file.text);
    mapJob();
    const warnings = program.warnings;
    $('program-warnings').textContent = warnings.join(' ');
    $('program-warnings').hidden = !warnings.length;
}
function programBlocker() {
    return startIssue(program, status.wpos?.z, modal.wcs, Number(dim(15.24)) + ' ' + unit());
}
let loading = true, loadError = '';
let loadingJob;
const cmd = (verb, ...args) => socket.emit('command', host, verb, ...args);
const running = () => workflow !== 'idle' || waiting || Boolean(loadingJob);
// These elements never change. Searching the page again would also pass every row of the program list.
const found = new Map();
function all(selector) {
    if (!found.has(selector)) found.set(selector, [...document.querySelectorAll(selector)]);
    return found.get(selector);
}
function render() {
    $('machine').textContent = connected
        ? relay?.stuck
            ? 'USB stuck'
            : homing
            ? 'Homing'
            : statusStale && machine
            ? 'No status'
            : fault
            ? 'Fault'
            : machine || 'Synchronizing'
        : 'Disconnected';
    $('connect').textContent = connected ? 'Disconnect' : 'Connect';
    $('connect').disabled = !socket.connected || !machineProfile || opening || (running() && connected && !relay?.stuck);
    $('machine-profile').disabled = connected;
    $('simulated').hidden = !machineProfile?.simulated;
    const startBlocked =
        loading || loadError ||
        !file ||
        Boolean(programBlocker()) ||
        !!jogging ||
        !connected ||
        statusStale ||
        machine !== 'Idle' ||
        running() ||
        !!fault ||
        lost ||
        awaitingReset ||
        !!probe ||
        homing ||
        !!pending;
    const plan = linePlan();
    $('follow-line').hidden = !(running() && selected >= 0 && live >= 0);
    $('line-resume').disabled = Boolean(plan.error);
    const executing = workflow !== 'idle' && ['Run', 'Hold'].includes(machine) ? numberedRows.get(status.ln) : null;
    markLive(executing ?? acknowledged);
    if (executing != null && progress.done !== executing + 1)
        showProgress({ total: source.length, received: executing + 1 });
    $('line-state').textContent = running() && live >= 0 ? (executing != null ? 'Executing line ' : 'Acknowledged line ') + (live + 1) :
        plan.error || 'From line ' + (selected + 1);
    const run = $('run');
    run.textContent =
        workflow === 'running' || spindleWait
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
        workflow === 'running' || spindleWait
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
        !!jogging ||
        statusStale ||
        !connected ||
        running() ||
        probe ||
        homing ||
        !['Idle', 'Alarm'].includes(machine);
    for (const el of all('#wcs,#send,#command'))
        el.disabled = !available();
    for (const el of all('[data-zero]'))
        el.disabled = !available() || showMachine;
    for (const axis of AXES) {
        const field = $('w' + axis);
        field.readOnly = !available() || showMachine || !status.wco;
        field.title = showMachine ? 'Machine position' : 'Type a value and press Enter to set the work position here';
        if (field.readOnly && document.activeElement === field) field.blur();
    }
    // Stay enabled through a jog, or the browser drops the button release.
    for (const el of all('[data-jog]'))
        el.disabled = !(canJog() || jogging) || (el.dataset.jog === 'Z−' && probeContact);
    // A program's speed shows while it runs. Otherwise the field holds the speed to start with.
    const spinning = spindleOn();
    $('spindle-rpm').disabled = running();
    if (document.activeElement !== $('spindle-rpm'))
        $('spindle-rpm').value = running() && spindleSpeed() ? Math.round(spindleSpeed()) : spindleRpm || '';
    $('spindle-toggle').textContent = spinning ? 'On' : 'Off';
    $('spindle-toggle').title = 'Turn the spindle ' + (spinning ? 'off' : 'on');
    $('spindle-toggle').setAttribute('aria-label', 'Spindle: ' + $('spindle-toggle').textContent);
    $('spindle-toggle').setAttribute('aria-pressed', String(spinning));
    $('spindle-toggle').disabled = !available() && !(jogging && canStopJog());
    $('goto-wcs').textContent = $('wcs').value;
    $('go').textContent = jogging?.goTo ? 'Cancel' : 'Go';
    // A refused Go gives its reason, so the button stays enabled.
    $('go').disabled = !connected || running();
    $('go-xy').disabled = !connected || running() || showMachine || Boolean(jogging?.goTo);
    $('go-xy').title = showMachine ? 'Choose a work system first' : 'Go to X0 Y0 in ' + $('wcs').value;
    for (const el of all('[data-probe]')) {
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
    const haveOverrides = OVERRIDE_NAMES.every((_, i) => Number.isFinite(status.ov?.[i]));
    for (const name of OVERRIDE_NAMES) showOverride(name);
    for (const el of all('[data-override], [data-presets]'))
        el.disabled =
            !connected || statusStale || !!fault || !haveOverrides || !!probe;

    $('file').disabled = loading || running();
    $('job').textContent =
        [stuckAdvice(), fault].filter(Boolean).join(' · ') ||
        notice ||
        (running()
            ? spindleWait ? 'Spindle starting · the job continues in 5 seconds'
                : 'Job ' + (waiting ? 'awaiting controller Idle' : workflow)
            : loading ? 'Checking program' : loadError || [
                  sessionStorage.getItem('astricut.finished'),
                  lost && connected && 'Position lost: home before starting a job',
                  (program.toolChange || connected) && programBlocker(),
              ].filter(Boolean).join(' · ') ||
              (!connected
                  ? 'Connect to start a job.'
                  : file
                    ? 'Ready'
                    : 'Load a file to start.'));
    showHotkeys();
}
const camera = viewer($('preview'), (point) => {
    vertex = point;
    renderVertex();
});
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
        (vertices, colors, units, frames, points) => {
            previewSpan = camera.load(vertices, colors, frames, points);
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
// A job can log hundreds of lines a second, and each scroll lays out the page. Show them in batches.
let logged = '', logTimer;
function log(text) {
    logged = (logged + text + '\n').slice(-6000);
    logTimer ??= setTimeout(() => {
        logTimer = undefined;
        $('log').textContent = logged;
        $('log').scrollTop = $('log').scrollHeight;
    }, 100);
}
function interrupt(reason) {
    if (running() || sessionStorage.getItem('astricut.active'))
        fault = reason + ' · Job interrupted. Buffered moves may still run.';
    invalidateSetup(reason);
    notice = '';
    referenced = false;
    connected = false;
    showMachine = opening = false;
    machine = '';
    workflow = 'idle';
    waiting = false;
    releaseAll();
    jogging = null;
    controllerSettings = rates = {};
    spindleWait = awaitingReset = false;
    spindleAsked = 0;
    warnMachine();
    clearTimeout(heartbeatTimer);
    statusStale = true;
    status = { ...status, ov: [] };
    $('feed-unconfirmed').hidden = $('spindle-unconfirmed').hidden = true;
    render();
    showRelay();
}
function selectMachine(id) {
    machineProfile = config.machines.find((m) => m.id === id) ||
        config.machines.find((m) => m.simulated) || config.machines[0] || null;
    if (!machineProfile) return render();
    localStorage.setItem('astricut.machine', machineProfile.id);
    $('machine-profile').value = machineProfile.id;
    $('endpoint').textContent = machineProfile.connection.host + ':' + machineProfile.connection.port;
    tool = JSON.parse(localStorage.getItem('astricut.tool.' + machineProfile.id) || 'null');
    retime();
    $('jog-speed').replaceChildren(...machineProfile.jogSpeeds.map((s) => new Option(s.name, s.name)));
    selectSpeed(machineProfile.defaultJogSpeed);
    render();
    showRelay();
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
// Spindle. The controller's reported speed decides between On and Off.
let spindleRpm = Number(localStorage.getItem('astricut.spindleRpm')) || 0;
const canStopJog = () => connected && !statusStale && !running() && !homing && !awaitingReset;
function readRpm() {
    const text = $('spindle-rpm').value.trim();
    const [low, high] = [Number(controllerSettings.$31) || 0, Number(controllerSettings.$30) || Infinity];
    const rpm = Number(text);
    if (!/^\d+$/.test(text) || rpm < Math.max(1, low) || rpm > high) {
        notice = 'Spindle RPM must be a whole number' + (Number.isFinite(high) ? ' from ' + Math.max(1, low) + ' to ' + high : '') + '.';
        return 0;
    }
    notice = '';
    spindleRpm = rpm;
    localStorage.setItem('astricut.spindleRpm', String(rpm));
    return rpm;
}
async function setSpindle(on) {
    const rpm = on && readRpm();
    // Give the keyboard back to the jog keys.
    document.activeElement?.blur();
    if (on && !rpm) return render();
    const request = ++spindleRequest;
    spindleAsked = on ? Date.now() + 2500 : 0;
    if (!on) cancel();
    await jogDone();
    // The controller refuses M5 while it moves. Wait for it rather than drop the request.
    for (let i = 0; !on && i < 60 && connected && !running() && !available(); i++)
        await new Promise((r) => setTimeout(r, 50));
    // A later Off or On replaces this one.
    if (request !== spindleRequest) return;
    if (available()) cmd('gcode', on ? 'S' + rpm + ' M3' : 'M5');
    else {
        spindleAsked = 0;
        if (!on && spindleSpeed() && !running()) notice = 'The spindle is still on: the controller did not take the command. Press Space again, or Stop.';
    }
    render();
}
$('spindle-toggle').onclick = () => {
    $('spindle-toggle').blur();
    setSpindle(!spindleOn());
};
$('spindle-rpm').onchange = () => {
    if ($('spindle-rpm').value.trim() && readRpm() && spindleOn() && !running()) setSpindle(true);
    render();
};
$('spindle-rpm').onkeydown = (e) => {
    if (e.key === 'Enter') $('spindle-rpm').blur();
    if (e.key === 'Escape') {
        $('spindle-rpm').value = spindleRpm || '';
        $('spindle-rpm').blur();
    }
};
socket.on('spindle:wait', (state) => {
    spindleWait = state === true;
    if (state === 'failed') notice = 'The spindle did not start, so the job stays paused. Resume tries again.';
    else if (state) notice = '';
    render();
});
// Pause a running job. Otherwise stop a jog and the spindle.
function pause() {
    if (workflow === 'running' || spindleWait) return cmd('gcode:pause');
    if (running()) return;
    releaseAll();
    cancel();
    if (spindleOn()) setSpindle(false);
}
const describe = {
    pause: () => 'Pause, and stop the spindle',
    spindle: () => 'Spindle on / off',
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
// Tooltips end with the control's hotkey, as set in the key bindings file.
let byAction = new Map();
function showHotkeys() {
    const jogWays = { '−': 'minus', '+': 'plus' };
    for (const [selector, action] of [
        ['#home', 'home'], ['#zero', 'zero-all'], ['#jog-mode', 'jog-mode'], ['#spindle-toggle', 'spindle'],
        ['#run', $('run').textContent === 'Pause' && 'pause'],
        ...AXES.flatMap((axis) => [
            ['.axis [data-zero="' + axis.toUpperCase() + '"]', 'zero-' + axis],
            ...Object.entries(jogWays).map(([sign, way]) =>
                ['[data-jog="' + axis.toUpperCase() + sign + '"]', 'jog-' + axis + '-' + way]),
        ]),
    ]) {
        const keys = byAction.get(action);
        if (!keys) continue;
        const [el] = all(selector);
        const text = (el.title.split('\nHotkey: ')[0] || actionLabel(action)) + '\nHotkey: ' + keys.join(' or ');
        if (el.title !== text) el.title = text;
    }
    const speeds = [1, 2, 3, 4].flatMap((n) => byAction.get('jog-speed-' + n) || []);
    if (speeds.length) $('jog-speed').title = 'Jog step and speed\nHotkeys: ' + speeds.join(', ');
}
function showBindings() {
    byAction = new Map();
    for (const [key, action] of Object.entries(config.bindings))
        byAction.set(action, [...(byAction.get(action) || []), key === ' ' ? 'Space' : key.replace('Arrow', '').replace(/(^|\+)([a-z])$/, (_, plus, letter) => plus + letter.toUpperCase())]);
    $('key-help').replaceChildren(...[...byAction].flatMap(([action, keys]) => {
        const key = document.createElement('b'), label = document.createElement('span');
        key.textContent = keys.join('  ');
        label.textContent = actionLabel(action);
        return [key, label];
    }), Object.assign(document.createElement('small'), {
        textContent: 'Continuous moves while a jog key is held. Step moves once per press.',
        style: 'grid-column: 1 / -1',
    }));
    showHotkeys();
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
    rates = Object.fromEntries(AXES.map((axis, i) =>
        [axis, Number(controllerSettings['$11' + i] ?? machineProfile?.controllerSettings?.['$11' + i])]));
    warnMachine();
    retime();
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
// Homing is over when the controller answers again, at the home position.
function checkHomed() {
    if (
        homing &&
        // A report from before $H can still be on its way.
        Date.now() - homingSince > 300 &&
        machine === 'Idle' &&
        ['x', 'y', 'z'].every(
            (a) => Math.abs(Number(status.mpos?.[a]) - machineProfile.home[a]) < 0.02,
        )
    ) {
        homing = false;
        homed = referenced = true;
        lost = false;
        // An interrupted probe leaves relative mode on.
        if (modal.distance === 'G91') cmd('gcode', 'G90');
        clearTimeout(timer);
        fault = '';
        $('error-detail').hidden = $('source-line').hidden = true;
        note = 'Homed';
    }
}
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
        showRelay();
    }, 1500);
    // Grbl rounds to whole motor steps, so a settled jog may miss its target slightly.
    if (jogging && ['Idle', 'Alarm'].includes(machine) && Date.now() - jogging.sent > 700) {
        jogging = null;
        render();
    }
    const waitingForHome = homing;
    checkHomed();
    if (recovered || changed || waitingForHome !== homing) render();
});
socket.on('controller:state', (_, state) => {
    connected = true;
    const before = machine;
    machine = state?.status?.activeState || '';
    const overrides = String(status.ov);
    status = state.status || {};
    if (String(status.ov) !== overrides) retime();
    followTime();
    modal = state.parserstate?.modal || {};
    if (modal.wcs) $('wcs').value = showMachine ? 'Machine' : modal.wcs;

    checkHomed();
    // A report sent before $H can still read Alarm. A failed homing sends its own ALARM line.
    if (machine === 'Alarm' && !homing) {
        referenced = waiting = false;
        invalidateSetup('Not homed');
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
    // Only on the change: a jog may be unlocking an alarm that is still reported.
    if (machine !== before && !['Idle', 'Jog', 'Run'].includes(machine)) leave();
    if (jogging?.target && machine === 'Idle' &&
        AXES.every((a) => jogging.target[a] === undefined || Math.abs(Number(pos?.[a]) - jogging.target[a]) < 0.02))
        jogging = null;
    if (pending && canApply()) settle();
    if (waiting && machine === 'Idle') finish();
    render();
});
// The status is one report older than the sender's count that comes with it, so it goes with the count before.
function followTime() {
    const free = status.buf?.planner;
    if (free > plannerSize || (free && machine === 'Idle')) plannerSize = free;
    if (workflow !== 'idle' && answeredBefore) runClock.report(answeredBefore, Number.isFinite(free) ? plannerSize - free : undefined);
    answeredBefore = sent;
}
function finish() {
    waiting = false;
    runClock.finish();
    renderTime();
    sessionStorage.removeItem('astricut.active');
    sessionStorage.setItem('astricut.finished', 'Finished');
    clearTimeout(progressTimer);
    progressTimer = undefined;
    showProgress({ total: source.length, received: source.length });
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
    if (wasRunning && state === 'idle' && !fault && !awaitingReset) {
        waiting = true;
        if (machine === 'Idle') finish();
    }
    render();
});
// Grbl answers a reset during motion with ALARM:3, or ALARM:6 while homing.
// After Stop that is expected and must not replace the Stopped message.
const stopAlarm = (line) => awaitingReset && /^ALARM:[36]\b/i.test(line);
socket.on('serialport:read', (line) => {
    let stopped = false;
    // The server also reports the job lines it sends on this event.
    log((/^(ok|error|ALARM|Grbl |\[|<|\$\w+=)/i.test(line) ? '< ' : '> ') + line);
    if (/^Grbl /i.test(line)) {
        clearTimeout(resetTimer);
        stopped = awaitingReset;
        awaitingReset = false;
        jogging = null;
        if (stopped) {
            loadingJob = null;
            // The controller is ready again. Keep the reason, but lock nothing.
            if (fault) sessionStorage.setItem('astricut.finished', fault);
            fault = '';
            waiting = false;
            sessionStorage.removeItem('astricut.active');
        } else if (running() || sessionStorage.getItem('astricut.active')) {
            fault = 'Controller reset · Job interrupted. Inspect and home again.';
            loadingJob = null;
            waiting = false;
            sessionStorage.removeItem('astricut.active');
        }
    }
    if (/^Grbl /i.test(line) && !stopped && !fault && (homed || probe || pending))
        fault = 'Controller reset. Inspect and home again.';
    // The server repeats its power-up lock note if a report from before $H still reads Alarm.
    if (homing && /^ALARM:Homing/i.test(line)) return;
    // A stop at rest keeps the position. An alarm or an unexpected reset does not.
    if (/^(Grbl |ALARM:)/i.test(line) && !stopped) {
        // Connecting can also greet with a reset. A failed probe (4, 5) knows where it is.
        if (homed || referenced || running() || /^ALARM:(?![45]\b)/i.test(line)) lost = true;
        referenced = false;
        invalidateSetup('Not homed');
    }
    if (/^error:/i.test(line) && (probe || pending || homing)) invalidateSetup('Controller error');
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
        notice = 'Not homed. Jogging works, but has no travel limits until you home.';
        render();
    } else if (/^ALARM:/i.test(line) && !stopAlarm(line)) {
        fault = line + ' · Buffered moves may still run.';
        render();
    }
});
socket.on('job:fault', (reason) => {
    // The server stops the machine and resets the controller.
    if (reason !== 'Controller reset') expectReset();
    loadingJob = null;
    if (!fault)
        fault =
            reason +
            ' · Job interrupted.';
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
    let label = 'Controller error';
    if (Number.isInteger(e.lineNumber) && e.origin === jobName) {
        const physical = mapping[e.lineNumber];
        if (physical != null) label = 'Line ' + (physical + 1);
        else if (physical === null) label = 'Resume positioning';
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
        const close = () => socket.emit('close', host, () => interrupt('Disconnected'));
        if (spindleOn()) {
            cmd('gcode', 'M5');
            setTimeout(close, 300);
        } else close();
        return;
    }
    openMachine(false);
};
function openMachine(openUsb) {
    fault = notice = '';
    opening = true;
    render();
    socket.emit(
        'open',
        host,
        { machine: machineProfile.id, openUsb },
        async (err) => {
            opening = false;
            if (err?.usb) {
                if (await ask('Open the machine on USB (' + err.usb + ')? This resets the controller and can spin the spindle. ' +
                    'Confirm the VFD is off.')) openMachine(true);
                return;
            }
            if (err?.usbFault) {
                fault = err.message + '.';
                render();
                showRelay();
                return;
            }
            if (err) {
                fault = String(err.message || err) + ' · ' + machineProfile.connection.host + ':' +
                    machineProfile.connection.port + '. ' + (machineProfile.connection.hint || '');
                render();
                return;
            }
            connected = true;
            awaitingReset = lost = false;
            fault = '';
            sessionStorage.removeItem('astricut.active');
            sessionStorage.setItem('astricut.paired', '1');
            render();
            showRelay();
        },
    );
}
function showRelay() {
    if (!machineProfile || machineProfile.simulated) {
        relay = null;
        renderRelay();
        return;
    }
    socket.emit('relay:get', machineProfile.id, (info) => {
        const changed = relay?.stuck !== info?.stuck;
        relay = info;
        renderRelay();
        if (changed) render();
    });
}
function stuckAdvice() {
    return relay?.stuck && 'The controller is not answering on USB. If the machine is moving, use the emergency stop: Stop may not reach it. ' +
        'Otherwise switch off the VFD, then ' + (connected ? 'select Disconnect and Connect' : 'select Connect') +
        '. If that fails, unplug the USB cable, plug it back in and connect again. Home afterwards.';
}
function renderRelay() {
    $('relay').hidden = !relay;
    if (!relay) return;
    $('relay-state').textContent = 'USB ' + relay.device + ' · ' + (relay.stuck === 'write' ? 'Stuck: a write has waited ' + Math.round(relay.writePendingMs / 1000) + ' s'
        : relay.stuck ? 'Stuck: no reply for ' + Math.round(relay.pollUnansweredMs / 1000) + ' s'
        : relay.error ? 'Log fault: ' + relay.error
        : relay.dropped ? relay.dropped + ' log records lost'
        : relay.outdated ? 'Relay update ready. Release USB, then connect.' : 'Logging');
    $('relay-stop').disabled = connected;
    $('relay-stop').title = connected ? 'Disconnect first' : 'Lets another program use the machine';
}
setInterval(showRelay, 10000);
// Without status reports, find out soon whether the port is stuck.
setInterval(() => { if (connected && statusStale) showRelay(); }, 1000);
$('relay-logs').onclick = () => socket.emit('relay:logs', machineProfile.id);
$('relay-stop').onclick = async () => {
    if (!(await ask('Release USB? This can reset the controller and spin the spindle. Confirm the VFD is off.')) || connected) return;
    socket.emit('relay:stop', machineProfile.id, (err) => {
        if (err) fault = err + '.';
        render();
        showRelay();
    });
};
$('file').onchange = async (e) => {
    const f = e.target.files[0];
    // The browser reports no change when the same file is picked again, so forget this one.
    e.target.value = '';
    if (!f || loading || running()) return;
    if (f.size > 38_000_000) {
        $('job').textContent = 'File exceeds the 38 MB simulator job limit.';
        return;
    }
    loading = true;
    loadError = '';
    render();
    try {
        const selected = { name: f.name, text: await f.text() };
        await setFile(selected, true);
        sessionStorage.removeItem('astricut.finished');
        draw();
    } catch (err) {
        loadError = 'Could not load ' + f.name;
        log(loadError + ': ' + err.message);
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
          total.toLocaleString()
        : '';
    camera.progress(total ? done : 0);
    $('legend-done').hidden = !done;
    $('legend-todo').textContent = done ? 'Remaining' : 'Cut';
}
// The sender reports every line. Show the latest one at most 10 times a second.
let progressTimer;
socket.on('sender:status', (sender) => {
    if (sender?.name === jobName && sender.sent) sent = { sent: sender.sent, received: sender.received };
    // The sender rewinds when a job ends. Keep showing how far it got.
    if (file && sender?.name === jobName && (sender.received || !progress.done)) {
        const physical = mapping[Math.min(mapping.length, sender.received) - 1];
        if (physical != null) {
            acknowledged = physical;
            progressTimer ??= setTimeout(() => {
                progressTimer = undefined;
                if (acknowledged < 0) return; // another file or a new start
                showProgress({ total: source.length, received: acknowledged + 1 });
                render();
            }, 100);
        }
    }
});
$('run').onclick = () => {
    if ($('run').disabled) return;
    if (workflow === 'running' || spindleWait) return cmd('gcode:pause');
    if (workflow === 'paused') return cmd('gcode:resume');
    startSource(0, []);
};
$('line-resume').onclick = async () => {
    const index = selected, before = file, origin = JSON.stringify(status.wco), wcs = modal.wcs;
    if (linePlan().error || !(await ask('Resume at line ' + (index + 1) + ' in ' + wcs +
        '? Confirm the tool, work zero and clear travel above the approach point.'))) return;
    if (selected !== index || file !== before) return;
    resolved = resolveLine(source, index, modal.wcs, lookup);
    const plan = linePlan();
    if (plan.error || origin !== JSON.stringify(status.wco) || wcs !== modal.wcs) return;
    startSource(index, plan.lines);
};
function startSource(index, lead) {
    const origin = JSON.stringify(status.wco), wcs = modal.wcs;
    sent = answeredBefore = null;
    mapJob(index, lead.length);
    if (lead.length) sessionStorage.setItem('astricut.lineResume', JSON.stringify([file.name, index, lead.length]));
    else sessionStorage.removeItem('astricut.lineResume');
    acknowledged = -1;
    markLive(-1);
    notice = '';
    sessionStorage.removeItem('astricut.finished');
    showProgress();
    pending = null;
    const request = Symbol();
    const context = lead.length ? { resumeId: crypto.randomUUID() } : {};
    loadingJob = request;
    render();
    cmd('gcode:load', { name: jobName }, [...lead, ...source.slice(index)].join('\n'), context, (err) => {
        if (loadingJob !== request) return;
        loadingJob = null;
        render();
        if (err) {
            fault = String(err);
            render();
            return;
        }
        const sameSetup = origin === JSON.stringify(status.wco) && wcs === modal.wcs;
        if (!$('run').disabled && available() &&
            (!lead.length || (selected === index && !linePlan().error && sameSetup))) {
            if (lead.length) cmd('gcode:start', context);
            else cmd('gcode:start');
        }
    });
}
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
    if (p.stage === 'retract') {
        if (Math.abs(Number(pos?.z) - p.clearance) >= 0.01) return;
        if (p.units === 'G20') {
            p.stage = 'restore';
            note = 'Restoring controller units';
            cmd('gcode', ['G20', '$G']);
        } else {
            clearTimeout(timer);
            note = p.completed;
            probe = null;
        }
        return;
    }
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
    const clear = at('z', p.clearance) && !status.pinState?.P;
    if (p.stage === 'clearance' && clear && !overSetter) {
        p.stage = 'traverse';
        note = 'Moving to the BitSetter';
        cmd('gcode', 'G53 G0 X' + p.x + ' Y' + p.y);
    } else if (['clearance', 'traverse'].includes(p.stage) && clear && overSetter) {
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
// After contact: store the offset, or shift work Z for the new tool. Then retract at full speed.
function settle() {
    const p = pending, lines = [];
    let completed = 'Offset measured';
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
    } else {
        // New work zero T + D puts the new tip on the old plane.
        const target = p.trip + p.baseline,
            work = Number(status.mpos.z) - target;
        if (!Number.isFinite(work)) return;
        lines.push('G10 L20 P0 Z' + work.toFixed(3));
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
        completed = 'Work Z updated';
    }
    saveTool();
    probe = { stage: 'retract', clearance: p.clearance, units: p.units, completed };
    note = 'Retracting';
    cmd('gcode', [...lines, 'G53 G0 Z' + p.clearance]);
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
    // The server slows the machine down before it resets the controller, which keeps the position.
    // Homing has no position to keep.
    const immediate = homing;
    if (homing) homed = referenced = false;
    homing = false;
    loadingJob = probe = pending = null;
    clearTimeout(timer);
    releaseAll();
    fault = notice = note = '';
    spindleRequest++;
    spindleAsked = 0;
    waiting = false;
    sessionStorage.removeItem('astricut.active');
    sessionStorage.setItem('astricut.finished', 'Stopped');
    expectReset();
    cmd('reset', { immediate });
    render();
};
function expectReset() {
    awaitingReset = true;
    clearTimeout(resetTimer);
    // Without an answer, do not keep the controls waiting.
    resetTimer = setTimeout(() => {
        awaitingReset = false;
        render();
    }, 3000);
}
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
// Enter can open a prompt. Holding it must not also accept.
$('ask-yes').onkeydown = (e) => {
    if (e.repeat) e.preventDefault();
};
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
    homingSince = Date.now();
    if (spindleOn()) cmd('gcode', 'M5');
    spindleAsked = 0;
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
    if (!available() || showMachine) return;
    pending = null;
    notice = '';
    cmd('gcode', 'G10 L20 P0 ' + [...axes].map((a) => a + '0').join(' '));
    render();
}
// A typed work position: the machine stays still and the work zero moves instead.
async function askPosition(axis, mm) {
    await jogDone();
    if (!available() || showMachine || $('ask').open) return;
    const name = axis.toUpperCase();
    if (!(await ask('Set ' + name + ' in ' + modal.wcs + ' to ' + dim(mm) + ' ' + unit() + ' at the current position? Work position now: ' +
        name + ' ' + dim(status.wpos?.[axis]) + ' ' + unit())) || !available()) return;
    if (!['G20', 'G21'].includes(modal.units)) return;
    pending = null;
    notice = '';
    // The controller reads the number in its own units.
    cmd('gcode', 'G10 L20 P0 ' + name + (modal.units === 'G20' ? (mm / 25.4).toFixed(5) : mm.toFixed(3)));
    render();
}
for (const axis of AXES) {
    const field = $('w' + axis);
    let shown = '';
    field.onfocus = () => {
        if (field.readOnly) return field.blur();
        shown = field.value;
        field.select();
    };
    field.onblur = () => renderCoordinates();
    field.onkeydown = (e) => {
        if (e.key === 'Escape') field.blur();
        if (e.key !== 'Enter') return;
        // Otherwise the same key press would also reach the prompt.
        e.preventDefault();
        const text = field.value.trim();
        field.blur();
        if (!text || text === shown) return;
        if (NUMBER.test(text)) return askPosition(axis, Number(text) * factor());
        notice = axis.toUpperCase() + ' must be a number.';
        render();
    };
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
    if (showMachine) {
        notice = 'Machine coordinates cannot be zeroed. Choose a work system.';
        return render();
    }
    const names = axes === 'XYZ' ? 'all axes' : axes;
    const now = [...axes].map((a) => a + ' ' + dim(status.wpos?.[a.toLowerCase()])).join('  ');
    if (await ask('Zero ' + names + ' in ' + modal.wcs + ' at the current position? Work position now: ' + now + ' ' + unit()))
        zero(axes);
}
$('wcs').onchange = () => {
    if (available()) {
        showMachine = $('wcs').value === 'Machine';
        pending = null;
        notice = '';
        $('goto-note').textContent = '';
        if (!showMachine) cmd('gcode', $('wcs').value);
        renderCoordinates();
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
// Without a reference the travel limits are unknown.
const limited = () => referenced;
function sendJog(vector, target, line, isHeld) {
    pending = null;
    fault = notice = '';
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
// Go To: a typed position in the selected system, sent in machine coordinates like a held jog.
for (const axis of AXES) {
    const id = 'goto-' + axis;
    $(id).oninput = () => {
        const text = $(id).value.trim();
        drafts[id] = NUMBER.test(text) ? Number(text) * factor() : NaN;
        $('goto-note').textContent = '';
    };
}
// `wanted` holds positions in the selected system, in mm. An axis left out stays where it is.
// Returns the moves and the full target, or the reason there are none.
function planGoTo(wanted) {
    if (jogging) return 'wait until the machine stops.';
    if (lost || machine === 'Alarm') return 'home first. The controller does not know its position.';
    if (!canJog()) return statusStale ? 'no status from the controller.' : 'the machine is busy.';
    const from = position(), target = {};
    for (const [axis, value] of Object.entries(wanted)) {
        const name = axis.toUpperCase(), zero = zeroOf(axis);
        if (!Number.isFinite(value)) return name + ' must be a number.';
        if (!Number.isFinite(zero) || !Number.isFinite(from[axis])) return 'no position yet.';
        const [low, high] = machineProfile.travel[axis];
        // A position read off the screen is rounded, so allow for that at the limits.
        if (limited() && (value + zero < low - 0.005 || value + zero > high + 0.005))
            return name + ' must be between ' + dim(low - zero) + ' and ' + dim(high - zero) + ' ' + unit() + '.';
        target[axis] = limited() ? Math.min(high, Math.max(low, value + zero)) : value + zero;
    }
    const moves = goToMoves(from, target).map(({ target, vector }) => ({ target, vector, feed: feedFor(vector) }));
    if (moves.some(({ feed }) => !feed)) return notice;
    if (!moves.length) return 'already there.';
    if (probeContact && moves.some(({ vector }) => vector.z < 0)) return 'probe contact. Raise Z first.';
    return { moves, full: AXES.map((axis) =>
        axis.toUpperCase() + ' ' + dim((target[axis] ?? from[axis]) - zeroOf(axis))).join('   ') + ' ' + unit() };
}
async function goTo(wanted) {
    const refuse = (text) => ($('goto-note').textContent = text[0].toUpperCase() + text.slice(1));
    $('goto-note').textContent = '';
    if (!Object.keys(wanted).length) return refuse('enter X, Y or Z. A blank axis stays where it is.');
    let plan = planGoTo(wanted);
    if (!plan.moves) return refuse(plan);
    if (!(await ask('Go to this position in ' + (showMachine ? 'machine coordinates' : modal.wcs) + '?\n' + plan.full +
        (limited() ? '' : '\nNot homed since connecting, so travel limits are not checked.')))) return;
    plan = planGoTo(wanted);
    if (!plan.moves) return refuse(plan);
    for (const { target, vector, feed } of plan.moves)
        sendJog(vector, target, '$J=G53 G90 G21 ' + words(target) + ' F' + feed, false);
    jogging.goTo = true;
    render();
}
$('goto').onsubmit = (e) => {
    e.preventDefault();
    if (jogging?.goTo) return cancel();
    goTo(Object.fromEntries(AXES.filter((axis) => $('goto-' + axis).value.trim())
        .map((axis) => [axis, drafts['goto-' + axis]])));
};
$('go-xy').onclick = () => goTo({ x: 0, y: 0 });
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
// The controller ran the jog as an ordinary move, so the server stops it like Stop does.
socket.on('jog:reset', expectReset);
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
            const question = kind === 'update'
                ? 'Move to the BitSetter and update Z zero in ' + modal.wcs +
                    '? Confirm the new tool is fitted, the spindle is off and the path is clear.' +
                    (fresh() ? '' : '\nThe offset was not measured after the last Z zero. It is ' +
                        dim(tool.value) + ' ' + unit() + '.')
                : 'Move to the BitSetter and measure this tool? Z zero does not change. ' +
                    'Confirm the spindle is off and the path is clear.';
            if (!(await ask(question))) return;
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
            notice = '';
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
// Overrides. Grbl takes 10 to 200% for feed and spindle, and three values for rapid.
const PRESETS = {
    feedOverride: [10, 25, 50, 75, 100, 125, 150, 175, 200],
    rapidOverride: [25, 50, 100],
    spindleOverride: [10, 25, 50, 75, 100, 125, 150, 175, 200],
};
const OVERRIDE_NAMES = Object.keys(PRESETS);
socket.on('override:result', (type, confirmed) => {
    $(type + '-unconfirmed').hidden = confirmed;
});
// Outside an edit the field always shows the controller's last reading.
function showOverride(name) {
    const field = document.querySelector('[data-override="' + name + '"]');
    const percent = status.ov?.[OVERRIDE_NAMES.indexOf(name)];
    if (document.activeElement !== field)
        field.value = connected && !statusStale && Number.isFinite(percent) ? percent + '%' : '';
}
function setOverride(name, value) {
    const percent = name === 'rapidOverride'
        ? PRESETS[name].reduce((a, b) => (Math.abs(b - value) < Math.abs(a - value) ? b : a))
        : Math.round(Math.max(10, Math.min(200, value)));
    cmd(name, percent);
    showOverride(name);
}
for (const [name, presets] of Object.entries(PRESETS)) {
    const field = document.querySelector('[data-override="' + name + '"]');
    const menu = document.querySelector('[data-presets="' + name + '"]');
    let edited = false;
    field.oninput = () => { edited = true; };
    field.onfocus = () => {
        edited = false;
        field.select();
    };
    field.onkeydown = (e) => {
        if (e.key === 'Escape') edited = false;
        if (e.key === 'Enter' || e.key === 'Escape') field.blur();
    };
    field.onblur = () => {
        const text = field.value.trim().replace(/\s*%$/, '');
        if (!field.disabled && edited && NUMBER.test(text)) setOverride(name, Number(text));
        else showOverride(name);
    };
    menu.replaceChildren(...presets.map((n) => new Option(n + '%', n)));
    // Nothing selected, so choosing any preset counts as a change.
    menu.selectedIndex = -1;
    menu.onchange = () => {
        if (!menu.disabled) setOverride(name, Number(menu.value));
        menu.selectedIndex = -1;
        menu.blur();
    };
}
socket.on('command:refused', (verb, reason) => {
    if (verb === 'gcode:load') loadingJob = null;
    if (probe || pending || homing) invalidateSetup('Command refused');
    notice = reason || 'Command refused: ' + verb;
    jogging = null;
    leave();
    render();
});
$('clear').onclick = () => {
    $('log').textContent = logged = '';
};
const typing = (target) =>
    target.closest?.('input, select, textarea, #program-lines, [contenteditable]');
// Opening Settings moves the focus into it. Only the jog mode and speed keys work there.
const inSettings = (target, action) => target.closest?.('#settings') && !/^jog-(mode|speed)/.test(action);
window.addEventListener('keydown', (e) => {
    // Shift counts only together with Ctrl or Alt: + is Shift and = on many keyboards.
    const chord = e.ctrlKey || e.altKey;
    const key = (e.ctrlKey ? 'Ctrl+' : '') + (chord && e.shiftKey ? 'Shift+' : '') + (e.altKey ? 'Alt+' : '') +
        (e.key.length === 1 ? e.key.toLowerCase() : e.key);
    const action = config.bindings[key];
    if (!action || e.metaKey) return;
    // Space stops whatever is running, wherever the focus is. Only the MDI field needs its spaces.
    if (action === 'pause' && (workflow === 'running' || spindleWait || jogging || spindleOn()) && e.target !== $('command')) {
        e.preventDefault();
        if (!e.repeat) pause();
        return;
    }
    if ($('ask').open || (typing(e.target) && !chord) || inSettings(e.target, action)) return;
    e.preventDefault();
    if (e.repeat) return;
    const [verb, name, way] = action.split('-');
    if (verb === 'pause') pause();
    else if (verb === 'spindle') setSpindle(!spindleOn());
    else if (verb === 'home') jogDone().then(() => $('home').onclick());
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
    .then(async (stored) => {
        await setFile(stored);
        const saved = JSON.parse(sessionStorage.getItem('astricut.lineResume') || 'null');
        if (saved && stored?.name === saved[0] && Number.isInteger(saved[1]) &&
            saved[1] >= 0 && saved[1] < source.length && Number.isInteger(saved[2]) && saved[2] > 0 && saved[2] < 32)
            mapJob(saved[1], saved[2]);
        draw();
    })
    .catch((err) => {
        loadError = 'Could not restore the program';
        log(loadError + ': ' + err.message);
    })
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
