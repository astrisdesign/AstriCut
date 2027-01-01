import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';

export async function displayUnitsCase(page, sim, machineFile) {
    const click = (selector) => page.locator(selector).click();
    const value = (id) => page.locator('#' + id).inputValue();
    const text = (id) => page.locator('#' + id).innerText();
    const toggle = () => click('#display-units');
    async function checkCopy() {
        const xyz = await Promise.all(['wx', 'wy', 'wz'].map(value));
        await click('#copy-xyz');
        assert.equal(await page.evaluate(() => window.copiedXYZ), xyz.join(' '));
    }
    // Packaged simulator windows run in parallel and share the OS clipboard.
    await page.evaluate(() => {
        navigator.clipboard.writeText = async text => { window.copiedXYZ = text; };
    });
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
        for (const [width, height] of [[1440,900],[540,410],[800,630]]) {
            await page.setViewportSize({ width, height });
            await page.screenshot({ path: shots + '/units-' + unit + '-' + width + '.png' });
            await click('#close-settings');
            await page.locator('#copy-xyz').scrollIntoViewIfNeeded();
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
    assert.equal(await value('wx'), '-0.05906');
    assert.match(await page.locator('#offset').getAttribute('title'), /in$/);
    // The longest readings fit at every width: a cut-off digit is a wrong position.
    const viewport = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    for (const width of [1600, 1440, 1200, 986, 900, 800, 700, 620, 561, 480, 400]) {
        await page.setViewportSize({ width, height: 700 });
        const copy = await page.locator('#copy-xyz').boundingBox();
        const z = await page.locator('[data-zero="Z"]').boundingBox();
        assert(copy.x >= z.x + z.width && copy.x + copy.width <= width, 'copy placement at ' + width);
        assert.deepEqual(await page.evaluate(() => ['wx', 'wy', 'wz'].filter((id) => {
            const field = document.getElementById(id), was = field.value;
            field.value = '-48.11024';
            // Both widths are rounded, so 1 px is not a cut-off digit.
            const cut = field.scrollWidth > field.clientWidth + 1;
            field.value = was;
            return cut;
        })), [], 'reading cut off at ' + width);
    }
    await page.setViewportSize(viewport);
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
    // 0.254 mm is not a whole number of steps: the machine stops at -1.750.
    await page.waitForFunction(() => document.querySelector('#wx').value === '-0.06890');
    await checkCopy();
    await page.locator('#clear').evaluate((button) => button.click());
    await sim.refresh?.();
    assert(sim.trace.lines.some(line => /^\$J=G91 G21 X-0\.254 /.test(line)));
    await toggle();
    assert.equal(await value('wx'), '-1.750');
    await checkCopy();
    await click('[data-jog="X−"]');
    // Cleared traffic does not come back with the next line.
    await page.waitForFunction(() => document.querySelector('#log').textContent.split('$J=').length === 2);
    await page.waitForFunction(() => /^-2\.01[23]$/.test(document.querySelector('#wx').value));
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
    // Grbl reports the work zero only now and then. Until it has, the readout shows no
    // position, never the machine position under a work system's name.
    await page.locator('#wx').fill('50');
    await page.locator('#wx').press('Enter');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /^50\.0+$/.test(document.querySelector('#wx').value));
    await checkCopy();
    await page.locator('#wcs').selectOption('Machine');
    assert.notEqual(await value('wx'), '50.000');
    await checkCopy();
    await page.locator('#wcs').selectOption('G54');
    await click('#connect');
    await page.waitForFunction(() => document.querySelector('#machine').textContent === 'Disconnected');
    await page.evaluate(() => {
        window.readings = new Set();
        new MutationObserver(() => window.readings.add(document.querySelector('#wx').value))
            .observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await sim.delayWorkZero();
    await click('#connect');
    await page.waitForFunction(() => document.querySelector('#machine').textContent === 'Idle' && /^50\.0+$/.test(document.querySelector('#wx').value));
    await page.waitForTimeout(1500);
    assert.deepEqual(await page.evaluate(() => [...window.readings]), ['50.000', '—']);
}
