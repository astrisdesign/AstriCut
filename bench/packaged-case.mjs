import { _electron } from 'playwright-core';
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function writeConfig(directory, port) {
    mkdirSync(path.join(directory, 'machines'), { recursive: true });
    const machine = JSON.parse(readFileSync('config/machines/simulator.json', 'utf8'));
    machine.connection.port = port;
    writeFileSync(path.join(directory, 'machines', 'simulator.json'), JSON.stringify(machine));
}

export async function packagedCase(executablePath, options, port, simPort) {
    const profile = await mkdtemp(path.join(tmpdir(), 'AstriCut case '));
    const sensorPath = path.join(profile, 'sensor.json');
    const values = { ...options.sensor };
    function save() {
        writeFileSync(sensorPath + '.new', JSON.stringify(values));
        // Windows refuses the rename while the app is reading the file.
        for (let tries = 0; ; tries++) {
            try { renameSync(sensorPath + '.new', sensorPath); break; } catch (error) { if (tries > 1000) throw error; }
        }
        return true;
    }
    save();
    const configDir = path.join(profile, 'config');
    writeConfig(configDir, simPort);
    const sensor = new Proxy(values, {
        set(target, key, value) { target[key] = value; return save(); },
        deleteProperty(target, key) { delete target[key]; return save(); },
    });
    const app = await _electron.launch({
        executablePath, args: [],
        env: { ...process.env, PATH: process.env.ASTRICUT_RUNTIME_PATH || process.env.PATH, ASTRICUT_TEST_PROFILE: profile, HOME: profile, USERPROFILE: profile,
            ASTRICUT_PORT: String(port), ASTRICUT_SIM_PORT: String(simPort), ASTRICUT_CONFIG_DIR: configDir,
            ASTRICUT_SIM_CASE: JSON.stringify(options) },
    });
    let closing = false;
    const sim = { trace: {}, delayWorkZero: () => app.evaluate(() => global.astricutTest.delayWorkZero()) };
    const page = await app.firstWindow();
    // Fetch only what is new. Copying the whole trace each time keeps this process so busy that the app seems to hang.
    let last = Promise.resolve();
    function refresh() {
        const next = last.then(async () => {
            const seen = Object.fromEntries(Object.entries(sim.trace).filter(([k, v]) => Array.isArray(v) && k !== 'offsets').map(([k, v]) => [k, v.length]));
            const ask = () => app.evaluate((_, seen) => Object.fromEntries(Object.entries(global.astricutTest.trace)
                .map(([k, v]) => [k, k in seen ? v.slice(seen[k]) : v])), seen);
            // Playwright loses an answer now and then when the app collects garbage, and then reports a destroyed context.
            const again = (e) => { if (closing || !/context was destroyed/.test(e.message)) throw e; return ask(); };
            const added = await ask().catch(again).catch(again);
            for (const k in added)
                if (k in seen) sim.trace[k] = sim.trace[k].concat(added[k]);
                else sim.trace[k] = added[k];
        });
        last = next.catch(() => {});
        return next;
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
        page, sensor, sim, refresh, configDir,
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
