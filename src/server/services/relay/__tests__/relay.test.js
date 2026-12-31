/** @jest-environment node */
import net from 'net';
import path from 'path';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { findDevice, relayInfo, relayStatus, usbToOpen } from '..';

const shapeoko = { path: 'COM15', friendlyName: 'Shapeoko 5 (COM15)', serialNumber: 'SHAPEOKO5PRO', vendorId: '16D0', productId: '0FA7' };
const other = { path: 'COM3', friendlyName: 'USB Serial (COM3)', vendorId: '1A86', productId: '7523' };

test('only a Shapeoko is opened, whatever its port', async () => {
    expect(await findDevice(async () => [other, shapeoko])).toBe('COM15');
    expect(await findDevice(async () => [{ ...shapeoko, path: 'COM7', friendlyName: undefined, serialNumber: undefined }])).toBe('COM7');
    await expect(findDevice(async () => [other])).rejects.toThrow('No Shapeoko found');
    await expect(findDevice(async () => [shapeoko, { ...shapeoko, path: 'COM16' }])).rejects.toThrow('COM15, COM16');
});

test('the simulator never needs USB', async () => {
    const machine = { simulated: true, connection: { port: 9236 } };
    expect(await usbToOpen(machine)).toBeNull();
    expect(await relayInfo(machine)).toBeNull();
});

test('reads the status of a running relay', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-'));
    const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\astricut-test-' + process.pid : path.join(dir, 'pipe');
    expect(await relayStatus(23, pipe)).toBeNull();
    const server = net.createServer((socket) => socket.end('{"pid":1,"device":"COM15"}\n'));
    await new Promise((resolve) => server.listen(pipe, resolve));
    expect(await relayStatus(23, pipe)).toEqual({ pid: 1, device: 'COM15' });
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
});
