const net = require('node:net');
const { once } = require('node:events');
const path = require('node:path');
const bridge = require('./bridge.cjs');
const trace = require('./trace.cjs');
const { SerialPort } = require('serialport');

async function open(device) {
    if (device.startsWith('tcp:')) {
        const socket = net.connect(Number(device.slice(4)), '127.0.0.1').setNoDelay(true);
        await once(socket, 'connect');
        return socket;
    }
    if (!/^COM[1-9]\d*$/.test(device)) throw Error('Expected a COM port');
    const serial = new SerialPort({ path: device, baudRate: 115200, lock: true, autoOpen: false });
    await new Promise((resolve, reject) => serial.open(err => err ? reject(err) : resolve()));
    await new Promise((resolve, reject) => serial.set({ dtr: true, rts: true }, err => err ? reject(err) : resolve()));
    return serial;
}

async function main() {
    const [device, port, pipe] = process.argv.slice(2);
    const logs = path.resolve('..', 'logs');
    const log = trace(logs);
    const relay = await bridge(Number(port), () => open(device), log);
    const status = () => JSON.stringify({ pid: process.pid, version: path.basename(process.cwd()), device, port, connected: relay.connected(), ...relay.health(), logs, ...log.status });
    const monitor = net.createServer(socket => {
        socket.on('error', () => {});
        socket.end(status() + '\n');
    });
    monitor.listen(pipe);
    await once(monitor, 'listening');
    process.send(status());
}
main().catch(err => process.send(err.message, () => process.exit(1)));
