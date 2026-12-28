import net from 'node:net';
import { pathToFileURL } from 'node:url';

// Each connection has its own receive queue. Motion completes after its ack.
export function simulator({
    port = 9236,
    delay = 12,
    motion = 120,
    split = false,
    fault = '',
    at = 3,
    record = true,
    sensor = { trip: -103.5 },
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
            mode = 'Idle',
            finish = 0;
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
        const status = () => {
            if (
                ['Home', 'Run'].includes(mode) &&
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
                    '|FS:0,0|WCO:' +
                    Object.values(offsets[workspace]).join(',') +
                    '|Ov:' +
                    overrides.join(',') +
                    ((pin || sensor.contact || pendant) ? '|Pn:' + (pin || sensor.contact ? 'P' : '') + (pendant ? 'H' : '') : '') +
                    '>',
            );
        };
        banner();
        const timer = setInterval(() => {
            if (!powered || mode.startsWith('Hold') || !pending.length) return;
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
                finish = Date.now() + motion;
                status();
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
            if (/^(?:G53 )?G0?1?\s+[XYZ]|^\$J=/i.test(cmd)) {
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
                        (relative || cmd.startsWith('$J') ? target[axis] : 0) +
                        Number(value) * (cmd.startsWith('$J') ? 1 : units) +
                        (relative || cmd.startsWith('$J')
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
                        ' G94 M5 M9 T0 F0 S0]',
                );
            if (cmd === '$$') {
                reply('$10=1');
                reply('$13=0');
                reply('$22=1');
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
                    if (b === 63) status();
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
                        mode = 'Hold:0';
                        status();
                    }
                    if (b === 126) {
                        mode = pending.length ? 'Run' : 'Idle';
                        status();
                    }
                    if (b === 133) {
                        pending = pending.filter((queued) => {
                            if (!queued.startsWith('$J=')) return true;
                            bytes -= queued.length + 1;
                            reply('ok');
                            return false;
                        });
                        target = { ...position };
                        mode = 'Idle';
                        status();
                    }
                    if (b === 24) {
                        pending = [];
                        bytes = 0;
                        mode = 'Idle';
                        homed = false;
                        relative = false;
                        units = 1;
                        workspace = 0;
                        overrides.fill(100);
                        pin = false;
                        target = { ...position };
                        banner();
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
        console.log('Grbl simulator on 127.0.0.1:9236'),
    );
}
