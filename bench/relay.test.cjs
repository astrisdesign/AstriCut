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
