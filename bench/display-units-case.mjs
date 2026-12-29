import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';

export async function displayUnitsCase(page, sim, machineFile) {
    const click = (selector) => page.locator(selector).click();
    const value = (id) => page.locator('#' + id).inputValue();
    const text = (id) => page.locator('#' + id).innerText();
    const toggle = () => click('#display-units');
    const motion = () => sim.trace.lines.filter(line => /^(G|\$J)/.test(line));
    await click('#home');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#probe-note').textContent === 'Homed');
    await page.locator('#offset').fill('12.7');
    await page.locator('#offset').press('Enter');
    await click('[title="Tool offset settings"]');
    // Typing right after a capture wins over the captured position, which arrives later.
    await page.evaluate(() => {
        document.querySelector('#capture').click();
        for (const [axis, value] of [['x', '-25.4'], ['y', '-1222'], ['z', '-15']]) {
            const field = document.querySelector('#setter-' + axis);
            field.value = value;
            field.dispatchEvent(new Event('input', { bubbles: true }));
        }
    });
    await page.waitForFunction(() => document.querySelector('#setter-position').textContent.includes('X -1.500'));
    await click('#save-setter');
    await page.waitForFunction(() => document.querySelector('#setter-position').textContent.includes('X -25.400'));
    const initial = motion();
    const stored = () => JSON.stringify(JSON.parse(readFileSync(machineFile, 'utf8')).bitSetter);
    const initialSetter = await stored();
    const shots = process.env.ASTRICUT_SCREENSHOTS;
    async function capture(unit) {
        if (!shots) return;
        await mkdir(shots, { recursive: true });
        for (const [width, height] of [[1440,900],[800,630]]) {
            await page.setViewportSize({ width, height });
            await page.screenshot({ path: shots + '/units-' + unit + '-' + width + '.png' });
            await click('#close-settings');
            await page.screenshot({ path: shots + '/panel-' + unit + '-' + width + '.png' });
            await click('[title="Tool offset settings"]');
        }
    }
    await capture('mm');
    await toggle();
    assert.equal(await value('setter-x'), '-1');
    assert.equal(await value('offset'), '0.50000');
    assert.match(await text('setter-position'), /X -1.00000.* in/);
    assert.equal(await text('bounds'), '1.0000 × 0.5000 × 0.0000 in');
    assert.match(await text('feed-rate'), /in\/min$/);
    assert.equal(await text('jog-info'), '40 in/min');
    await page.keyboard.press('j');
    assert.equal(await text('jog-info'), 'Step 0.01 in · 40 in/min');
    assert.match(await text('position'), /X -0.05906.* in/);
    assert.equal(await text('wx'), '-0.05906');
    assert.match(await page.locator('#offset').getAttribute('title'), /in$/);
    await capture('in');
    await page.locator('#setter-x').fill('-2.125');
    for (let i = 0; i < 4; i++) {
        await toggle();
        assert.equal(await value('setter-x'), '-53.975');
        await toggle();
        assert.equal(await value('setter-x'), '-2.125');
    }
    assert.equal(await stored(), initialSetter);
    await click('#save-setter');
    await page.waitForFunction(() => document.querySelector('#setter-position').textContent.includes('X -2.12500'));
    assert(Math.abs(JSON.parse(await stored()).x + 53.975) < 1e-10);
    await click('#close-settings');
    await page.locator('#offset').fill('0.125');
    await page.locator('#offset').press('Enter');
    await toggle();
    assert.equal(await value('offset'), '3.175');
    assert.deepEqual(motion(), initial);
    await toggle();
    await page.locator('#file').setInputFiles('fixtures/metric.nc');
    await page.waitForFunction(() => document.querySelector('#name').textContent.includes('metric.nc') &&
        document.querySelector('#bounds').textContent.includes('1.0000 × 0.5000'));
    await click('[data-jog="X−"]');
    await page.waitForFunction(() => document.querySelector('#log').textContent.includes('$J='));
    await page.waitForFunction(() => document.querySelector('#wx').textContent === '-0.06906');
    await sim.refresh?.();
    assert(sim.trace.lines.some(line => /^\$J=G91 G21 X-0\.254 /.test(line)));
    await toggle();
    assert.equal(await text('wx'), '-1.754');
    await click('[data-jog="X−"]');
    await page.waitForFunction(() => document.querySelector('#wx').textContent === '-2.008');
    // Execute each original file with the opposite display unit selected.
    for (const [fixture, modal] of [['inch', 'G20'], ['metric', 'G21']]) {
        await page.locator('#file').setInputFiles('fixtures/' + fixture + '.nc');
        await page.waitForFunction(name => document.querySelector('#name').textContent === name,
            fixture + '.nc');
        const before = sim.trace.acked.length;
        await click('#run');
        await page.waitForFunction(() => document.querySelector('#job').textContent === 'Finished');
        await page.waitForFunction(mode => document.querySelector('#units').textContent.includes(mode), modal);
        const cut = sim.trace.acked.slice(before).filter(line => line.startsWith('G1 X'));
        const expected = fixture === 'inch' ? 'G1 X1 Y0 F4' : 'G1 X25.4 Y0 F100';
        assert.equal(cut[0], expected);
        await toggle();
    }
}
