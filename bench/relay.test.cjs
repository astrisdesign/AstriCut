const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const { Duplex } = require('node:stream');
const { Worker } = require('node:worker_threads');
const sleep = require('node:timers/promises').setTimeout;
const bridge = require('../relay/bridge.cjs');
const trace = require('../relay/trace.cjs');

async function until(check) {
    for (let i = 0; i < 250; i++) {
        if (check()) return;
        await sleep(10);
    }
    assert.fail('Timed out: ' + check);
}
function temp(t, cleanup = () => {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
    t.after(() => { cleanup(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
    return dir;
}
function raw(dir) {
    const name = fs.readdirSync(dir).find(n => n.endsWith('.raw.jsonl'));
    return fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').map(JSON.parse);
}
function connect(port) {
    return net.connect(port, '127.0.0.1');
}

test('one serial owner across sender death, early cancel race and reconnect', async t => {
    const dir = temp(t);
    const log = trace(dir);
    const writes = [];
    let accepted = false;
    let opens = 0, jogging = false;
    const serial = new Duplex({
        read() {},
        write(data, _, done) {
            writes.push(data.toString('hex'));
            if (data[0] === 0x85) jogging = false;
            if (writes.length === 2) setTimeout(() => { accepted = jogging = true; serial.push('ok\r\n'); }, 5);
            done();
        },
    });
    const open = () => { opens++; return serial; };
    const relay = await bridge(0, open, log);
    t.after(async () => { relay.server.close(); await log.worker.terminate(); });
    const port = relay.server.address().port;
    await assert.rejects(bridge(port, open, log), { code: 'EADDRINUSE' });
    const jog = '$J=G91 X5 F100\n';
    const child = spawn(process.execPath, ['-e',
        `require('net').connect(${port}, '127.0.0.1').write(${JSON.stringify(jog)})`]);
    t.after(() => child.kill());
    await until(() => writes.length === 1);
    const second = connect(port);
    await once(second, 'close');
    assert.equal(writes.length, 1);
    child.kill('SIGKILL');
    // The first cancel arrived before the simulated controller accepted the jog.
    await until(() => writes.length === 3);
    assert.ok(accepted);
    assert.equal(jogging, false);
    assert.deepEqual(writes, [Buffer.from(jog).toString('hex'), '85', '85']);
    const next = connect(port);
    t.after(() => next.destroy());
    await once(next, 'connect');
    next.write(Buffer.from([0x3f, 0x9e, 0x0d]));
    await until(() => writes.length === 4);
    assert.equal(writes[3], '3f9e0d');
    const reply = once(next, 'data');
    serial.push(Buffer.from('ok\r\n<Id'));
    assert.equal((await reply)[0].toString(), 'ok\r\n<Id');
    assert.equal(opens, 1);
    await until(() => !log.status.pending);
    const chunks = raw(dir).filter(e => e.hex);
    assert.deepEqual(chunks.map(e => e.hex), [writes[0], '85', '6f6b0d0a', '85', '3f9e0d', '6f6b0d0a3c4964']);
    assert.deepEqual(chunks.map(e => e.dir), ['rx', 'rx', 'tx', 'rx', 'rx', 'tx']);
    assert.equal(chunks.filter(e => e.injected).length, 2);
    assert.ok(chunks.every((e, i) => !i || BigInt(e.ns) >= BigInt(chunks[i - 1].ns)));
});

test('sender death stops a jog that Grbl had not read yet', async t => {
    // As measured on the Shapeoko: Grbl reads no line while a cancelled jog slows down, and drops cancels meanwhile.
    let state = 'Idle', unread = [], cancels = 0, received = false;
    const read = () => {
        if (state === 'Stopping' || !unread.length) return;
        unread.shift();
        state = 'Jog';
        serial.push('o');
        serial.push('k\r\n');
    };
    const serial = new Duplex({
        read() {},
        write(data, _, done) {
            done();
            if (data[0] !== 0x85) {
                unread = data.toString().trim().split('\n');
                received = true;
                setTimeout(read, 60);
                setTimeout(read, 60);
                return;
            }
            cancels++;
            if (state !== 'Jog') return;
            state = 'Stopping';
            setTimeout(() => { state = 'Idle'; read(); }, 60);
        },
    });
    const relay = await bridge(0, () => serial, { record() {} });
    t.after(() => relay.server.close());
    const sender = connect(relay.server.address().port);
    await once(sender, 'connect');
    sender.write('$J=G91 X5 F100\n'.repeat(3));
    await until(() => received);
    sender.destroy();
    await sleep(20);
    const next = connect(relay.server.address().port);
    t.after(() => next.destroy());
    await until(() => relay.connected());
    assert.equal(unread.length, 0);
    assert.equal(state, 'Idle');
    assert.equal(cancels, 4);
});

test('blocked disk bounds pending records, reports gaps and recovers after write failure', async t => {
    const dir = temp(t);
    let worker;
    const log = trace(dir, options => worker = new Worker(`
        require("node:worker_threads").parentPort.once("message", () => {
            require(${JSON.stringify(require.resolve("../relay/trace.cjs"))});
        });
    `, { eval: true, ...options }));
    t.after(() => worker.terminate());
    for (let i = 0; i < 65536 + 904; i++) log.record('rx', Buffer.from('?'));
    assert.equal(log.status.pending, 65536);
    assert.equal(log.status.dropped, 904);
    worker.postMessage("resume");
    await until(() => !log.status.pending);
    assert.equal(raw(dir).at(-1).dropped, 904);
    fs.renameSync(dir, dir + '-saved');
    fs.writeFileSync(dir, '');
    log.record('rx', Buffer.from('!'));
    await until(() => !!log.status.error);
    assert.equal(log.status.dropped, 905);
    fs.unlinkSync(dir);
    fs.renameSync(dir + '-saved', dir);
    await until(() => !log.status.error);
    assert.equal(raw(dir).at(-1).dropped, 905);
});

test('a failed serial write identifies the original raw chunk', async t => {
    const dir = temp(t);
    const run = promisify(execFile);
    const program = `
        const serial = new (require('node:events').EventEmitter)();
        serial.write = (_, cb) => setImmediate(cb, Error('simulated failure'));
        const log = require('./relay/trace.cjs')(process.argv[1]);
        require('./relay/bridge.cjs')(0, () => serial, log).then(({ server }) => {
            require('node:net').connect(server.address().port, '127.0.0.1').write('?');
        });
    `;
    await assert.rejects(run(process.execPath, ['-e', program, dir], { timeout: 5000 }), { code: 1 });
    const events = raw(dir);
    const failure = events.find(e => e.data === 'Write failed: simulated failure');
    assert.equal(failure.direction, 'rx');
    assert.equal(failure.receipt, events.find(e => e.hex === '3f').ns);
});

// A controller port that the test can block. Replies are pushed by the test.
async function stuckRig(t, { complete = true, answer } = {}) {
    const taps = [], writes = [];
    const serial = new Duplex({
        read() {},
        write(data, _, done) {
            writes.push(data.toString('latin1'));
            if (complete) done();
            answer?.(data.toString('latin1'), serial);
        },
    });
    let opens = 0;
    const relay = await bridge(0, () => { opens++; return serial; }, {
        record(dir, data, ns, time, extra) { if (dir === 'tap') taps.push({ data, ...extra }); },
    });
    const sender = connect(relay.server.address().port);
    t.after(() => { sender.destroy(); relay.server.close(); });
    await once(sender, 'connect');
    // The first reply ends the allowance for a controller that is still starting.
    serial.push('\r\nGrbl 1.1f\r\n');
    await once(sender, 'data');
    return { serial, relay, sender, taps, writes, opens: () => opens, stuck: () => taps.filter(e => /stuck/.test(e.data)) };
}

test('a write that never completes is reported as a stuck write side', async t => {
    const rig = await stuckRig(t, { complete: false });
    rig.sender.write('?');
    await until(() => rig.writes.length === 1);
    rig.sender.write(Buffer.from([0x18]));
    await sleep(2600);
    assert.equal(rig.stuck().length, 1);
    const { data, stuck, writePendingMs, queuedBytes } = rig.stuck()[0];
    assert.match(data, /stuck, write side: write pending \d+ ms, 2 bytes queued/);
    assert.equal(stuck, 'write');
    assert.ok(writePendingMs >= 2000 && writePendingMs < 2600, writePendingMs);
    assert.equal(queuedBytes, 2);
    assert.equal(rig.relay.health().stuck, 'write');
    assert.ok(rig.relay.health().sinceReceivedMs >= 2000);
    // It only reports: same port, nothing sent by the relay itself.
    assert.equal(rig.opens(), 1);
    assert.deepEqual(rig.writes, ['?']);
    assert.ok(rig.relay.connected());
});

test('a status request without a reply is reported as a stuck read side, until a reply comes', async t => {
    const rig = await stuckRig(t);
    rig.sender.write('?');
    await sleep(2600);
    assert.equal(rig.stuck().length, 1);
    assert.equal(rig.stuck()[0].stuck, 'read');
    assert.match(rig.stuck()[0].data, /stuck, read side: write pending 0 ms, 0 bytes queued/);
    // Stop does not hide the fault.
    rig.sender.write(Buffer.from([0x18]));
    await sleep(600);
    assert.equal(rig.relay.health().stuck, 'read');
    assert.equal(rig.opens(), 1);
    assert.deepEqual(rig.writes, ['?', '\x18']);
    rig.serial.push('<Idle|MPos:0.000,0.000,0.000>\r\n');
    await until(() => rig.relay.health().stuck === null);
    assert.match(rig.stuck().at(-1).data, /no longer stuck/);
});

test('homing in silence is not a fault, a dead port after homing is', async t => {
    const rig = await stuckRig(t);
    rig.sender.write('$G\n$H\n?');
    await until(() => rig.writes.join('').includes('?'));
    rig.serial.push('[GC:G0]\r\nok\r\n'); // Answers $G, not $H.
    await sleep(100);
    rig.sender.write('?');
    await sleep(3500);
    assert.deepEqual(rig.stuck(), []);
    assert.equal(rig.relay.health().stuck, null);
    rig.serial.push('<Home|MPos:0.000,0.000,0.000>\r\nok\r\n');
    await sleep(100);
    rig.sender.write('?');
    await until(() => rig.relay.health().stuck === 'read');
});

test('only an unexplained silence is a stuck read side', () => {
    const watch = require('../relay/watch.cjs');
    let now = 0, port;
    const start = () => { now = 0; port = watch(() => now); reply('\r\nGrbl 1.1f\r\n'); };
    const send = text => port.sent(Buffer.from(text, 'latin1'))();
    const reply = text => port.reply(Buffer.from(text, 'latin1'));
    const run = ms => {
        for (const end = now + ms; now < end;) {
            now += 250;
            if (port.check()) return now;
        }
        return null;
    };
    start();
    send('!'); // A feed hold at rest answers nothing.
    assert.equal(run(60000), null);
    send('?');
    assert.ok(run(10000));

    start(); // Homing, with the line split and a real-time byte inside it.
    send('$');
    send('?H');
    send('\n?');
    assert.equal(run(45000), null);
    assert.ok(run(50000), 'a port that dies while homing is found in the end');

    start(); // A reset ends homing, and the controller then gets time to start.
    send('$H\n');
    send('\x18?');
    assert.equal(run(4500), null);
    assert.ok(run(1000));

    start(); // Repeated resets do not put the report off.
    let found = null;
    for (let i = 0; i < 10 && !found; i++) {
        send('\x18?');
        found = run(1000);
    }
    assert.ok(found <= 6000, found);

    start(); // After a limit alarm Grbl answers nothing until a reset.
    reply('ALARM:1\r\n[MSG:Reset to continue]\r\n');
    send('?');
    assert.equal(run(60000), null);
    send('\x18?');
    assert.ok(run(6000));

    start(); // The computer slept between a request and its reply.
    send('?');
    now += 3600000;
    assert.equal(port.check(), null);
    reply('<Idle>\r\n');
    assert.equal(run(5000), null);

    start(); // A reply can overtake the completion of its own write.
    const done = port.sent(Buffer.from('?'));
    reply('<Idle>\r\n');
    done();
    assert.equal(run(5000), null);
});

test('Windows package survives an app replacement with one upstream connection', {
    skip: process.platform !== 'win32',
}, async t => {
    let pid;
    const dir = temp(t, () => { if (pid) process.kill(pid); });
    const app = path.join(dir, 'app');
    const root = path.join(dir, 'outside');
    const run = promisify(execFile);
    const build = () => run(process.execPath, ['bench/package-relay.cjs', app]);
    await build();
    let opens = 0;
    const sim = net.createServer(s => {
        opens++;
        s.on('error', err => assert.equal(err.code, 'ECONNRESET'));
        s.pipe(s);
    });
    sim.listen(0, '127.0.0.1');
    await once(sim, 'listening');
    t.after(() => sim.close());
    const reserve = net.createServer().listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const port = reserve.address().port;
    reserve.close();
    const launch = async () => {
        const args = [root, 'tcp:' + sim.address().port, port];
        const { stdout } = await run(path.join(app, 'relay/node.exe'),
            ['-e', `require('./relay/launch.cjs')(...${JSON.stringify(args)})`], { cwd: app, timeout: 10000 });
        return JSON.parse(stdout);
    };
    const first = await launch();
    assert.equal(first.device, 'tcp:' + sim.address().port);
    const { stdout: version } = await run(path.join(app, 'relay/node.exe'), [path.join(app, 'relay/launch.cjs'), 'version']);
    assert.equal(first.version, version.trim());
    pid = first.pid;
    async function echo() {
        const s = connect(port);
        s.write('G4 P0\n');
        assert.equal((await once(s, 'data'))[0].toString(), 'G4 P0\n');
        s.destroy();
    }
    await echo();
    fs.rmSync(app, { recursive: true });
    await build();
    assert.equal((await launch()).pid, first.pid);
    await echo();
    assert.equal(opens, 1);
});

// The app's side of the relay, with the Shapeoko's USB port replaced by a TCP port.
function appRelay(dir, device) {
    const stub = path.join(dir, 'serialport.cjs'), out = path.join(dir, 'app-relay.cjs');
    fs.writeFileSync(stub, 'exports.SerialPort = { list: async () => [{ path: ' + JSON.stringify(device) + ', friendlyName: "Shapeoko" }] };');
    require('esbuild').buildSync({ entryPoints: ['src/server/services/relay/index.js'], platform: 'node', bundle: true,
        alias: { serialport: stub }, outfile: out });
    return require(out);
}
const running = pid => { try { return process.kill(pid, 0); } catch { return false; } };

test('Connect replaces a relay with a stuck port, and nothing else does', {
    skip: process.platform !== 'win32',
}, async t => {
    const pids = new Set(), env = { ...process.env };
    const dir = temp(t, () => {
        for (const pid of pids) if (running(pid)) process.kill(pid);
        for (const name of ['LOCALAPPDATA', 'ASTRICUT_RELAY_DIR']) {
            if (env[name] === undefined) delete process.env[name];
            else process.env[name] = env[name];
        }
    });
    await promisify(execFile)(process.execPath, ['bench/package-relay.cjs', path.join(dir, 'app')]);
    process.env.LOCALAPPDATA = dir;
    process.env.ASTRICUT_RELAY_DIR = path.join(dir, 'app', 'relay');
    let opens = 0, answering = true;
    const sim = net.createServer(socket => {
        opens++;
        socket.on('error', () => {});
        socket.write('\r\nGrbl 1.1f\r\n');
        socket.on('data', data => { if (answering && data.includes('?')) socket.write('<Idle>\r\n'); });
    }).listen(0, '127.0.0.1');
    await once(sim, 'listening');
    t.after(() => sim.close());
    const reserve = net.createServer().listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const machine = { connection: { port: reserve.address().port } };
    await new Promise(resolve => reserve.close(resolve));
    const device = 'tcp:' + sim.address().port;
    const app = appRelay(dir, device);
    const status = async () => {
        const info = await app.relayStatus(machine.connection.port);
        if (info) pids.add(info.pid);
        return info;
    };

    assert.equal(await app.usbToOpen(machine), device);
    await app.startRelay(machine);
    const first = await status();
    const sender = connect(machine.connection.port);
    sender.on('error', () => {});
    await once(sender, 'connect');
    sender.write('?');
    await once(sender, 'data');
    assert.equal(await app.usbToOpen(machine), null);

    answering = false;
    sender.write('?');
    await sleep(4000);
    const stuck = await status();
    assert.equal(stuck.stuck, 'read');
    assert.equal(stuck.pid, first.pid);
    assert.equal(opens, 1, 'the port must not be opened again by itself');
    assert.equal(await app.usbToOpen(machine), device, 'Connect asks first');
    assert.equal(opens, 1);
    await assert.rejects(app.startRelay(machine), /sender is still connected/);
    sender.destroy();
    await sleep(700);

    // A relay that does not exit keeps the port to itself.
    const kill = t.mock.method(process, 'kill', () => true);
    await assert.rejects(app.startRelay(machine), /did not exit/);
    kill.mock.restore();
    assert.equal(opens, 1);

    answering = true;
    await app.startRelay(machine);
    const second = await status();
    assert.notEqual(second.pid, first.pid);
    assert.equal(running(first.pid), false);
    assert.equal(second.stuck, null);
    assert.equal(opens, 2);
    assert.equal(await app.usbToOpen(machine), null);
});
