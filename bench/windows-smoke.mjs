import assert from 'node:assert/strict';
import { copyFile, mkdtemp, realpath } from 'node:fs/promises';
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
        ...process.env, PATH: process.env.ASTRICUT_RUNTIME_PATH || process.env.PATH, ASTRICUT_TEST_PROFILE: profile, USERPROFILE: profile, HOME: profile,
        ASTRICUT_SIM_SPEED: '20',
    } });
    try {
        const window = await app.firstWindow({ timeout: 20000 });
        window.setDefaultTimeout(15000);
        await window.waitForURL('http://127.0.0.1:5176/');
        const evidence = await app.evaluate(({ app }) => {
            const load = process.getBuiltinModule('module').createRequire(process.getBuiltinModule('path').join(app.getAppPath(), 'window.cjs'));
            const serial = typeof load('serialport').SerialPort;
            const usb = typeof load('usb').getDeviceList;
            const bindings = Object.keys(load.cache).filter(file => file.endsWith('.node'));
            return { exe: process.execPath, version: app.getVersion(), pid: process.pid,
                serial, usb, bindings, appRoot: app.getAppPath() };
        });
        assert.equal(await realpath(evidence.exe), exe);
        assert.equal(evidence.version, version);
        assert.equal(evidence.serial, 'function');
        assert.equal(evidence.usb, 'function');
        for (const module of ['bindings-cpp', 'usb']) {
            assert(evidence.bindings.some(file => file.startsWith(evidence.appRoot + path.sep)
                && file.split(path.sep).includes(module)), 'Missing bundled native module ' + module);
        }
        const ports = listeners();
        assert.deepEqual(ports.map(p => p.LocalPort).sort(), [5176, 9236]);
        assert(ports.every(p => p.OwningProcess === evidence.pid && p.LocalAddress === '127.0.0.1'));
        assert.equal(new URL(window.url()).origin, 'http://127.0.0.1:5176');
        const assets = await window.evaluate(async () => {
            const paths = ['/', '/visualize.js', ...[...document.querySelectorAll('script[src], link[rel="stylesheet"]')].map(el => el.src || el.href)];
            return Promise.all(paths.map(async url => [url, (await fetch(url)).status]));
        });
        for (const [url, status] of assets) assert.equal(status, 200, url);
        if (round === 1) {
            await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
            execFileSync(exe, [], { timeout: 15000, env: { ...process.env, PATH: process.env.ASTRICUT_RUNTIME_PATH || process.env.PATH, ASTRICUT_TEST_PROFILE: profile } });
            assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized()), false);
        } else {
            assert.equal(await window.evaluate(() => localStorage.getItem('astricut.displayUnits')), 'in');
            await window.locator('#display-units').click();
        }
        await window.locator('#file').setInputFiles(path.resolve('fixtures/metric.nc'));
        await window.waitForFunction(() => document.querySelector('#bounds').textContent.includes('25.40 × 12.70'));
        const canvas = window.locator('#canvas canvas');
        const beforeZoom = await canvas.evaluate(el => el.toDataURL());
        await canvas.hover();
        await window.mouse.wheel(0, -320);
        await window.waitForFunction(before => document.querySelector('#canvas canvas').toDataURL() !== before, beforeZoom);
        await window.locator('#connect').click();
        await window.waitForFunction(() => document.querySelector('#machine').textContent === 'Idle');
        await window.locator('#run').click();
        await window.waitForFunction(() => document.querySelector('#job').textContent === 'Finished');
        assert.equal(await window.locator('#machine').innerText(), 'Idle');
        await window.locator('#display-units').click();
        console.log(JSON.stringify({ round, ...evidence, ports, assets, fixture: 'metric.nc', result: 'Finished, Idle' }));
    } finally {
        await app.close();
    }
    assert.deepEqual(listeners(), []);
    if (process.env.ASTRICUT_EVIDENCE) {
        await copyFile(path.join(profile, 'logs', 'server.log'),
            path.join(process.env.ASTRICUT_EVIDENCE, 'server-' + round + '.log'));
    }
}
