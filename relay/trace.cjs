const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');

// One batch in flight. Include it in both limits until the disk acknowledges it.
function trace(directory, worker = new Worker(__filename, { workerData: directory })) {
    const status = { dropped: 0, pending: 0, error: null };
    let bytes = 0, batch = [], busy = false, reported = 0;
    function flush() {
        if (busy || (!batch.length && reported === status.dropped)) return;
        busy = true;
        // Bound the synchronous structured clone after a stall.
        const chunk = batch.splice(0, 512);
        reported = batch.length ? chunk.at(-1).dropped : status.dropped;
        worker.postMessage({ batch: chunk, dropped: reported });
    }
    worker.on('message', ({ count, size, error }) => {
        busy = false;
        bytes -= size;
        status.pending -= count;
        status.error = error;
        if (error) status.dropped += count;
        // Don't spin on a broken disk. Retry on traffic or a later tick.
        if (!error) flush();
    });
    worker.on('error', e => { status.error = e.message; });
    worker.on('exit', () => {
        busy = true;
        status.error ||= 'Trace worker stopped';
        status.dropped += status.pending;
        status.pending = 0;
        batch = [];
    });
    const timer = setInterval(flush, 10).unref();
    worker.once('exit', () => clearInterval(timer));
    function record(dir, data, ns = process.hrtime.bigint(), t = Date.now(), extra = {}) {
        if (status.pending >= 16384 || bytes + data.length > 2 ** 20 || worker.threadId === -1) {
            status.dropped++;
            return;
        }
        status.pending++;
        bytes += data.length;
        batch.push({ dir, data, ns, t, dropped: status.dropped, ...extra });
    }
    return { record, status, worker };
}

function writer(directory) {
    const base = path.join(directory, 'traffic-' + new Date().toISOString().replace(/[:.]/g, '-'));
    let last = 0;
    const partial = { rx: '', tx: '' };
    const names = { 24: 'SOFT_RESET', 33: '! FEED_HOLD', 63: '?', 126: '~ CYCLE_START',
        133: 'JOG_CANCEL', 158: 'SPINDLE_STOP' };
    parentPort.on('message', ({ batch, dropped }) => {
        let raw = '', json = '', text = '', error = null;
        const line = (t, dir, data, hex) => {
            json += JSON.stringify({ t, dir, data, hex }) + '\n';
            if ((dir === 'rx-rt' && data === '?') || (dir === 'tx' && data.startsWith('<'))) return;
            const tag = { rx: 'SENDER >>', 'rx-rt': 'SENDER >>', tx: 'GRBL   <<', tap: 'TAP   ##' }[dir];
            text += t + ' ' + tag + ' ' + data + '\n';
        };
        function gap(total, t) {
            if (total === last) return;
            partial.rx = partial.tx = '';
            raw += JSON.stringify({ t, dir: 'gap', dropped: total }) + '\n';
            line(t, 'tap', 'Dropped trace records (total): ' + total);
            last = total;
        }
        for (const event of batch) {
            const { data, dir, ns, ...fields } = event;
            const t = new Date(event.t).toISOString();
            gap(event.dropped, t);
            const hex = dir === 'tap' ? undefined : Buffer.from(data).toString('hex');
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
        gap(dropped, new Date().toISOString());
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
        parentPort.postMessage({ count: batch.length, size: batch.reduce((n, e) => n + e.data.length, 0), error });
    });
}

if (!isMainThread) writer(workerData);
module.exports = trace;
