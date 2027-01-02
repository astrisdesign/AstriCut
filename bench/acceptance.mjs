import { lineResumeCase } from './line-resume-case.mjs';
import { io } from 'socket.io-client';
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { displayUnitsCase } from './display-units-case.mjs';
import { setupCase } from './shapeoko-case.mjs';
import { packagedCase, writeConfig } from './packaged-case.mjs';
import { longProgramCase } from './long-program-case.mjs';
import { reloadCase } from './reload-case.mjs';
import { timeCase } from './time-case.mjs';
import { vertexCase } from './vertex-case.mjs';
import { jogCase, keyCase, lockCase, spindleCase } from './jog-case.mjs';
import { simulator } from '../emulator/simulator.mjs';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 8000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (await fn()) return;
        await delay(50);
    }
    throw Error('Timed out: ' + label);
}
const profile = await mkdtemp(path.join(tmpdir(), 'astricut-acceptance-'));
const children = new Set();
function start(exe, args, cwd = process.cwd(), extra = {}) {
    const p = spawn(exe, args, {
        cwd,
        env: { ...process.env, HOME: profile, NODE_ENV: 'development', ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    p.log = '';
    for (const stream of [p.stdout, p.stderr])
        stream.on('data', (b) => (p.log = (p.log + b).slice(-6000)));
    children.add(p);
    p.on('exit', () => children.delete(p));
    return p;
}
async function stop(p) {
    if (p.exitCode !== null || p.signalCode) return;
    const closed = once(p, 'exit');
    p.kill();
    await closed;
}
async function ready(p, url) {
    await until(async () => {
        if (p.exitCode !== null) throw Error(p.log);
        try {
            return (await fetch(url)).ok;
        } catch {
            return false;
        }
    }, url);
}
const exe = process.env.ASTRICUT_PACKAGE_EXE;
// Packaged cases each own a process, so they run side by side on separate ports.
const workers = exe ? Number(process.env.WORKERS || 4) : 1;
let browser;
// The longest cases come first, so the workers finish together.
const cases = [
    'line resume',
    'line resume abort',
    'jogging',
    'spindle and stop',
    'shapeoko setup',
    'long program',
    'key bindings',
    'display units',
    'vertex selection',
    'program time',
    'reload same file',
    'clean',
    'buffer pressure',
    'error on line',
    'alarm',
    'hold and resume',
    'pendant hold',
    'power cut',
    'socket drop',
    'reconnect',
    'split replies',
    'homing lock',
    'manual commands',
    'renderer reload',
    'server restart',
];
const results = [];
try {
    for (const addr of exe ? [] : ['http://127.0.0.1:8106', 'http://127.0.0.1:5176']) {
        let occupied = false;
        try {
            await fetch(addr);
            occupied = true;
        } catch {}
        if (occupied) throw Error('Close existing listener at ' + addr);
    }
    if (!exe) {
        const vite = start(
            process.execPath,
            ['../../node_modules/vite/bin/vite.js'],
            path.resolve('src/app'),
        );
        await ready(vite, 'http://127.0.0.1:5176');
        browser = await chromium.launch({
            executablePath: process.env.ASTRICUT_CHROME,
            args: ['--disable-dev-shm-usage'],
        });
    }
    const queue = [];
    for (let round = 1; round <= Number(process.env.ROUNDS || 2); round++)
        for (const name of cases.filter((n) => !process.env.ONLY || process.env.ONLY.split(',').some((only) => n.includes(only))))
            queue.push([round, name]);
    await Promise.all(Array.from({ length: workers }, async (_, slot) => {
        while (queue.length) await runCase(...queue.shift(), slot);
    }));
    async function runCase(round, name, slot) {
        // Packaged workers leave the default ports to an AstriCut that is already open.
        const offset = exe ? slot + 1 : 0;
        const port = 5176 + offset * 10, simPort = 9236 + offset;
        const url = 'http://127.0.0.1:' + port;
        const apiUrl = exe ? url : 'http://127.0.0.1:8106';
        {
            const fault = {
                'error on line': 'error',
                alarm: 'alarm',
                'socket drop': 'drop',
                reconnect: 'drop',
                'power cut': 'power',
                'pendant hold': 'pendant',
                'shapeoko setup': 'coalesce-feed',
            }[name];
            const options = { sensor: { trip: -3.5, x: -1.5, y: -1.5 }, fault, locked: name === 'homing lock', split: name === 'split replies', speed: name === 'homing lock' ? 1 : 10 };
            const packaged = exe && await packagedCase(exe, options, port, simPort);
            const configDir = packaged ? packaged.configDir : path.join(profile, 'config-' + round + name.replaceAll(' ', '-'));
            if (!packaged) writeConfig(configDir, simPort);
            const machineFile = path.join(configDir, 'machines', 'simulator.json');
            const sensor = packaged ? packaged.sensor : options.sensor;
            const sim = packaged ? packaged.sim : await simulator({ ...options, port: simPort });
            const launchApi = () => start(process.execPath, ['bin/gsender', '-H', '127.0.0.1', '-p', '8106'], process.cwd(), { ASTRICUT_CONFIG_DIR: configDir });
            let api;
            if (!packaged) {
                api = launchApi();
            }
            const page = packaged ? packaged.page : await browser.newPage({ viewport: { width: 800, height: 630 } });
            page.setDefaultTimeout(7500);
            const errors = [];
            let result;
            page.on('pageerror', (e) => errors.push(e.message));
            const job = () => page.locator('#job').innerText();
            const moves = () =>
                sim.trace.lines.filter((x) => x.startsWith('G1 X'));
            try {
                if (!packaged) await ready(
                    api,
                    apiUrl + '/socket.io/?EIO=4&transport=polling',
                );
                if (packaged) await page.waitForURL(url + '/');
                else await page.goto(url);
                await page.evaluate(() => {
                    const job = document.getElementById('job');
                    new MutationObserver(() => {
                        if (
                            job.textContent === 'Finished' &&
                            !window.firstFinished
                        )
                            window.firstFinished = Date.now();
                    }).observe(job, { childList: true, subtree: true });
                });
                // setInputFiles bypasses disabled controls. Wait for startup restore to finish.
                for (const f of ['metric', 'inch']) {
                    await page
                        .locator('#file:enabled')
                        .setInputFiles('fixtures/' + f + '.nc');
                    await until(
                        async () =>
                            (await page.locator('#empty[hidden]').count()) === 1 &&
                            (await page.locator('#name').innerText()).includes(f + '.nc') &&
                            (await page.locator('#bounds').innerText()).includes('25.40'),
                        'preview',
                    );
                    assert.equal(
                        await page.locator('#bounds').innerText(),
                        '25.40 × 12.70 × 0.00 mm',
                    );
                }
                await page.locator('#connect').click();
                await until(
                    async () =>
                        (await page.locator('#machine').innerText()) === (name === 'homing lock' ? 'Alarm' : 'Idle'),
                    'connected',
                );
                // Start must work as soon as it is offered.
                if (name !== 'clean') await delay(700);
                if (name.startsWith('line resume')) {
                    await lineResumeCase(page, sim, name.endsWith('abort'));
                } else if (name === 'display units') {
                    await displayUnitsCase(page, sim, machineFile);
                } else if (name === 'vertex selection') {
                    await vertexCase(page, sim);
                } else if (name === 'program time') {
                    await timeCase(page, sim);
                } else if (name === 'reload same file') {
                    await reloadCase(page, sim);
                } else if (name === 'shapeoko setup') {
                    await setupCase(page, sim, sensor, machineFile);
                } else if (name === 'jogging') {
                    await jogCase(page, sim, sensor);
                } else if (name === 'key bindings') {
                    await keyCase(page, sim);
                } else if (name === 'spindle and stop') {
                    await spindleCase(page, sim);
                } else if (name === 'homing lock') {
                    await lockCase(page, sim);
                } else if (name === 'long program') {
                    await longProgramCase(page, sim);
                } else {
                    const lines = Array.from(
                        { length: 45 },
                        (_, i) => 'G1 X' + (i + 1) + ' Y0 F100',
                    );
                    await page.locator('#file').setInputFiles({
                        name: 'stream.nc',
                        mimeType: 'text/plain',
                        buffer: Buffer.from((name === 'error on line' ? '\n' : '') + lines.join('\n')),
                    });
                    await page.locator('#run').click();
                    await until(() => moves().length > 0, 'first move');
                    if (name === 'error on line') {
                        await until(
                            async () =>
                                (await job()).includes('Line 4: ' + lines[2]),
                            'line number and text',
                        );
                        await sim.refresh?.();
                        const n = moves().length;
                        await delay(350);
                        assert.equal(moves().length, n);
                    } else if (name === 'alarm') {
                        await until(
                            async () =>
                                (await job()).includes('Buffered moves'),
                            'alarm warning',
                        );
                        // One line can be on the wire when the alarm arrives.
                        await delay(150);
                        await sim.refresh?.();
                        const n = moves().length;
                        await delay(350);
                        assert.equal(moves().length, n);
                        assert(!sim.trace.lines.includes('$X'));
                    } else if (name === 'socket drop' || name === 'reconnect') {
                        await until(
                            async () => (await job()).includes('interrupted'),
                            'interruption',
                        );
                        assert(await page.locator('#run').isDisabled());
                        assert.equal(
                            await page.locator('#name').innerText(),
                            'stream.nc',
                        );
                        if (name === 'reconnect') {
                            const n = moves().length;
                            await page.locator('#connect').click();
                            await until(
                                async () =>
                                    (await page
                                        .locator('#machine')
                                        .innerText()) === 'Idle',
                                'reconnect',
                            );
                            await delay(400);
                            assert.equal(moves().length, n);
                            assert(
                                !sim.trace.lines.some((l) =>
                                    ['$H', '$X'].includes(l),
                                ),
                            );
                            assert(!sim.trace.realtime.includes(126));
                        }
                    } else if (name === 'power cut') {
                        await until(async () => (await page.locator('#machine').innerText()) === 'No status', 'stale status');
                        await until(async () => (await job()).includes('interrupted'), 'boot interruption');
                        await sim.refresh?.();
                        const n = moves().length;
                        await delay(500);
                        assert.equal(moves().length, n);
                        assert(await page.locator('#run').isDisabled());
                        assert(!sim.trace.realtime.includes(126));
                    } else if (name === 'hold and resume' || name === 'pendant hold') {
                        if (name === 'hold and resume') {
                            assert.equal(await page.locator('#run').innerText(), 'Pause');
                            await page.locator('#run').click();
                        } else assert(!sim.trace.realtime.includes(33));
                        await until(
                            () => sim.trace.states.includes('Hold:0'),
                            'hold',
                        );
                        // One line can be on the wire when the hold arrives.
                        await until(async () => (await job()) === 'Job paused', 'hold shown');
                        await delay(150);
                        await sim.refresh?.();
                        const n = moves().length;
                        await delay(350);
                        assert.equal(moves().length, n);
                        assert.match(
                            await page.locator('#progress').innerText(),
                            /^Line [1-9]\d* of \d+ · \d+%$/,
                        );
                        await until(
                            async () =>
                                (await page.locator('#run').innerText()) === 'Resume',
                            'resume label',
                        );
                        await page.locator('#run').click();
                        await until(() => moves().length > n, 'resume');
                    } else if (name === 'renderer reload') {
                        await page.reload();
                        await until(
                            async () => /running|awaiting/.test(await job()),
                            'live job after reload',
                        );
                    } else if (name === 'server restart') {
                        if (packaged) await packaged.stopApi();
                        else await stop(api);
                        await until(
                            async () => (await job()).includes('interrupted'),
                            'server down',
                        );
                        if (packaged) await packaged.startApi();
                        else {
                            api = launchApi();
                            await ready(api, apiUrl + '/socket.io/?EIO=4&transport=polling');
                        }
                        await delay(1500);
                        assert.match(await job(), /interrupted/);
                        assert(await page.locator('#run').isDisabled());
                    } else if (name === 'manual commands') {
                        const peer = io(apiUrl, {
                            transports: ['websocket'],
                            reconnection: false,
                        });
                        try {
                            await once(peer, 'connect');
                            const refusal = await peer.timeout(3000).emitWithAck(
                                'open', '127.0.0.1', { network: true, ethernetPort: 23 },
                            );
                            assert.match(refusal, /Select a machine profile/);
                            for (const [verb, payload] of [
                                ['gcode', 'G0 X999'],
                                ['gcode', 'G10 L20 P1 X0'],
                                ['macro:run', 'bench'],
                            ]) {
                                const denied = once(peer, 'command:refused');
                                peer.emit(
                                    'command',
                                    '127.0.0.1',
                                    verb,
                                    payload,
                                );
                                assert.equal(
                                    (
                                        await Promise.race([
                                            denied,
                                            delay(1500).then(() => []),
                                        ])
                                    )[0],
                                    verb,
                                );
                            }
                        } finally {
                            peer.close();
                        }
                        assert(await page.locator('#send').isDisabled());
                        assert(await page.locator('#zero').isDisabled());
                        assert.equal(
                            await page
                                .getByRole('button', { name: /macro/i })
                                .count(),
                            0,
                        );
                    } else {
                        if (name !== 'buffer pressure') {
                            await until(
                                async () => (await job()) === 'Finished',
                                'job finished',
                            );
                            assert.equal(sim.trace.states.at(-1), 'Idle');
                            const finished = await page.evaluate(
                                () => window.firstFinished,
                            );
                            assert(
                                sim.trace.idleAfterMotion >=
                                    sim.trace.lastMoveAck &&
                                    finished >= sim.trace.idleAfterMotion,
                                'premature completion',
                            );
                            assert.deepEqual(
                                sim.trace.acked.filter((x) =>
                                    x.startsWith('G1 X'),
                                ),
                                lines,
                            );
                        } else
                            await until(
                                () => moves().length === 45,
                                'whole stream',
                            );
                        assert.deepEqual(moves(), lines);
                        assert(
                            sim.trace.maxBytes <= 128,
                            'RX overflow ' + sim.trace.maxBytes,
                        );
                    }
                }
                if (name === 'clean') {
                    if (packaged) await packaged.refresh();
                    const stream = Buffer.from(sim.trace.bytes).toString('latin1').replace(/\?/g, '');
                    const reference = await readFile('fixtures/reference-stream.nc', 'ascii');
                    const start = stream.indexOf('G1 X1 Y0 F100\n');
                    assert(start >= 0, 'First reference move missing');
                    const job = stream.slice(start).replace(/^\$G\n/gm, '');
                    assert.equal(job, reference);
                    if (packaged && process.env.ASTRICUT_EVIDENCE) {
                        await writeFile(path.join(process.env.ASTRICUT_EVIDENCE, 'wire-' + round + '.bin'),
                            Buffer.from(sim.trace.bytes));
                    }
                }
                assert.deepEqual(errors, []);
                result = [round, name, 'PASS'];
            } catch (e) {
                result = [
                    round,
                    name,
                    'FAIL',
                    e.message.slice(0, 300) + (/[\w-]+\.mjs:\d+/.exec(e.stack?.slice(e.message.length)) || ''),
                    await job().catch(() => ''),
                    sim.trace.lines.slice(-4),
                    errors,
                ];
            } finally {
                if (packaged) await packaged.close();
                else {
                    await page.close();
                    await stop(api);
                    await sim.close();
                }
            }
            // Other workers finish in between, so report this case's own result.
            results.push(result);
            console.log(JSON.stringify(result));
        }
    }
} finally {
    await browser?.close();
    await Promise.all([...children].map(stop));
    await rm(profile, { recursive: true, force: true });
}
results.sort((a, b) => a[0] - b[0]);
if (exe && (results.length !== cases.length * 2 || process.env.ONLY)) throw Error('Incomplete package suite');
process.exitCode = results.some((r) => r[2] === 'FAIL') ? 1 : 0;
