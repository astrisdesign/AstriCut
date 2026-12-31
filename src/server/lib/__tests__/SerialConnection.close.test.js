/** @jest-environment node */
import { EventEmitter } from 'events';
import SerialConnection from '../SerialConnection';

test('a network connection closes without a callback', () => {
    const connection = new SerialConnection({ path: '127.0.0.1', network: true });
    const port = Object.assign(new EventEmitter(), { destroy: () => port.emit('close') });
    connection.port = port;
    connection.parser = new EventEmitter();
    expect(() => connection.close()).not.toThrow();
});
