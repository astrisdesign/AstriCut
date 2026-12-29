import net from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const profile = [ './config/machines/simulator.json', '../config/machines/simulator.json' ]
    .map((name) => fileURLToPath(new URL(name, import.meta.url)))
    .flatMap((file) => { try { return [JSON.parse(readFileSync(file, 'utf8'))]; } catch { return []; } })[0];
const settings = { $10: 255, $30: 24000, $31: 0, ...profile.controllerSettings };

// Each connection has its own receive queue. Motion completes after its ack.
export function simulator({
    port = Number(process.env.ASTRICUT_SIM_PORT) || 9236,
    delay = 12,
    motion = 120,
    split = false,
    fault = '',
    at = 3,
    record = true,
    homing = 120,
    locked = false,
    sensor = { trip: -103.5, x: profile.bitSetter.x, y: profile.bitSetter.y },
} = {}) {
    const trace = {
        bytes: [],
        lines: [],
        realtime: [],
        acked: [],
        maxBytes: 0,
        states: [],
        lastMoveAck: 0,
        idleAfterMotion: 0,
    };
    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        let line = '',
            pending = [],
            count = 0,
            bytes = 0,
            mode = locked ? 'Alarm' : 'Idle',
            finish = 0;
        // Jogs take their real duration and can be cancelled part way.
        let jogs = [],
            slowing = 0,
            homingQuery = false,
            spindle = 0,
            rpm = 0,
            spindleHeld = false;
        const position = { X: 0, Y: 0, Z: 0 };
        const offsets = Array.from({ length: 6 }, () => ({ X: 0, Y: 0, Z: 0 }));
        trace.offsets = offsets;
        let workspace = 0,
            homed = false,
            pin = false;
        const overrides = [100, 100, 100];
        let target = { ...position },
            units = 1,
            relative = false;
        let powered = true, pendant = false;
        let output = Promise.resolve();
        const reply = (value) => {
            if (!powered) return;
            output = output.then(async () => {
                if (socket.destroyed) return;
                if (split) {
                    socket.write(value.slice(0, 2));
                    await new Promise((r) => setTimeout(r, 2));
                    if (!socket.destroyed)
                        socket.write(value.slice(2) + '\r\n');
                } else socket.write(value + '\r\n');
            });
        };
        const banner = () => reply("Grbl 1.1h ['$' for help]");
        const moveJogs = () => {
            const now = Date.now();
            while (jogs.length && jogs[0].end <= now) Object.assign(position, jogs.shift().to);
            if (jogs.length) {
                const { from, to, start, end } = jogs[0];
                const part = Math.max(0, (now - start) / (end - start));
                for (const axis of ['X', 'Y', 'Z']) position[axis] = from[axis] + (to[axis] - from[axis]) * part;
            } else if (mode === 'Jog' && now >= slowing) mode = 'Idle';
            if (position.Z > sensor.trip) pin = false;
        };
        const status = () => {
            if (mode === 'Jog') moveJogs();
            if (
                mode === 'Run' &&
                !pending.length &&
                Date.now() >= finish
            ) {
                mode = 'Idle';
                Object.assign(position, target);
                trace.idleAfterMotion = Date.now();
            }
            if (record) trace.states.push(mode);
            const xyz = Object.values(position)
                .map((v) => v.toFixed(3))
                .join(',');
            reply(
                '<' +
                    mode +
                    '|MPos:' +
                    xyz +
                    '|FS:0,' + (spindleHeld ? 0 : spindle) + '|WCO:' +
                    Object.values(offsets[workspace]).join(',') +
                    '|Ov:' +
                    overrides.join(',') +
                    ((pin || sensor.contact || pendant) ? '|Pn:' + (pin || sensor.contact ? 'P' : '') + (pendant ? 'H' : '') : '') +
                    '>',
            );
        };
        banner();
        if (locked) reply("[MSG:'$H'|'$X' to unlock]");
        const timer = setInterval(() => {
            if (mode === 'Home' && Date.now() >= finish) {
                // Grbl acknowledges homing, then answers a waiting status query.
                mode = 'Idle';
                Object.assign(position, target);
                reply('ok');
                if (homingQuery) status();
                homingQuery = false;
            }
            if (!powered || mode === 'Home' || mode.startsWith('Hold') || !pending.length) return;
            const cmd = pending.shift();
            bytes -= cmd.length + 1;
            if (/\bG20\b/i.test(cmd)) units = 25.4;
            if (!cmd.startsWith('$J') && /\bG21\b/i.test(cmd)) units = 1;
            if (/\bG90\b/i.test(cmd)) relative = false;
            if (/\bG91\b/i.test(cmd) && !cmd.startsWith('$J')) relative = true;
            const selected = /\bG5([4-9])\b/.exec(cmd);
            if (selected) workspace = Number(selected[1]) - 4;
            if (cmd === '$H') {
                target = { X: -1.5, Y: -1.5, Z: -1.5 };
                pin = false;
                homed = true;
                mode = 'Home';
                finish = Date.now() + homing;
                if (record) {
                    trace.states.push(mode);
                    trace.acked.push(cmd);
                }
                return;
            }
            if (cmd === '$X' && mode === 'Alarm') mode = 'Idle';
            if (mode === 'Alarm' && (!cmd.startsWith('$') || cmd.startsWith('$J'))) return reply('error:9');
            if (/\bS\d/.test(cmd)) rpm = Number(/\bS(\d+)/.exec(cmd)[1]);
            if (/\bM3\b/.test(cmd)) spindle = rpm;
            if (/\bM5\b/.test(cmd)) spindle = 0;
            if (/^\$J=/.test(cmd)) {
                if (!['Idle', 'Jog'].includes(mode)) return reply('error:8');
                count++;
                moveJogs();
                const from = jogs.length ? { ...jogs.at(-1).to } : { ...position };
                const to = { ...from };
                const inch = /G20/.test(cmd) ? 25.4 : 1;
                for (const [, axis, value] of cmd.matchAll(/([XYZ])([-+]?[\d.]+)/g))
                    to[axis] = Number(value) * inch + (/G91/.test(cmd) ? from[axis] : /G53/.test(cmd) ? 0 : offsets[workspace][axis]);
                const delta = ['X', 'Y', 'Z'].map((axis) => Math.abs(to[axis] - from[axis]));
                const distance = Math.hypot(...delta);
                let feed = Number(/F([\d.]+)/.exec(cmd)?.[1]) * inch;
                if (!feed) return reply('error:22');
                delta.forEach((d, i) => { if (d) feed = Math.min(feed, (settings['$11' + i] * distance) / d); });
                // A jog that arrives while another is being cancelled is flushed with it.
                if (Date.now() < slowing) return reply('ok');
                const start = Math.max(Date.now(), jogs.at(-1)?.end || 0);
                if (distance) jogs.push({ from, to, start, end: start + (distance / feed) * 60000, feed });
                target = { ...to };
                if (jogs.length) mode = 'Jog';
                if (record) trace.acked.push(cmd);
                return reply('ok');
            }
            if (/^G10 L20 P0 /.test(cmd)) {
                for (const [, axis, value] of cmd.matchAll(
                    /([XYZ])([-+\d.]+)/g,
                ))
                    offsets[workspace][axis] =
                        position[axis] - Number(value) * units;
            }
            if (/G38\.2/.test(cmd)) {
                // The slow pass can independently miss the synthetic contact plane.
                const trip = /F200\b/.test(cmd) ? sensor.slowTrip ?? sensor.trip : sensor.trip;
                const end =
                    Number(cmd.match(/Z([-+\d.]+)/)?.[1]) +
                    (relative ? position.Z : offsets[workspace].Z);
                const distanceFromSetter = Math.hypot(
                    position.X - (sensor.x ?? -1.5),
                    position.Y - (sensor.y ?? -1.5),
                );
                if (!homed || pin || position.Z <= trip || end > trip ||
                    distanceFromSetter > (sensor.radius ?? 1)) {
                    mode = 'Alarm';
                    reply(pin ? 'ALARM:4' : 'ALARM:5');
                    status();
                    return;
                }
                position.Z = target.Z = trip - 0.04;
                pin = true;
                reply(
                    '[PRB:' +
                        position.X +
                        ',' +
                        position.Y +
                        ',' +
                        trip +
                        ':1]',
                );
                status();
            }
            if (/^(?:G53 )?G0?1?\s+[XYZ]/i.test(cmd)) {
                count++;
                if (count === at && fault) {
                    if (fault === 'drop') return socket.destroy();
                    if (fault === 'power') {
                        powered = false;
                        setTimeout(() => {
                            if (socket.destroyed) return;
                            pending = []; bytes = 0; line = '';
                            mode = 'Idle'; homed = false; pin = false;
                            units = 1; relative = false; target = { ...position };
                            powered = true;
                            banner();
                        }, 2600);
                        return;
                    }
                    if (fault === 'pendant') {
                        mode = 'Hold:0';
                        pendant = true;
                        reply('ok');
                        status();
                        pendant = false;
                        return;
                    }
                    mode = fault === 'alarm' ? 'Alarm' : 'Idle';
                    reply(fault === 'alarm' ? 'ALARM:1' : 'error:20');
                    return;
                }
                for (const [, axis, value] of cmd
                    .toUpperCase()
                    .matchAll(/([XYZ])([-+]?[\d.]+)/g)) {
                    target[axis] =
                        (relative ? target[axis] : 0) +
                        Number(value) * units +
                        (relative
                            ? 0
                            : cmd.startsWith('G53 ') ? 0 : offsets[workspace][axis]);
                }
                if (target.Z > sensor.trip) pin = false;
                trace.lastMoveAck = Date.now();
                mode = 'Run';
                finish = Date.now() + motion;
            }
            if (cmd === '$I') {
                reply('[VER:1.1h.20240825:AstriCut simulator]');
                reply('[OPT:V,15,128]');
            }
            if (cmd === '$G')
                reply(
                    '[GC:G0 G' +
                        (54 + workspace) +
                        ' G17 ' +
                        (units === 1 ? 'G21' : 'G20') +
                        ' ' +
                        (relative ? 'G91' : 'G90') +
                        ' G94 ' + (spindle ? 'M3' : 'M5') + ' M9 T0 F0 S' + rpm + ']',
                );
            if (cmd === '$$') {
                for (const [name, value] of Object.entries(settings)) reply(name + '=' + value);
            }
            if (record) trace.acked.push(cmd);
            reply('ok');
        }, delay);
        socket.on('data', (chunk) => {
            if (record) trace.bytes.push(...chunk);
            if (!powered) return;
            for (const b of chunk) {
                if ([63, 33, 126, 24, 133].includes(b) || b >= 128) {
                    if (record) trace.realtime.push(b);
                    if (b === 63) {
                        if (mode === 'Home') homingQuery = true;
                        else status();
                    }
                    const realtime = {
                        144: [0, 100],
                        145: [0, 10],
                        146: [0, -10],
                        147: [0, 1],
                        148: [0, -1],
                        149: [1, 100],
                        150: [1, 50],
                        151: [1, 25],
                        153: [2, 100],
                        154: [2, 10],
                        155: [2, -10],
                        156: [2, 1],
                        157: [2, -1],
                    };
                    if (realtime[b]) {
                        const [axis, n] = realtime[b];
                        overrides[axis] =
                            axis === 1 || n === 100 ? n : overrides[axis] + n;
                        status();
                    }
                    if (b === 33) {
                        if (mode === 'Jog') {
                            moveJogs();
                            jogs = [];
                            target = { ...position };
                        } else if (['Idle', 'Run'].includes(mode)) mode = 'Hold:0';
                        status();
                    }
                    // Stops the spindle in a hold, and starts it again.
                    if (b === 158 && mode === 'Hold:0' && spindle) spindleHeld = !spindleHeld;
                    if (b === 126 && mode === 'Hold:0') {
                        spindleHeld = false;
                        mode = pending.length ? 'Run' : 'Idle';
                        status();
                    }
                    if (b === 133) {
                        // Like Grbl: ignored unless a jog is moving, even with one in the
                        // receive buffer. The jog then slows down at $120-$122.
                        if (mode === 'Jog') moveJogs();
                        if (mode === 'Jog' && jogs.length) {
                            slowing = Date.now() + (jogs[0].feed / 60 / 500) * 1000;
                            jogs = [];
                            target = { ...position };
                        }
                    }
                    if (b === 24) {
                        // Only a reset at rest keeps the position.
                        const moving = ['Home', 'Run', 'Jog'].includes(mode);
                        if (mode === 'Home') reply('ALARM:6');
                        else if (moving) reply('ALARM:3');
                        if (mode === 'Jog') moveJogs();
                        pending = [];
                        jogs = [];
                        homingQuery = false;
                        bytes = 0;
                        if (moving) homed = false;
                        mode = moving || mode === 'Alarm' ? 'Alarm' : 'Idle';
                        spindle = rpm = 0;
                        spindleHeld = false;
                        relative = false;
                        units = 1;
                        workspace = 0;
                        overrides.fill(100);
                        pin = false;
                        target = { ...position };
                        banner();
                        if (mode === 'Alarm') reply("[MSG:'$H'|'$X' to unlock]");
                    }
                } else if (b === 10 || b === 13) {
                    if (!line) continue;
                    if (record) trace.lines.push(line);
                    bytes += line.length + 1;
                    trace.maxBytes = Math.max(bytes, trace.maxBytes);
                    pending.push(line);
                    line = '';
                } else line += String.fromCharCode(b);
            }
        });
        socket.on('error', () => {});
        socket.on('close', () => {
            clearInterval(timer);
            sockets.delete(socket);
        });
    });
    server.listen(port, '127.0.0.1');
    return {
        server,
        trace,
        close() {
            for (const socket of sockets) socket.destroy();
            return new Promise((r) => server.close(r));
        },
    };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const sim = simulator({
        fault: process.argv
            .slice(2)
            .find((arg) => ['error', 'alarm', 'drop'].includes(arg)),
        record: false,
        split: process.argv.includes('--split'),
    });
    sim.server.once('listening', () =>
        console.log('Grbl simulator on 127.0.0.1:' + sim.server.address().port),
    );
}
