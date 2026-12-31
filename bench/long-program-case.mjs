import assert from 'node:assert/strict';

// The window must stay usable while a long program runs: Stop, Pause and jog release all need it.
export async function longProgramCase(page, sim) {
    const count = 30000;
    const text = 'G21 G90 G54\n' + Array.from({ length: count }, (_, i) => {
        const angle = i / 40, r = 5 + 40 * i / count;
        return 'G1 X' + (-60 + r * Math.cos(angle)).toFixed(3) + ' Y' + (-60 + r * Math.sin(angle)).toFixed(3) + ' F3000';
    }).join('\n');
    await page.locator('#file').setInputFiles({ name: 'long.nc', mimeType: 'text/plain', buffer: Buffer.from(text) });
    await page.waitForFunction(() => document.getElementById('name').textContent.includes('long.nc') &&
        document.getElementById('empty').hidden && !document.getElementById('run').disabled, null, { timeout: 30000 });
    // Time the page is blocked: how much later than asked its 5 ms timer fires.
    await page.evaluate(() => {
        window.blocked = [];
        let due = performance.now() + 5;
        setTimeout(function next() {
            const now = performance.now();
            window.blocked.push(now - due);
            due = now + 5;
            setTimeout(next, 5);
        }, 5);
    });
    await page.locator('#run').click();
    await page.waitForFunction(() => /^Line [1-9]/.test(document.getElementById('progress').textContent));
    const { share, worst, line } = await page.evaluate(async () => {
        window.blocked.length = 0;
        const from = performance.now();
        await new Promise((resolve) => setTimeout(resolve, 6000));
        return {
            // Up to 12 ms late is the timer itself.
            share: window.blocked.filter((ms) => ms > 12).reduce((a, b) => a + b, 0) / (performance.now() - from),
            worst: Math.max(...window.blocked),
            line: document.getElementById('progress').textContent,
        };
    });
    console.error('long program', JSON.stringify({ share: +share.toFixed(2), worst: Math.round(worst), line }));
    assert(share < 0.5, 'page blocked ' + Math.round(share * 100) + '% of the time');
    await page.locator('#stop').evaluate((button) => button.click());
    await page.waitForFunction(() => /^Stopped/.test(document.getElementById('job').textContent));
    // The machine slows down first, then the controller is reset.
    for (const end = Date.now() + 5000; Date.now() < end && !sim.trace.realtime.includes(24);)
        await new Promise((resolve) => setTimeout(resolve, 50));
    assert(sim.trace.realtime.includes(24), 'reset sent');
}
