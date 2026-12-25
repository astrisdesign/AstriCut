import { io } from 'socket.io-client';
import { drawPreview } from './preview.js';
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
let file;
let loading = true;
const cmd = (verb, ...args) => socket.emit('command', host, verb, ...args);
const running = () => workflow !== 'idle' || waiting;
function render() {
    $('machine').textContent = connected
        ? fault
            ? 'Fault'
            : machine || 'Synchronizing'
        : 'Disconnected';
    $('connect').textContent = connected ? 'Disconnect' : 'Connect';
    $('connect').disabled = !socket.connected || (running() && connected);
    $('start').disabled =
        loading ||
        !file ||
        !connected ||
        machine !== 'Idle' ||
        running() ||
        !!fault;
    $('hold').disabled = !connected || workflow !== 'running';
    $('resume').disabled = !connected || workflow !== 'paused' || !!fault;
    $('command').disabled = $('send').disabled =
        !connected || running() || !!fault;
    $('zero').disabled = $('send').disabled;
    $('file').disabled = loading || running();
    $('job').textContent =
        fault ||
        (running()
            ? 'Job ' + (waiting ? 'awaiting controller Idle' : workflow)
            : sessionStorage.getItem('astricut.finished') ||
              (!connected
                  ? 'Connect to the simulator to start a job.'
                  : file
                    ? 'Ready'
                    : 'Load a file to start.'));
}
function draw() {
    if (!file) return;
    $('name').textContent = file.name;
    $('preview').replaceChildren();
    drawPreview(
        file.text,
        ({ points, bounds: [x, y, r, b], units }) => {
            $('units').textContent = units;
            const path = document.createElementNS(
                'http://www.w3.org/2000/svg',
                'polyline',
            );
            const pad = Math.max(r - x, b - y, 1) * 0.06;
            $('preview').setAttribute(
                'viewBox',
                [x - pad, y - pad, r - x + 2 * pad, b - y + 2 * pad].join(' '),
            );
            path.setAttribute('points', points.join(' '));
            for (const [k, v] of Object.entries({
                stroke: '#e8ad84',
                fill: 'none',
                'stroke-width': 2,
                'vector-effect': 'non-scaling-stroke',
            }))
                path.setAttribute(k, v);
            $('bounds').textContent =
                (r - x).toFixed(2) + ' × ' + (b - y).toFixed(2) + ' mm';
            $('preview').replaceChildren(path);
            $('empty').hidden = true;
        },
        (message) => {
            $('preview').replaceChildren();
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
    const pos = state?.status?.mpos;
    if (pos)
        $('position').textContent = ['x', 'y', 'z']
            .map(
                (axis) =>
                    axis.toUpperCase() +
                    ' ' +
                    Number(pos[axis] || 0).toFixed(3),
            )
            .join('  ');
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
    if (/^ALARM:/i.test(line)) {
        fault = line + ' · Buffered moves may still run.';
        render();
    }
});
socket.on('job:fault', (reason) => {
    if (!fault)
        fault = reason + ' · Job interrupted. Buffered moves may still run.';
    render();
});
socket.on('error', (e) => {
    let label = 'Controller error';
    if (Number.isInteger(e.lineNumber) && e.origin === file?.name) {
        // Sender indexes nonempty lines. Display the operator's source line.
        let index = -1;
        const physical = file.text.split(/\r?\n/).findIndex(line => line.trim() && ++index === e.lineNumber);
        if (physical >= 0) label = 'Line ' + (physical + 1);
    }
    fault = label + ': ' + e.line + ' · ' + e.description + ' · Buffered moves may still run.';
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
        file = selected;
        sessionStorage.removeItem('astricut.finished');
        draw();
    } catch (err) {
        log('Could not save the selected program: ' + err.message);
    } finally {
        loading = false;
        render();
    }
};
$('start').onclick = () => {
    if ($('start').disabled) return;
    sessionStorage.removeItem('astricut.finished');
    cmd('gcode:load', { name: file.name }, file.text, {}, (err) => {
        if (err) {
            fault = String(err);
            render();
            return;
        }
        cmd('gcode:start');
    });
};
$('hold').onclick = () => cmd('gcode:pause');
$('resume').onclick = () => cmd('gcode:resume');
$('mdi').onsubmit = (e) => {
    e.preventDefault();
    if (!$('send').disabled && $('command').value.trim()) {
        cmd('gcode', $('command').value.trim());
        $('command').value = '';
    }
};
$('zero').onclick = () => {
    if (!$('zero').disabled) cmd('gcode', 'G10 L20 P1 X0 Y0');
};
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
        !arrows[e.key] ||
        e.repeat ||
        jogging ||
        !connected ||
        running() ||
        fault ||
        e.target.tagName === 'INPUT'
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
        file = stored;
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
