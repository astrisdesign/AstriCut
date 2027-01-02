import assert from 'node:assert/strict';

const program = (passes) => Buffer.from('(time)\nG21 G90 G54\nG0 Z5\nG0 X0 Y0\nG1 Z-1 F600\n' +
    'G1 X100 F1500\nG2 X100 Y0 I-30 J0\n(back)\nG4 P0.5\nG1 X-100 F2000\n'.repeat(passes) + 'G0 Z5\nM30\n');

// Duration, percent and time left: loaded, running, held, finished, another program, stopped.
export async function timeCase(page, sim, screenshot = async () => {}) {
    const field = page.locator('#time');
    const read = async () => {
        const text = await field.textContent();
        const [, duration, percent, left] = /^Duration (\S+)\nComplete (\d+)%\nRemaining (\S+)$/.exec(text) ?? assert.fail('unexpected ' + text);
        const seconds = (clock) => clock.split(':').reduce((n, part) => 60 * n + Number(part), 0);
        return { duration: seconds(duration), percent: Number(percent), left: seconds(left) };
    };
    const load = async (name, passes) => {
        await page.locator('#file:enabled').setInputFiles({ name, mimeType: 'text/plain', buffer: program(passes) });
        await page.waitForFunction((name) => document.getElementById('name').textContent === name &&
            !document.getElementById('time').hidden && !document.getElementById('run').disabled, name);
        const now = await read();
        assert.deepEqual([now.percent, now.left], [0, now.duration]);
        return now.duration;
    };
    const job = (text) => page.waitForFunction((text) => document.getElementById('job').textContent === text, text);
    const reaches = (percent) => page.waitForFunction((percent) =>
        Number(/(\d+)%/.exec(document.getElementById('time').textContent)[1]) >= percent, percent);

    const long = await load('long.nc', 8);
    assert.equal(await field.evaluate((e) => getComputedStyle(e).color + getComputedStyle(e).pointerEvents), 'rgb(255, 255, 255)none');
    await screenshot('loaded');
    await page.locator('#run').click();
    let last = await read(), samples = 0;
    await reaches(20);
    for (; last.percent < 50; samples++) {
        const now = await read();
        assert(now.left <= last.left && now.percent >= last.percent && now.duration === long, 'the time left went up');
        last = now;
        await page.waitForTimeout(100);
    }
    assert(samples > 2);
    await screenshot('running');
    await page.locator('#run').click();
    await page.waitForFunction(() => document.getElementById('machine').textContent === 'Hold' && document.getElementById('run').textContent === 'Resume' &&
        !document.getElementById('run').disabled);
    const held = await field.textContent();
    await page.waitForTimeout(2500);
    assert.equal(await field.textContent(), held);
    await screenshot('held');
    await page.locator('#run').click();
    // 100% comes only with the end of the job.
    await page.waitForFunction(() => document.getElementById('job').textContent === 'Finished' ||
        (document.getElementById('time').textContent.includes('100%') && (window.early = true)), null, { timeout: 60000 });
    assert(!(await page.evaluate(() => window.early)));
    assert.deepEqual(await read(), { duration: long, percent: 100, left: 0 });
    await screenshot('finished');

    assert(await load('short.nc', 3) < long);
    await screenshot('another');
    await page.locator('#run').click();
    await reaches(10);
    await page.locator('#stop').click();
    await job('Stopped');
    const stopped = await read();
    assert(stopped.percent >= 10 && stopped.percent < 100 && stopped.left > 0);
    await page.waitForTimeout(600);
    assert.deepEqual(await read(), stopped);
}
