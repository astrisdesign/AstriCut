import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

export async function setupCase(page, sim, sensor) {
    const click = (selector) => page.locator(selector).click();
    const waitText = async (id, text) => {
        try {
            await page.waitForFunction(
                ([id, text]) =>
                    document.getElementById(id).textContent.includes(text),
                [id, text],
            );
        } catch {
            throw Error(
                id +
                    ' expected ' +
                    text +
                    ', observed ' +
                    (await page.locator('#' + id).innerText()) +
                    '; commands ' +
                    sim.trace.lines
                        .filter((s) => !s.startsWith('$G'))
                        .slice(-8)
                        .join(', '),
            );
        }
    };
    const measure = async (kind) => {
        await page.locator('#armed').check();
        await click('[data-probe="' + kind + '"]');
    };
    page.on('dialog', (dialog) => dialog.accept());
    await page.locator('#file').setInputFiles('fixtures/terraces.nc');
    await waitText('bounds', '18.00 mm');
    const canvas = page.locator('#preview');
    const pixels = () => canvas.evaluate((c) => c.toDataURL());
    const original = await pixels();
    for (const name of ['Top', 'Front', 'Right']) {
        await click('[data-view="' + name + '"]');
        assert.notEqual(await pixels(), original);
    }
    await click('[data-view="Iso"]');
    const box = await canvas.boundingBox();
    const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
    for (const gesture of ['orbit', 'pan', 'zoom']) {
        const before = await pixels();
        await page.mouse.move(x, y);
        if (gesture === 'zoom') await page.mouse.wheel(0, -180);
        else {
            if (gesture === 'pan') await page.keyboard.down('Shift');
            await page.mouse.down();
            await page.mouse.move(x + 36, y + 20);
            await page.mouse.up();
            if (gesture === 'pan') await page.keyboard.up('Shift');
        }
        await page.waitForFunction(
            (before) =>
                document.querySelector('#preview').toDataURL() !== before,
            before,
        );
    }
    await click('[data-view="Fit"]');
    await click('[data-view="Iso"]');
    assert.equal(await pixels(), original);
    await click('summary:text("Probe & tool change")');
    await page.locator('#armed').check();
    assert(await page.locator('[data-probe=reference]').isDisabled());
    await click('#home');
    await waitText('probe-note', 'Homed.');
    assert(sim.trace.lines.includes('$H'));
    for (const workspace of ['G55', 'G54']) {
        await page.locator('#wcs').selectOption(workspace);
        await page.waitForFunction(
            (w) => document.getElementById('wcs').value === w,
            workspace,
        );
    }
    await click('summary:text("Job overrides")');
    for (const [name, percent, byte] of [
        ['feed', '110', 145],
        ['rapid', '50', 150],
        ['spindle', '110', 154],
    ]) {
        await page
            .locator('[data-override="' + name + 'Override"]')
            .selectOption(percent);
        await page.waitForTimeout(500);
        assert(sim.trace.realtime.includes(byte), name + ' realtime override');
        await page
            .locator('[data-override="' + name + 'Override"]')
            .selectOption('100');
    }
    await click('summary:text("Job overrides")');
    for (const axes of ['X', 'Y', 'Z', 'XYZ']) {
        await click('[data-zero="' + axes + '"]');
        await page.waitForTimeout(100);
        assert(
            sim.trace.lines.includes(
                'G10 L20 P0 ' + [...axes].map((a) => a + '0').join(' '),
            ),
        );
    }
    await waitText('wz', '0.000');
    await measure('reference');
    await waitText('probe-note', 'Reference trip -3.500');
    await page.locator('#armed').check();
    assert(await page.locator('[data-probe=change]').isDisabled());
    await click('[data-jog="Z+"]');
    await waitText('position', '-2.540');
    sensor.trip = -3.0;
    await measure('change');
    await waitText('probe-note', 'Contact at -3.000');
    await click('#apply');
    await waitText('wz', '-2.040');
    await click('[data-jog="Z+"]');
    await waitText('position', '-2.040');
    await page.locator('#plate').fill('1.5');
    await measure('plate');
    await waitText('probe-note', 'Contact at -3.000');
    await click('#apply');
    await waitText('wz', '1.460');
    await click('[data-jog="Z+"]');
    await waitText('position', '-2.040');
    await page.locator('#stroke').fill('0.2');
    await measure('reference');
    await waitText('machine', 'Fault');
    assert(await page.locator('#apply').isDisabled());
    await click('#home');
    await waitText('probe-note', 'Homed.');
    await click('#stop');
    assert(await page.locator('#run').isDisabled());
    await click('#home');
    await waitText('probe-note', 'Homed.');
    await page.locator('#file').setInputFiles({
        name: 'change.nc',
        mimeType: 'text/plain',
        buffer: Buffer.from('G21 G90\nT2 M06\nG1 X2 F100'),
    });
    await waitText('job', 'Embedded M6');
    assert(await page.locator('#run').isDisabled());
    await page.locator('#file').setInputFiles('fixtures/terraces.nc');
    await waitText('bounds', '18.00 mm');
    const shots = async (name, open) => {
        const directory = process.env.ASTRICUT_SCREENSHOTS;
        if (!directory) return;
        await mkdir(directory, { recursive: true });
        for (const [width, height] of [
            [1440, 900],
            [800, 630],
        ]) {
            await page.setViewportSize({ width, height });
            if (open && width === 800)
                await click('summary:text("Probe & tool change")');
            await page.evaluate(() => {
                window.scrollTo(0, 0);
                document.querySelector('aside').scrollTop = 0;
            });
            await page.screenshot({
                path: directory + '/' + name + '-' + width + '.png',
            });
        }
    };
    await shots('workstation', true);
    const program = Array.from(
        { length: 130 },
        (_, i) => 'G1 X' + i + ' F100',
    ).join('\n');
    await page.locator('#file').setInputFiles({
        name: 'stop.nc',
        mimeType: 'text/plain',
        buffer: Buffer.from(program),
    });
    await waitText('name', 'stop.nc');
    await page.evaluate(() => {
        document.getElementById('run').click();
        document.getElementById('stop').click();
    });
    await page.waitForTimeout(350);
    assert.equal(
        sim.trace.lines.filter((line) => line.startsWith('G1 X')).length,
        0,
    );
    await click('#home');
    await waitText('probe-note', 'Homed.');
    await click('#run');
    await page.waitForFunction(
        () => document.getElementById('run').textContent === 'Pause',
    );
    await shots('running');
    const priorResets = sim.trace.realtime.filter((b) => b === 24).length;
    await click('#stop');
    await page.waitForTimeout(350);
    assert(sim.trace.realtime.filter((b) => b === 24).length > priorResets);
    const sent = sim.trace.lines.filter((line) =>
        line.startsWith('G1 X'),
    ).length;
    await page.waitForTimeout(350);
    assert.equal(
        sim.trace.lines.filter((line) => line.startsWith('G1 X')).length,
        sent,
    );
    assert(sent < 130);
    assert(await page.locator('#run').isDisabled());
}
