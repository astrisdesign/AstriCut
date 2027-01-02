import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Pick one path twice, with a new program in it the second time.
export async function reloadCase(page, sim) {
    const directory = await mkdtemp(path.join(tmpdir(), 'astricut-reload-'));
    const file = path.join(directory, 'facing.nc');
    const cdp = await page.context().newCDPSession(page);
    // Playwright's setInputFiles always fires a change event. This goes through the browser's own
    // path for a picked file, which fires none when the file is already the input's value.
    const pick = async () => {
        await page.locator('#file:enabled').waitFor({ state: 'attached' });
        const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.getElementById("file")' });
        await cdp.send('DOM.setFileInputFiles', { files: [file], objectId: result.objectId });
    };
    const drawn = (bounds) => page.waitForFunction((bounds) => document.getElementById('name').textContent === 'facing.nc' &&
        document.getElementById('bounds').textContent === bounds && !document.getElementById('run').disabled, bounds);
    try {
        await writeFile(file, 'G21 G90 G54\nG1 X11 Y0 F3000\nG1 X11 Y7\n');
        await pick();
        await drawn('11.00 × 7.00 × 0.00 mm');
        await writeFile(file, 'G21 G90 G54\nG1 X22 Y0 F3000\nG1 X22 Y9\n');
        await pick();
        await drawn('22.00 × 9.00 × 0.00 mm');
        await page.locator('#run').click();
        await page.waitForFunction(() => document.getElementById('job').textContent === 'Finished');
        await sim.refresh?.();
        assert.deepEqual(sim.trace.lines.filter((line) => line.startsWith('G1')), ['G1 X22 Y0 F3000', 'G1 X22 Y9']);
        // A failed load can be tried again with the same file. Too large is refused before reading.
        await writeFile(file, Buffer.alloc(38_000_001, 10));
        await pick();
        await page.waitForFunction(() => document.getElementById('job').textContent.includes('38 MB'));
        await writeFile(file, 'G21 G90 G54\nG1 X33 Y0 F3000\nG1 X33 Y9\n');
        await pick();
        await drawn('33.00 × 9.00 × 0.00 mm');
        // The stored copy is the new one too.
        await page.reload();
        await page.waitForFunction(() => document.getElementById('bounds').textContent === '33.00 × 9.00 × 0.00 mm');
    } finally {
        await cdp.detach();
        await rm(directory, { recursive: true, force: true });
    }
}
