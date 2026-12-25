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
        await click('[data-probe="' + kind + '"]');
    };
    const dialogs = [];
    page.on('dialog', (dialog) => {
        dialogs.push(dialog.message());
        dialog.accept();
    });
    const shots = async (name) => {
        const directory = process.env.ASTRICUT_SCREENSHOTS;
        if (!directory) return;
        await mkdir(directory, { recursive: true });
        for (const [width, height] of [
            [1440, 900],
            [800, 630],
        ]) {
            await page.setViewportSize({ width, height });
            await page.evaluate(() => {
                window.scrollTo(0, 0);
                document.querySelector('aside').scrollTop = 0;
            });
            await page.screenshot({
                path: directory + '/' + name + '-' + width + '.png',
            });
        }
    };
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
    assert.equal(await page.locator('#armed').count(), 0);
    assert(await page.locator('[data-probe=measure]').isDisabled());
    await click('#home');
    await waitText('probe-note', 'Homed');
    assert(sim.trace.lines.includes('$H'));
    assert(await page.locator('[data-probe=measure]').isDisabled());
    for (const cog of await page.locator('.cog').all()) {
        const expected = (await cog.getAttribute('title')).replace(
            / settings$/,
            '',
        );
        await cog.click();
        assert.equal(await page.locator('#page').inputValue(), expected);
        await click('#close-settings');
    }
    await click('[title="Tool offset settings"]');
    await click('#capture');
    assert.equal(
        await page.evaluate(
            () => JSON.parse(localStorage.getItem('astricut.sim.setter')).x,
        ),
        -1.5,
    );
    await shots('settings');
    await page.reload();
    await waitText('machine', 'Idle');
    await click('[title="Tool offset settings"]');
    await waitText('setter-position', 'X -1.500');
    assert(await page.locator('#capture').isDisabled());
    await click('#close-settings');
    await click('#home');
    await waitText('probe-note', 'Homed');
    await click('[title="Tool offset settings"]');
    await click('#close-settings');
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
    // Tool offset D = work Z zero − BitSetter trip, both machine Z.
    // The tip lands on the work plane when work zero − trip stays D, so with
    // the simulated sensor that invariant is the physical plane.
    const offsets = sim.trace.offsets;
    const zero = () => offsets[0].Z;
    const writes = () => sim.trace.lines.filter((l) => l.startsWith('G10'));
    const border = async () =>
        (await page.locator('#offset-field').getAttribute('class'))
            .trim()
            .split(' ')
            .at(-1);
    const offset = () => page.locator('#offset').inputValue();
    const settle = async (test, label) => {
        for (let i = 0; i < 100 && !test(); i++) await page.waitForTimeout(50);
        assert(test(), label);
    };
    const retract = async () => {
        const z = (await page.locator('#position').innerText()).match(
            /Z (-?[\d.]+)/,
        )[1];
        await click('[data-jog="Z+"]');
        await waitText('position', 'Z ' + (Number(z) + 1).toFixed(3));
        await page.waitForFunction(
            () => document.getElementById('machine').textContent === 'Idle',
        );
    };
    const untouched = JSON.stringify([
        offsets[0].X,
        offsets[0].Y,
        offsets.slice(1),
    ]);
    assert.equal(await page.locator('#armed').count(), 0);
    assert(await page.locator('[data-probe=update]').isDisabled());
    assert.equal(
        await page.locator('[data-probe=update]').getAttribute('title'),
        'Measure Offset first',
    );
    assert.equal(await offset(), '');
    // Measure Offset records D and leaves the work system alone.
    let count = writes().length;
    const start = zero();
    await measure('measure');
    await waitText('probe-note', 'Offset measured');
    assert.equal(await offset(), '2.000');
    assert.equal(await border(), 'fresh');
    assert.equal(writes().length, count);
    assert.equal(zero(), start);
    // Longer, shorter, then a successive change: one work Z write each, the
    // stored offset recomputed against the corrected zero.
    await retract();
    await click('[title="Tool offset settings"]');
    await page.locator('#setter-z').fill('-32');
    await click('#save-setter');
    await click('#close-settings');
    for (const trip of [-32.25, -3.0, -3.8, -3.2]) {
        if (trip !== -32.25) await retract();
        sensor.trip = trip;
        count = writes().length;
        await measure('update');
        await waitText('probe-note', 'Work Z updated');
        await settle(
            () => Math.abs(zero() - trip - 2) < 0.001,
            'plane kept for trip ' + trip,
        );
        assert.equal(writes().length, count + 1);
        assert.equal(writes().at(-1), 'G10 L20 P0 Z-2.040');
        await waitText('wz', '-2.040');
        assert.equal(await offset(), '2.000');
        assert.equal(await border(), 'fresh');
    }
    await retract();
    await click('[title="Tool offset settings"]');
    await page.locator('#setter-z').fill('-1.5');
    await click('#save-setter');
    await click('#close-settings');
    // Zeroing Z makes the offset stale; measuring again makes it fresh.
    await click('[data-zero="Z"]');
    await waitText('wz', '0.000');
    await settle(() => Math.abs(zero() + 2.24) < 0.001, 'Z zeroed');
    assert.equal(await border(), 'stale');
    await waitText('tool-state', 'Stale');
    count = writes().length;
    await measure('measure');
    await waitText('probe-note', 'Offset measured');
    assert.equal(await offset(), '0.960');
    assert.equal(await border(), 'fresh');
    assert.equal(writes().length, count);
    await shots('tool-fresh');
    // A typed offset is kept but never shown as measured.
    await retract();
    await page.locator('#offset').fill('1.25');
    await page.locator('#offset').press('Enter');
    assert.equal(await offset(), '1.250');
    assert.equal(await border(), 'stale');
    await page.waitForFunction(
        () => document.getElementById('tool-state').textContent === '',
    );
    assert.equal(writes().length, count);
    const hint = 'Offset must be a number within ±300 mm';
    assert.equal(await page.locator('#offset').getAttribute('title'), hint);
    for (const invalid of ['abc', '301', '-301', '0x20']) {
        await page.locator('#offset').fill(invalid);
        await page.locator('#offset').press('Enter');
        assert.equal(await offset(), '1.250');
        assert(!(await page.locator('body').innerText()).includes(hint));
    }
    await shots('tool-stale');
    // Update Tool from a typed baseline asks first and stays unmeasured.
    sensor.trip = -3.0;
    const asked = dialogs.length;
    await measure('update');
    await waitText('probe-note', 'Work Z updated');
    await settle(() => Math.abs(zero() + 1.75) < 0.001, 'typed baseline');
    assert.equal(dialogs.length, asked + 1);
    assert.match(dialogs.at(-1), /not measured after the last Z zero/);
    assert.equal(await offset(), '1.250');
    assert.equal(await border(), 'stale');
    // Another work system or another XY blocks Update Tool.
    await retract();
    await page.locator('#wcs').selectOption('G55');
    await page.waitForFunction(
        () =>
            document.querySelector('[data-probe=update]').title ===
            'Offset is for G54',
    );
    await page.locator('#wcs').selectOption('G54');
    await click('[data-jog="X−"]');
    await waitText('position', 'X -2.500');
    await measure('update');
    await waitText('probe-note', 'Work Z updated');
    await retract();
    const path = sim.trace.lines
        .filter((line) => /G53|G38/.test(line))
        .slice(-3);
    assert.deepEqual(path, [
        'G53 G0 Z-1.5',
        'G53 G0 X-1.5 Y-1.5',
        'G21 G91 G38.2 Z-3.000 F75',
    ]);
    // A failed probe writes no work Z.
    count = writes().length;
    const before = zero();
    await click('[title="Tool offset settings"]');
    await page.locator('#stroke').fill('0.2');
    await click('#close-settings');
    await measure('update');
    await waitText('machine', 'Fault');
    await page.waitForTimeout(300);
    assert.equal(writes().length, count);
    assert.equal(zero(), before);
    assert.equal(await offset(), '1.250');
    assert.equal(
        JSON.stringify([offsets[0].X, offsets[0].Y, offsets.slice(1)]),
        untouched,
    );
    await click('[title="Tool offset settings"]');
    await page.locator('#stroke').fill('3');
    await click('#close-settings');
    await click('#home');
    await waitText('probe-note', 'Homed');
    await click('#stop');
    assert(await page.locator('#run').isDisabled());
    await click('#home');
    await waitText('probe-note', 'Homed');
    await page.locator('#file').setInputFiles({
        name: 'change.nc',
        mimeType: 'text/plain',
        buffer: Buffer.from('G21 G90\nT2 M06\nG1 X2 F100'),
    });
    await waitText('job', 'Embedded M6');
    assert(await page.locator('#run').isDisabled());
    await page.locator('#file').setInputFiles('fixtures/terraces.nc');
    await waitText('bounds', '18.00 mm');
    await shots('workstation');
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
    await waitText('probe-note', 'Homed');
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
