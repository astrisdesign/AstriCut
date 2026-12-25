// Run under Windows Node with the local bench services running.
import { _electron as electron } from 'playwright-core';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = path.join(
    process.env.LOCALAPPDATA,
    'AstriCut',
    'runtime-38.8.6',
    'electron.exe',
);
const evidence = process.argv[2];
await mkdir(evidence, { recursive: true });
const app = await electron.launch({
    executablePath: runtime,
    args: [path.join(root, 'bench/window.cjs')],
    timeout: 30000,
});
try {
    const page = await app.firstWindow();
    await page.waitForSelector('#file', { state: 'attached' });
    const profile = await app.evaluate(({ app }) => app.getPath('userData'));
    assert.equal(path.basename(profile), 'AstriCut');
    console.log('Profile:', profile);
    const duplicate = await promisify(execFile)(runtime, [path.join(root,'bench/window.cjs')], {timeout:6000});
    assert.match(duplicate.stdout, /instance already owns this profile/);
    console.log('Second native launch exited on the AstriCut profile lock.');
    for (const zoom of [1, 1.25]) {
        await app.evaluate(({ BrowserWindow }, zoom) => {
            const win = BrowserWindow.getAllWindows()[0];
            win.setContentSize(800, 630);
            win.webContents.setZoomFactor(zoom);
        }, zoom);
        await page
            .locator('#file')
            .setInputFiles(path.join(root, 'fixtures/metric.nc'));
        await page.waitForFunction(
            () =>
                document.querySelector('#bounds').textContent ===
                '25.40 × 12.70 × 0.00 mm',
        );
        assert(
            await page.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth,
            ),
        );
        for (const id of ['machine', 'units', 'run', 'stop', 'send']) {
            const rect = await page.locator('#' + id).boundingBox();
            assert(
                rect.y >= 0 &&
                    rect.y + rect.height <=
                        (await page.evaluate(() => innerHeight)) + 1,
                id + ' below viewport',
            );
            assert(
                rect.x >= 0 &&
                    rect.x + rect.width <=
                        (await page.evaluate(() => innerWidth)) + 1,
                id + ' clipped',
            );
        }
        const pixels = await app.evaluate(async ({ BrowserWindow }) =>
            (await BrowserWindow.getAllWindows()[0].webContents.capturePage())
                .toPNG()
                .toString('base64'),
        );
        await writeFile(
            path.join(evidence, 'astricut-' + zoom + '.png'),
            Buffer.from(pixels, 'base64'),
        );
        console.log(
            'Viewport',
            await page.evaluate(() => [innerWidth, innerHeight]),
            'zoom',
            zoom,
            'bounds',
            await page.locator('#bounds').innerText(),
        );
    }
    await page.locator('#connect').click();
    await page.waitForFunction(() => document.getElementById('machine').textContent === 'Idle');
    await page.locator('#run').click();
    await page.waitForFunction(() => document.getElementById('job').textContent === 'Finished', null, {timeout:15000});
    console.log('Native window completed metric.nc over loopback Grbl TCP.');
    await page.locator('#connect').click();
    if (process.argv.includes('--hmr')) {
        const css = path.join(root, 'src/app/bench/operator.css'),
            original = await readFile(css, 'utf8');
        const started = Date.now();
        try {
            await writeFile(
                css,
                original + '\nheader{border-bottom-color:rgb(17, 34, 51)}\n',
            );
            await page.waitForFunction(
                () =>
                    getComputedStyle(document.querySelector('header'))
                        .borderBottomColor === 'rgb(17, 34, 51)',
                null,
                { timeout: 2000 },
            );
            assert.equal(await page.locator('#name').innerText(), 'metric.nc');
            console.log(
                'CSS live reload:',
                Date.now() - started,
                'ms; metric.nc retained',
            );
        } finally {
            await writeFile(css, original);
        }
    }
} finally {
    await app.close();
}
