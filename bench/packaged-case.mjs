import { _electron } from 'playwright-core';
import { mkdtemp, rm } from 'node:fs/promises';
import { writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export async function packagedCase(executablePath, options) {
    const profile = await mkdtemp(path.join(tmpdir(), 'AstriCut case '));
    const sensorPath = path.join(profile, 'sensor.json');
    const values = { ...options.sensor };
    function save() {
        writeFileSync(sensorPath + '.new', JSON.stringify(values));
        renameSync(sensorPath + '.new', sensorPath);
        return true;
    }
    save();
    const sensor = new Proxy(values, {
        set(target, key, value) { target[key] = value; return save(); },
        deleteProperty(target, key) { delete target[key]; return save(); },
    });
    const app = await _electron.launch({
        executablePath, args: [],
        env: { ...process.env, PATH: process.env.ASTRICUT_RUNTIME_PATH || process.env.PATH, ASTRICUT_TEST_PROFILE: profile, HOME: profile, USERPROFILE: profile,
            ASTRICUT_SIM_CASE: JSON.stringify(options) },
    });
    let closing = false;
    const sim = { trace: {} };
    const page = await app.firstWindow();
    async function refresh() {
        sim.trace = await app.evaluate(() => global.astricutTest.trace);
    }
    sim.refresh = refresh;
    await refresh();
    const monitor = (async () => {
        while (!closing) {
            await new Promise(r => setTimeout(r, 15));
            if (!closing) await refresh();
        }
    })();
    monitor.catch(() => {});
    return {
        page, sensor, sim, refresh,
        stopApi: () => app.evaluate(() => global.astricutTest.stopApi()),
        startApi: () => app.evaluate(() => global.astricutTest.startApi()),
        async close() {
            closing = true;
            try { await monitor; } finally {
                await app.close();
                await rm(profile, { recursive: true, force: true });
            }
        },
    };
}
