import assert from 'node:assert/strict';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { _electron } from 'playwright-core';

const exe = await realpath(process.argv[2]);
const profile = await mkdtemp(path.join(os.tmpdir(), 'AstriCut qualification '));
const version = process.argv[3];
function listeners() {
    const script = "Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in 5176,9236 } | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress";
    return [].concat(JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim() || '[]'));
}
assert.deepEqual(listeners(), []);
for (let round = 1; round <= 2; round++) {
    const app = await _electron.launch({ executablePath: exe, args: [], env: {
        ...process.env, ASTRICUT_TEST_PROFILE: profile, USERPROFILE: profile, HOME: profile,
    } });
    try {
        const window = await app.firstWindow();
        const evidence = await app.evaluate(({ app }) => {
            const load = require('node:module').createRequire(require('node:path').join(app.getAppPath(), 'window.cjs'));
            return { exe: process.execPath, version: app.getVersion(), pid: process.pid,
                serial: typeof load('serialport').SerialPort, usb: typeof load('usb').getDeviceList };
        });
        assert.equal(await realpath(evidence.exe), exe);
        assert.equal(evidence.version, version);
        assert.equal(evidence.serial, 'function');
        assert.equal(evidence.usb, 'function');
        const ports = listeners();
        assert.deepEqual(ports.map(p => p.LocalPort).sort(), [5176, 9236]);
        assert(ports.every(p => p.OwningProcess === evidence.pid && p.LocalAddress === '127.0.0.1'));
        assert.equal(new URL(window.url()).origin, 'http://127.0.0.1:5176');
        if (round === 2) assert.equal(await window.evaluate(() => localStorage.getItem('qualification')), 'saved');
        await window.locator('#file').setInputFiles(path.resolve('fixtures/metric.nc'));
        await window.waitForFunction(() => document.querySelector('#bounds').textContent.includes('25.40 × 12.70'));
        await window.locator('#connect').click();
        await window.waitForFunction(() => document.querySelector('#machine').textContent === 'Idle');
        await window.locator('#run').click();
        await window.waitForFunction(() => document.querySelector('#job').textContent === 'Finished');
        assert.equal(await window.locator('#machine').innerText(), 'Idle');
        await window.evaluate(() => localStorage.setItem('qualification', 'saved'));
        console.log(JSON.stringify({ round, ...evidence, ports, fixture: 'metric.nc', result: 'Finished, Idle' }));
    } finally {
        await app.close();
    }
    assert.deepEqual(listeners(), []);
}
