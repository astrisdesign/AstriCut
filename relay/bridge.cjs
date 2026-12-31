const net = require('node:net');
const { once } = require('node:events');

// Reserve the TCP endpoint before touching DTR. A probe on the data port
// would itself become a sender and cause a cancel on disconnect.
async function bridge(port, open, log, warming = false) {
    if (!warming) await warm();
    const { record } = log;
    let client, waiting, controller, ready = false, cancelling = false, failed = false, tail = '';
    const server = net.createServer(socket => {
        socket.on('error', err => drop(socket, err.message));
        if (!ready || client || (waiting && !waiting.destroyed)) return socket.destroy();
        if (cancelling) waiting = socket;
        else adopt(socket);
    });
    function adopt(socket) {
        client = socket;
        socket.setNoDelay(true);
        record('tap', 'Sender connected');
        socket.on('data', data => {
            if (socket === client) forward('rx', data, controller);
        });
        socket.on('end', () => drop(socket, 'end'));
        socket.on('close', () => drop(socket, 'close'));
    }
    function fatal(err) {
        if (failed) return;
        failed = true;
        ready = false;
        record('tap', 'Controller lost: ' + err.message);
        client?.destroy();
        waiting?.destroy();
        server.close();
        // Allow final write errors to reach the worker, even if disk is slow.
        setTimeout(() => process.exit(1), 500);
    }
    function forward(dir, data, target, injected = false) {
        const ns = process.hrtime.bigint(), t = Date.now();
        function failure(err) {
            if (!err) return;
            record('tap', 'Write failed: ' + err.message, undefined, undefined,
                { direction: dir, receipt: String(ns), injected });
            if (dir === 'rx') fatal(err);
            else drop(target, err.message);
        }
        try {
            if (target) {
                if (target.writableLength > 65536) throw Error('Output stalled');
                target.write(data, failure);
            }
        } catch (err) {
            queueMicrotask(() => failure(err));
        }
        record(dir, data, ns, t, { injected, noClient: !target });
    }
    function drop(socket, why) {
        if (socket !== client) return;
        client = null;
        socket.destroy();
        if (failed) return;
        cancelling = true;
        tail = '';
        cancel();
        record('tap', 'Sender lost: ' + why);
        // A jog left in Grbl's buffer starts once the one before it has stopped. Keep the next sender waiting until then.
        setTimeout(() => {
            cancelling = false;
            const next = waiting;
            waiting = null;
            if (next && !next.destroyed && !failed) adopt(next);
        }, warming ? 0 : 500);
    }
    function cancel() {
        forward('rx', Buffer.from([0x85]), controller, true);
    }
    // Grbl ignores a cancel until the jog runs, and says ok once it does. So without a sender, cancel after every ok.
    // Never cancel on a timer: a cancel that arrives as a jog comes to rest can lock Grbl until a reset.
    function reply(data) {
        forward('tx', data, client);
        if (client) return;
        tail = (tail + data.toString('latin1')).slice(-4096);
        if (!/ok\r?\n/.test(tail)) return;
        tail = tail.slice(tail.lastIndexOf('\n') + 1);
        cancel();
    }
    server.listen({ host: '127.0.0.1', port, exclusive: true });
    await once(server, 'listening');
    try {
        controller = await open();
    } catch (err) {
        server.close();
        throw err;
    }
    controller.on('error', fatal);
    controller.on('close', () => fatal(Error('closed')));
    controller.on('data', reply);
    ready = true;
    record('tap', 'Controller open');
    return { server, connected: () => !!client };
}

// Compile and page in the accept, forward and reply paths before the controller is opened.
// This runs the bridge between two throwaway loopback sockets and logs nothing.
async function warm() {
    const echo = net.createServer(socket => {
        socket.setNoDelay(true).on('error', () => {}).on('data', data => socket.write(data));
    }).listen(0, '127.0.0.1');
    await once(echo, 'listening');
    let controller;
    const { server } = await bridge(0, async () => {
        controller = net.connect(echo.address().port, '127.0.0.1').setNoDelay(true);
        await once(controller, 'connect');
        return controller;
    }, { record() {} }, true);
    const line = Buffer.from('G1 X123.456 Y78.901 F1500\n');
    for (let i = 0; i < 4; i++) {
        const sender = net.connect(server.address().port, '127.0.0.1').setNoDelay(true);
        for (let j = 0; j < 500; j++) {
            sender.write(line);
            await once(sender, 'data');
        }
        sender.destroy();
        await new Promise(resolve => setTimeout(resolve, 40)); // Past the cancel.
    }
    server.close();
    controller.removeAllListeners('close').on('error', () => {}).destroy();
    echo.close();
}

module.exports = bridge;
