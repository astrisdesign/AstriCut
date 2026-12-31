const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');

// The relay thread copies each record into shared memory and never waits, allocates a
// batch or serializes. The worker owns TAIL and advances it only after the disk write.
// Hold a full 25,000-command burst and its replies while the writer stalls.
const SLOTS = 65536, BYTES = 2 ** 20, HEAD = 0, TAIL = 1, DROPPED = 2, FREED = 3;
const DIRS = ['rx', 'tx', 'tap'];
function views({ control, header, payload }) {
    return { ctl: new Int32Array(control), i32: new Int32Array(header), f64: new Float64Array(header),
        i64: new BigInt64Array(header), bytes: new Uint8Array(payload) };
}

// Header slot, 32 bytes: ns i64 | t f64 | length i32 | dropped i32 | dir + flags i32 | unused
function trace(directory, start = options => new Worker(__filename, options)) {
    const shared = { control: new SharedArrayBuffer(16), header: new SharedArrayBuffer(SLOTS * 32),
        payload: new SharedArrayBuffer(BYTES) };
    const { ctl, i32, f64, i64, bytes } = views(shared);
    let head = 0, used = 0, dropped = 0, stopped = false;
    const status = {
        get dropped() { return dropped; },
        get pending() { return stopped ? 0 : (head - Atomics.load(ctl, TAIL)) | 0; },
        error: null,
    };
    const worker = start({ workerData: { directory, shared } });
    worker.on('message', ({ count, error }) => {
        status.error = error;
        if (count) Atomics.store(ctl, DROPPED, dropped += count);
    });
    worker.on('error', e => { status.error = e.message; });
    worker.on('exit', () => {
        dropped += status.pending;
        stopped = true;
        status.error ||= 'Trace worker stopped';
    });
    function record(dir, data, ns = process.hrtime.bigint(), t = Date.now(), extra) {
        // Taps are rare: carry their text and extra fields as JSON.
        if (dir === 'tap') data = Buffer.from(JSON.stringify({ ...extra, data }));
        const length = data.length;
        if (stopped || ((head - Atomics.load(ctl, TAIL)) | 0) >= SLOTS ||
            ((used - Atomics.load(ctl, FREED)) | 0) + length > BYTES) {
            Atomics.store(ctl, DROPPED, ++dropped);
            return;
        }
        const slot = head & (SLOTS - 1), at = used & (BYTES - 1), room = BYTES - at;
        if (length <= room) bytes.set(data, at);
        else {
            bytes.set(data.subarray(0, room), at);
            bytes.set(data.subarray(room), 0);
        }
        i64[slot * 4] = ns;
        f64[slot * 4 + 1] = t;
        i32[slot * 8 + 4] = length;
        i32[slot * 8 + 5] = dropped;
        i32[slot * 8 + 6] = DIRS.indexOf(dir) | (extra?.injected ? 4 : 0) | (extra?.noClient ? 8 : 0);
        used = (used + length) | 0;
        head = (head + 1) | 0;
        Atomics.store(ctl, HEAD, head); // Publish last.
    }
    return { record, status, worker };
}

function writer({ directory, shared }) {
    const { ctl, i32, f64, i64, bytes } = views(shared);
    const base = path.join(directory, 'traffic-' + new Date().toISOString().replace(/[:.]/g, '-'));
    let last = 0, reported = 0, tail = 0, freed = 0, failing = null;
    const partial = { rx: '', tx: '' };
    const names = { 24: 'SOFT_RESET', 33: '! FEED_HOLD', 63: '?', 126: '~ CYCLE_START',
        133: 'JOG_CANCEL', 158: 'SPINDLE_STOP' };
    function read(index) {
        const slot = index & (SLOTS - 1), length = i32[slot * 8 + 4], flags = i32[slot * 8 + 6];
        const at = freed & (BYTES - 1), room = BYTES - at;
        const data = Buffer.allocUnsafe(length);
        data.set(bytes.subarray(at, at + Math.min(length, room)));
        if (length > room) data.set(bytes.subarray(0, length - room), room);
        freed = (freed + length) | 0;
        const event = { t: f64[slot * 4 + 1], dropped: i32[slot * 8 + 5], ns: i64[slot * 4], dir: DIRS[flags & 3] };
        if (event.dir === 'tap') return { ...event, ...JSON.parse(data) };
        return { ...event, injected: !!(flags & 4), noClient: !!(flags & 8), data };
    }
    function write(count, dropped) {
        let raw = '', json = '', text = '', error = null;
        const line = (t, dir, data, hex) => {
            json += JSON.stringify({ t, dir, data, hex }) + '\n';
            if ((dir === 'rx-rt' && data === '?') || (dir === 'tx' && data.startsWith('<'))) return;
            const tag = { rx: 'SENDER >>', 'rx-rt': 'SENDER >>', tx: 'GRBL   <<', tap: 'TAP   ##' }[dir];
            text += t + ' ' + tag + ' ' + data + '\n';
        };
        function gap(total, t) {
            if (total <= last) return;
            partial.rx = partial.tx = '';
            raw += JSON.stringify({ t, dir: 'gap', dropped: total }) + '\n';
            line(t, 'tap', 'Dropped trace records (total): ' + total);
            last = total;
        }
        for (let i = 0; i < count; i++) {
            const event = read(tail + i);
            const { data, dir, ns, ...fields } = event;
            const t = new Date(event.t).toISOString();
            gap(event.dropped, t);
            const hex = dir === 'tap' ? undefined : data.toString('hex');
            raw += JSON.stringify({ ...fields, t, ns: String(ns), dir, hex, data: hex ? undefined : data }) + '\n';
            if (dir === 'tap') {
                line(t, dir, data);
                continue;
            }
            if (event.injected) {
                partial.rx = '';
                line(t, 'tap', 'Injected JOG_CANCEL (0x85)');
                continue;
            }
            for (const b of data) {
                if (dir === 'rx' && (b >= 128 || names[b])) {
                    const code = '0x' + b.toString(16);
                    line(t, 'rx-rt', names[b] || code, code);
                } else if (b === 10 || (dir === 'rx' && b === 13)) {
                    if (b === 10 || partial[dir]) line(t, dir, dir === 'rx' ? partial.rx.trim() : partial.tx.replace(/\r+$/, ''));
                    partial[dir] = '';
                } else if (partial[dir].length < 8192) {
                    partial[dir] += String.fromCharCode(b);
                }
            }
        }
        if (dropped !== null) gap(dropped, new Date().toISOString());
        try {
            fs.mkdirSync(directory, { recursive: true });
            fs.appendFileSync(base + '.raw.jsonl', raw);
            if (json) fs.appendFileSync(base + '.jsonl', json);
            if (text) fs.appendFileSync(base + '.log', text);
        } catch (e) {
            error = e.message;
            last = -1;
            partial.rx = partial.tx = '';
        }
        tail = (tail + count) | 0;
        if (error) reported = -1; // Retry until the drop total is on disk.
        if ((error && count) || error !== failing) parentPort.postMessage({ count: error ? count : 0, error });
        failing = error;
        Atomics.store(ctl, FREED, freed);
        Atomics.store(ctl, TAIL, tail);
    }
    for (;;) {
        // Read DROPPED before HEAD: a later drop is then reported by a later write.
        const dropped = Atomics.load(ctl, DROPPED);
        const count = (Atomics.load(ctl, HEAD) - tail) | 0;
        const chunk = Math.min(count, 512);
        if (chunk || dropped !== reported) {
            if (chunk === count) reported = dropped;
            write(chunk, chunk === count ? dropped : null);
        }
        // Only this thread writes FREED, so this is a plain sleep. Skip it while catching up.
        if (count <= 512 || failing) Atomics.wait(ctl, FREED, freed, failing ? 250 : 10);
    }
}

if (!isMainThread) writer(workerData);
module.exports = trace;
