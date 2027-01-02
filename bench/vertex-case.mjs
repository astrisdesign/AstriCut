import assert from 'node:assert/strict';

const PROGRAM = `G21 G90 G54
G0 Z5
G0 X10.1235 Y0
G1 Z-1 F600
G2 X0.1235 Y-10 I-10 J0
G3 X10.1235 Y0 I0 J10
G55
G1 X-30.5 Y20.25
G20
G1 X1 Y0.5
G21 G54
` + 'G1 X-10 Y5\nG1 X5 Y15\n'.repeat(20);
// The box of the program's vertices, for the scale of the Top view.
const low = [-30.5, -10, -1], high = [25.4, 20.25, 5];

// Click toolpath vertices, before and during a job. Nothing may reach the controller.
export async function vertexCase(page, sim, screenshot = async () => {}) {
    const canvas = page.locator('#preview'), label = page.locator('#vertex');
    const load = async () => {
        await page.locator('#file:enabled').setInputFiles({ name: 'vertices.nc', mimeType: 'text/plain', buffer: Buffer.from(PROGRAM) });
        await page.waitForFunction(() => document.getElementById('name').textContent === 'vertices.nc' &&
            document.getElementById('bounds').textContent.startsWith('55.90') && !document.getElementById('run').disabled);
        await page.locator('[data-view=Top]').click();
    };
    async function spot(x, y) {
        const box = await canvas.boundingBox();
        const s = Math.min(box.width, box.height) * 0.41 / (Math.hypot(...high.map((n, i) => n - low[i])) / 2);
        return { box, x: box.width / 2 + s * (x - (low[0] + high[0]) / 2), y: box.height / 2 - s * (y - (low[1] + high[1]) / 2) };
    }
    async function click(x, y) {
        const at = await spot(x, y);
        await page.mouse.click(at.box.x + at.x, at.box.y + at.y);
    }
    // The dot is solid white for 3 pixels around the vertex.
    async function dot(x, y) {
        const at = await spot(x, y);
        // The click repaints on the next frame.
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        return canvas.evaluate((c, { x, y }) => [[0, 0], [3, 0], [-3, 0], [0, 3], [0, -3]].every(([dx, dy]) =>
            c.getContext('2d').getImageData(Math.round((x + dx) * devicePixelRatio), Math.round((y + dy) * devicePixelRatio), 1, 1)
                .data.every((n) => n === 255)), at);
    }
    const sent = async () => {
        await sim.refresh?.();
        return [sim.trace.lines.filter((line) => line !== '$G'), sim.trace.realtime.filter((b) => b !== 63)].map((list) => list.length);
    };
    await load();
    const before = await sent();
    assert(await label.isHidden());
    // An arc end, in both units.
    await click(0.1235, -10);
    assert.equal(await label.textContent(), 'X ' + (0.1235).toFixed(3) + '  Y -10.000  Z -1.000 mm');
    assert(await dot(0.1235, -10), 'white dot on the arc end');
    await screenshot('vertex-arc');
    await page.locator('#display-units').click();
    assert.equal(await label.textContent(), 'X 0.00486  Y -0.39370  Z -0.03937 in');
    await click(25.4, 12.7);
    assert.equal(await label.textContent(), 'X 1.00000  Y 0.50000  Z -0.03937 in');
    assert(await dot(25.4, 12.7), 'the dot moved');
    assert(!(await dot(0.1235, -10)), 'one dot');
    await page.locator('#display-units').click();
    assert.equal(await label.textContent(), 'X 25.400  Y 12.700  Z -1.000 mm');
    // A G55 move shows the number in the program.
    await click(-30.5, 20.25);
    assert.equal(await label.textContent(), 'X -30.500  Y 20.250  Z -1.000 mm');
    // The middle of an arc is not a vertex, and clears.
    await click(0.1235 + 10 * Math.SQRT1_2, -10 * Math.SQRT1_2);
    assert(await label.isHidden());
    // A drag from a vertex orbits and does not select.
    const from = await spot(-30.5, 20.25);
    await page.mouse.move(from.box.x + from.x, from.box.y + from.y);
    await page.mouse.down();
    await page.mouse.move(from.box.x + from.x + 30, from.box.y + from.y + 10);
    await page.mouse.up();
    assert(await label.isHidden());
    await page.locator('[data-view=Top]').click();
    await click(-30.5, 20.25);
    assert(await label.isVisible());
    await load();
    assert(await label.isHidden(), 'loading clears');
    assert.deepEqual(await sent(), before, 'nothing sent');
    await page.locator('#run').click();
    await page.waitForFunction(() => /^Line [1-9]/.test(document.getElementById('progress').textContent));
    await click(25.4, 12.7);
    assert.equal(await label.textContent(), 'X 25.400  Y 12.700  Z -1.000 mm');
    assert(await dot(25.4, 12.7), 'a dot while the job runs');
    await screenshot('vertex-running');
    await page.waitForFunction(() => document.getElementById('job').textContent === 'Finished', null, { timeout: 60000 });
    assert(await label.isVisible(), 'the selection survives the job');
}
