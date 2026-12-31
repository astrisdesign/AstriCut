const net = require('node:net');
const { once } = require('node:events');

// Reserve the TCP endpoint before touching DTR. A probe on the data port
// would itself become a sender and cause a cancel on disconnect.
async function bridge(port, open, log, warming = false) {
    if (!warming) await warm();
    const { record } = log;
    let client, controller, ready = false, cancelling = false, failed = false;
    const server = net.createServer(socket => {
        socket.on('error', err => drop(socket, err.message));
        if (!ready || client || cancelling) return socket.destroy();
        client = socket;
        socket.setNoDelay(true);
        record('tap', 'Sender connected');
        socket.on('data', data => {
            if (socket === client) forward('rx', data, controller);
        });
        socket.on('end', () => drop(socket, 'end'));
        socket.on('close', () => drop(socket, 'close'));
    });
    function fatal(err) {
        if (failed) return;
        failed = true;
        ready = false;
        record('tap', 'Controller lost: ' + err.message);
        client?.destroy();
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
        const cancel = () => forward('rx', Buffer.from([0x85]), controller, true);
        cancel();
        record('tap', 'Sender lost: ' + why);
        // Grbl can ignore a cancel before the jog's ok (~8 ms on the Shapeoko).
        setTimeout(() => {
            if (!failed) cancel();
            cancelling = false;
        }, 20);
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
    controller.on('data', data => forward('tx', data, client));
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
        await new Promise(resolve => setTimeout(resolve, 40)); // Past the second cancel.
    }
    server.close();
    controller.removeAllListeners('close').on('error', () => {}).destroy();
    echo.close();
}

module.exports = bridge;
