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
    await page.locator('#program-tab').click();
    const list = page.locator('#program-lines');
    await list.press('End');
    assert.equal(await list.getAttribute('aria-activedescendant'), 'line-' + count);
    assert(await list.getByRole('option').count() < 100, 'only the visible rows are mounted');
    await list.press('ArrowUp');
    assert.equal(await list.getAttribute('aria-activedescendant'), 'line-' + (count - 1));
    await list.press('Home');
    assert.equal(await list.getAttribute('aria-activedescendant'), 'line-0');
    await page.locator('#traffic-tab').click();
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
    // A burst of input should cost one paint and leave the canvas allocation intact.
    const paints = await page.locator('#preview').evaluate(async canvas => {
        const ctx = canvas.getContext('2d'), clear = ctx.clearRect;
        let count = 0;
        ctx.clearRect = function (...args) { count++; return clear.apply(this, args); };
        const changes = new MutationObserver(() => {});
        changes.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
        for (let i = 0; i < 30; i++) canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 1 }));
        const resized = changes.takeRecords().length;
        changes.disconnect();
        const immediate = count;
        await new Promise(requestAnimationFrame);
        delete ctx.clearRect;
        return { immediate, count, resized };
    });
    assert.deepEqual(paints, { immediate: 0, count: 1, resized: 0 });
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
