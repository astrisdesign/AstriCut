import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const exe = process.argv[2];
for (const port of [5176, 9236]) {
    const profile = await mkdtemp(path.join(os.tmpdir(), 'AstriCut occupied '));
    const foreign = net.createServer(socket => socket.end('foreign'));
    foreign.listen(port, '127.0.0.1');
    await once(foreign, 'listening');
    const child = spawn(exe, [], { env: { ...process.env, PATH: process.env.ASTRICUT_RUNTIME_PATH || process.env.PATH, ASTRICUT_TEST_PROFILE: profile } });
    const timer = setTimeout(() => child.kill(), 15000);
    try {
        const [code] = await once(child, 'exit');
        assert.equal(code, 1, 'Occupied port should report a startup failure');
        const probe = net.connect(port, '127.0.0.1');
        const [reply] = await once(probe, 'data');
        assert.equal(reply.toString(), 'foreign');
        console.log('Preserved foreign listener on', port);
    } finally {
        clearTimeout(timer);
        await new Promise(resolve => foreign.close(resolve));
        await rm(profile, { recursive: true, force: true });
    }
}
