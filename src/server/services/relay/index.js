/*
 * AstriCut USB relay: starts, checks and stops the background process that holds the controller's USB port.
 * Copyright (C) 2026 Astris Design. GPL-3.0-only, see LICENSE.
 *
 * The relay outlives this app on purpose. Opening the port resets the controller and can spin the spindle,
 * so an app restart, crash or update must not reopen it.
 */
import fs from 'fs';
import net from 'net';
import path from 'path';
import { execFile } from 'child_process';
import { SerialPort } from 'serialport';

const relayDir = () => process.env.ASTRICUT_RELAY_DIR || path.join(path.dirname(process.execPath), 'relay');
const pipeName = (port) => '\\\\.\\pipe\\AstriCut-relay-' + port;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bundled = (machine) => !machine.simulated && process.platform === 'win32' && fs.existsSync(path.join(relayDir(), 'launch.cjs'));

function run(...args) {
    return new Promise((resolve, reject) => {
        const dir = relayDir();
        execFile(path.join(dir, 'node.exe'), [path.join(dir, 'launch.cjs'), ...args.map(String)],
            { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
                if (err) reject(new Error(stdout.trim() || stderr.trim().split('\n').pop() || err.message));
                else resolve(stdout.trim());
            });
    });
}

// Null when no relay runs.
export function relayStatus(port, pipe = pipeName(port)) {
    return new Promise((resolve) => {
        let reply = '';
        const socket = net.connect(pipe);
        socket.setTimeout(2000, () => socket.destroy());
        socket.setEncoding('utf8').on('data', (chunk) => { reply += chunk; });
        socket.on('error', () => {});
        socket.on('close', () => {
            try {
                resolve(JSON.parse(reply));
            } catch {
                resolve(null);
            }
        });
    });
}

// Something else may serve the port, such as an emulator. Connecting to find out would make this a sender.
function portTaken(port) {
    return new Promise((resolve) => {
        const probe = net.createServer();
        probe.once('error', () => resolve(true));
        probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => probe.close(() => resolve(false)));
    });
}

export async function findDevice(list = SerialPort.list) {
    const found = (await list()).filter((port) =>
        /shapeoko/i.test([port.friendlyName, port.serialNumber].join()) || (/^16d0$/i.test(port.vendorId) && /^0fa7$/i.test(port.productId)));
    if (!found.length) throw new Error('No Shapeoko found on USB. Check that it is switched on and the cable is plugged in');
    if (found.length > 1) throw new Error('More than one Shapeoko on USB: ' + found.map((port) => port.path).join(', '));
    return found[0].path;
}

// Resolves to the USB port that must be opened first, or null when the machine can be connected.
// A relay with a stuck port must let go of it and open it again.
export async function usbToOpen(machine) {
    const { port } = machine.connection;
    if (!bundled(machine)) return null;
    const status = await relayStatus(port);
    if (status ? !status.stuck : await portTaken(port)) return null;
    return findDevice();
}

export async function startRelay(machine) {
    const device = await findDevice();
    // Ask again: the port may have recovered while the operator was confirming.
    if ((await relayStatus(machine.connection.port))?.stuck) await stopRelay(machine);
    try {
        await run(device, machine.connection.port);
    } catch (err) {
        throw new Error(/access denied/i.test(err.message) ? device + ' is in use. Close any other program that uses it, or unplug the USB cable and plug it back in' : err.message);
    }
}

let shipped; // The version in this app. It cannot change while the app runs.
export async function relayInfo(machine) {
    if (!bundled(machine)) return null;
    const status = await relayStatus(machine.connection.port);
    if (!status) return null;
    shipped ??= run('version').catch(() => null);
    const latest = await shipped;
    return { ...status, outdated: !!latest && status.version !== latest };
}

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code !== 'ESRCH';
    }
}

// Resolves once the relay process has gone. Until then it can still hold the USB port.
export async function stopRelay(machine) {
    const { port } = machine.connection;
    for (let i = 0; ; i++) {
        const status = await relayStatus(port);
        if (!status) return;
        if (status.connected) throw new Error('A sender is still connected to the relay');
        // Let the log reach the disk, unless the disk is what fails.
        if (!status.pending || i > 20) {
            process.kill(status.pid);
            // Windows cannot end a process while its driver holds on to a write.
            for (let j = 0; alive(status.pid); j++) {
                if (j > 100) throw new Error('The USB relay did not exit, so the port was not opened again. Unplug the USB cable, plug it back in, then select Connect');
                await wait(50);
            }
            return;
        }
        await wait(50);
    }
}

export function openLogs(directory) {
    execFile('explorer.exe', [directory], () => {}); // Explorer reports failure even when it opens.
}
