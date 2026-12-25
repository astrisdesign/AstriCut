// Use the installed Windows server bundle as the reference. All settings live in
// a temporary home. Neither side enumerates COM devices or launches a GUI.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import { io } from 'socket.io-client';
import { simulator } from './grbl.mjs';
const installed = process.argv.includes('--installed');
const dir = await mkdtemp(path.join(os.tmpdir(), 'astricut-reference-'));
const port = installed ? 9237 : 9236,
    apiPort = 8116;
const sim = simulator({ port, delay: 18 });
await once(sim.server, 'listening');
const url = 'http://127.0.0.1:' + apiPort,
    host = '127.0.0.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const home = {
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    XDG_CONFIG_HOME: dir,
};
let child, socket;
try {
    const args = [
        '-H',
        host,
        '-p',
        String(apiPort),
        '-c',
        path.join(dir, 'bench.rc'),
    ];
    if (installed) {
        const root = path.join(process.env.ProgramFiles, 'gSender');
        // The installed CLI imports Electron's app namespace even in Node mode.
        // Only its profile path is needed by the headless server.
        const modules = path.join(dir, 'modules');
        await mkdir(path.join(modules, 'electron'), { recursive: true });
        await writeFile(
            path.join(modules, 'electron', 'index.js'),
            'exports.app={getPath:()=>process.env.APPDATA};',
        );
        const boot = path.join(dir, 'baseline.cjs');
        await writeFile(
            boot,
            'require(' +
                JSON.stringify(
                    path.join(root, 'resources', 'app.asar', 'server-cli.js'),
                ) +
                ')().catch(e=>{console.error(e);process.exit(1)})',
        );
        child = spawn(path.join(root, 'gSender.exe'), [boot, ...args], {
            cwd: dir,
            env: {
                ...process.env,
                ...home,
                NODE_PATH: modules,
                ELECTRON_RUN_AS_NODE: '1',
            },
            stdio: 'pipe',
        });
    } else
        child = spawn(process.execPath, ['bin/gsender', ...args], {
            env: { ...process.env, ...home, NODE_ENV: 'development' },
            stdio: 'pipe',
        });
    let log = '';
    for (const stream of [child.stdout, child.stderr])
        stream.on('data', (b) => (log = (log + b).slice(-5000)));
    const end = Date.now() + 15000;
    while (true) {
        if (child.exitCode !== null || Date.now() > end)
            throw Error('Server startup: ' + log);
        try {
            if ((await fetch(url + '/socket.io/?EIO=4&transport=polling')).ok)
                break;
        } catch {}
        await sleep(50);
    }
    socket = io(url, { transports: ['websocket'], reconnection: false });
    const timeout = (promise, ms = 10000) =>
        Promise.race([
            promise,
            sleep(ms).then(() => {
                throw Error('Timed out waiting for controller');
            }),
        ]);
    await timeout(once(socket, 'connect'));
    let machine = '',
        running = false,
        done = false;
    socket.on('controller:state', (_, s) => (machine = s.status?.activeState));
    socket.on('workflow:state', (s) => {
        if (s === 'running') running = true;
        if (running && s === 'idle') done = true;
    });
    await timeout(
        new Promise((res, rej) =>
            socket.emit(
                'open',
                host,
                {
                    network: true,
                    ethernetPort: port,
                    baudrate: 115200,
                    defaultFirmware: 'Grbl',
                },
                (err) => (err ? rej(err) : res()),
            ),
        ),
    );
    await timeout(
        (async () => {
            while (machine !== 'Idle') await sleep(25);
        })(),
    );
    await sleep(700);
    const code = Array.from(
        { length: 45 },
        (_, i) => 'G1 X' + (i + 1) + ' Y0 F100',
    ).join('\n');
    await timeout(
        new Promise((res, rej) =>
            socket.emit(
                'command',
                host,
                'gcode:load',
                { name: 'stream.nc' },
                code,
                {},
                (err) => (err ? rej(err) : res()),
            ),
        ),
    );
    const start = sim.trace.bytes.length;
    socket.emit('command', host, 'gcode:start');
    await timeout(
        (async () => {
            while (!done) await sleep(25);
        })(),
    );
    if (machine !== 'Idle') throw Error('Workflow ended before Idle');
    const bytes = Buffer.from(sim.trace.bytes.slice(start));
    console.log(
        JSON.stringify({
            source: installed ? 'installed Windows gSender 1.6.6' : 'AstriCut',
            hex: bytes.toString('hex'),
            polls: [...bytes].filter((b) => b === 63).length,
            job: bytes.toString('latin1').replace(/\?/g, ''),
        }),
    );
} finally {
    socket?.close();
    if (child && child.exitCode === null) {
        const stopped = once(child, 'exit');
        child.kill();
        await stopped;
    }
    await sim.close();
    await rm(dir, { recursive: true, force: true });
}
