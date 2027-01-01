// The Shapeoko 5 Pro emulator (grblsim.js) as AstriCut starts it: in the app's simulator
// mode, in development and in the acceptance cases, which add a trace and faults.
import { pathToFileURL } from 'node:url';
import grblsim from './grblsim.js';

const axes = (p) => ({ X: p.x, Y: p.y, Z: p.z });

// `sensor` replaces the measured BitSetter with { trip, x, y, radius, slowTrip, contact },
// read again on every use, so a case can change it while the machine runs.
export async function simulator({
    port = Number(process.env.ASTRICUT_SIM_PORT) || 9236,
    speed = Number(process.env.ASTRICUT_SIM_SPEED) || 1,
    jogSpeed = 1,
    split = false,
    fault = '',
    at = 3,
    record = true,
    locked = false,
    sensor,
} = {}) {
    let moves = 0;
    const sim = grblsim.createSim({
        speed, jogSpeed, split, locked, quiet: true,
        coalesceFeed: fault === 'coalesce-feed',
        // Nothing but the BitSetter closes the probe circuit.
        stockZ: -Infinity,
        onLine(line) {
            if (!fault || !/^(?:G53 )?G0?1?\s*[XYZ]/i.test(line) || ++moves !== at) return undefined;
            if (fault === 'error') return 'error:20';
            if (fault === 'pendant') {
                // The move is accepted before the button is pressed.
                setTimeout(() => sim.pendantHold());
                return undefined;
            }
            if (fault === 'alarm') sim.alarm(1, 'injected');
            if (fault === 'drop') sim.disconnect();
            if (fault === 'power') sim.powerCut(2600);
            return null;
        },
    });
    if (sensor) Object.defineProperties(sim.options, {
        sensor: { get: () => [sensor.x, sensor.y] },
        sensorRadius: { get: () => sensor.radius ?? 1 },
        contact: { get: () => !!sensor.contact },
        // The slow pass can miss a switch that the fast pass found.
        refTripZ: { get: () => (sim.machine.cur?.probe && sim.machine.cur.feed < 400 && sensor.slowTrip) || sensor.trip },
    });
    const trace = {
        bytes: [], lines: [], realtime: [], acked: [], states: [],
        maxBytes: 0, lastMoveAck: 0, idleAfterMotion: 0, offsets: [], overrides: {},
    };
    if (record) {
        const offsets = () => (trace.offsets = Object.values(sim.machine.wcs).map(axes));
        offsets();
        sim.on('bytes', (data) => trace.bytes.push(...data));
        sim.on('realtime', (b) => trace.realtime.push(b));
        sim.on('line', (line, waiting) => {
            if (line) trace.lines.push(line);
            trace.maxBytes = Math.max(trace.maxBytes, waiting);
        });
        sim.on('ack', (line) => {
            trace.acked.push(line);
            offsets();
            if (/^(?:G53 )?G0?1?\s*[XYZ]/i.test(line)) trace.lastMoveAck = Date.now();
        });
        sim.on('tx', (line) => {
            const state = /^<([^|>]+)/.exec(line)?.[1];
            if (!state) return;
            const ov = /\|Ov:(\d+),(\d+),(\d+)/.exec(line);
            if (ov) trace.overrides = { feed: +ov[1], rapid: +ov[2], spindle: +ov[3] };
            if (state === 'Idle' && trace.states.at(-1) === 'Run') trace.idleAfterMotion = Date.now();
            trace.states.push(state);
        });
    }
    return {
        port: await sim.listen(port), trace, close: sim.close,
        // The work zero comes with every tenth status report. Make the next one nine reports away.
        delayWorkZero: () => { sim.machine.wcoIn = 9; },
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    const sim = await simulator({
        fault: args.find((arg) => ['error', 'alarm', 'drop', 'power', 'pendant'].includes(arg)),
        split: args.includes('--split'),
        record: false,
    });
    console.log('Shapeoko 5 Pro simulator on 127.0.0.1:' + sim.port);
}
