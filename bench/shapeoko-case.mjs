import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

import { readFileSync } from 'node:fs';

export async function setupCase(page, sim, sensor, machineFile) {
    const click = (selector) => page.locator(selector).click();
    const waitText = async (id, text) => {
        try {
            await page.waitForFunction(
                ([id, text]) =>
                    (document.getElementById(id).value ?? document.getElementById(id).textContent).includes(text),
                [id, text],
            );
            await sim.refresh?.();
        } catch {
            throw Error(
                id +
                    ' expected ' +
                    text +
                    ', observed ' +
                    (await page.locator('#' + id).evaluate((el) => el.value ?? el.textContent)) +
                    '; commands ' +
                    sim.trace.lines
                        .filter((s) => !s.startsWith('$G'))
                        .slice(-8)
                        .join(', '),
            );
        }
    };
    const dialogs = [];
    // Confirm holds the focus, so Enter accepts.
    const accept = async () => {
        dialogs.push(await page.locator('#ask-text').innerText());
        await page.keyboard.press('Enter');
    };
    const measure = async (kind) => {
        await click('[data-probe="' + kind + '"]');
        await accept();
    };
    const home = async () => {
        await click('#home');
        await accept();
    };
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
    await home();
    await waitText('probe-note', 'Homed');
    assert(sim.trace.lines.includes('$H'));
    await page.locator('[data-probe=measure]:enabled').waitFor();
    await page.keyboard.press('4');
    assert.equal(await page.locator('#jog-speed').inputValue(), 'Rapid');
    await page.keyboard.press('j');
    assert.equal(await page.locator('#jog-mode').innerText(), 'Step');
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
    await waitText('setter-position', 'X -1.500');
    assert.equal(JSON.parse(readFileSync(machineFile, 'utf8')).bitSetter.x, -1.5);
    await shots('settings');
    await page.reload();
    await waitText('machine', 'Idle');
    await click('[title="Tool offset settings"]');
    await waitText('setter-position', 'X -1.500');
    assert(await page.locator('#capture').isDisabled());
    await click('#close-settings');
    await home();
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
    await page.keyboard.press('4');
    await click('summary:text("Job overrides")');
    const override = (name) => page.locator('[data-override="' + name + 'Override"]');
    const reports = async (name, percent) => {
        for (let i = 0; i < 60; i++) {
            await sim.refresh?.();
            if (sim.trace.overrides[name] === percent && await override(name).inputValue() === percent + '%') return;
            await page.waitForTimeout(50);
        }
        throw Error(name + ' override expected ' + percent + ', controller ' + sim.trace.overrides[name] + ', shown ' + await override(name).inputValue());
    };
    // Typed percentages, rounded into what the controller accepts.
    for (const [name, typed, percent] of [
        ['feed', '137', 137], ['feed', '5', 10], ['feed', '900%', 200], ['feed', '62.4', 62],
        ['spindle', '83', 83], ['spindle', '999', 200], ['rapid', '40', 50], ['rapid', '1', 25],
    ]) {
        await override(name).fill(typed);
        await override(name).press('Enter');
        await reports(name, percent);
        if (name === 'feed' && percent === 10) {
            // 137 to 10 needs twelve coarse decrements. Grbl combined two of them.
            assert(sim.trace.realtime.filter((b) => b === 0x92).length >= 13);
        }
    }
    // Leaving the field applies it, Escape and nonsense do not.
    await override('feed').fill('90');
    await override('spindle').click();
    await reports('feed', 90);
    for (const [typed, key] of [['150', 'Escape'], ['abc', 'Enter'], ['', 'Enter']]) {
        await override('feed').fill(typed);
        await override('feed').press(key);
        await page.waitForTimeout(400);
        await reports('feed', 90);
    }
    // A second value before the first has been reported still lands exactly.
    await override('feed').fill('180');
    await override('feed').press('Enter');
    await page.waitForTimeout(110);
    await override('feed').fill('43');
    await override('feed').press('Enter');
    await reports('feed', 43);
    for (const name of ['feed', 'rapid', 'spindle']) {
        const menu = page.locator('[data-presets="' + name + 'Override"]');
        await menu.selectOption('25');
        await reports(name, 25);
        await menu.selectOption('100');
        await reports(name, 100);
    }
    await shots('overrides');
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
    const zero = () => sim.trace.offsets[0].Z;
    const writes = () => sim.trace.lines.filter((l) => l.startsWith('G10'));
    const border = async () =>
        (await page.locator('#offset-field').getAttribute('class'))
            .trim()
            .split(' ')
            .at(-1);
    const offset = () => page.locator('#offset').inputValue();
    const settle = async (test, label) => {
        for (let i = 0; i < 100 && !test(); i++) { await page.waitForTimeout(50); await sim.refresh?.(); }
        assert(test(), label);
    };
    // The cycle ends by itself at the clearance height, off the switch.
    const retracted = async () => {
        assert.match(await page.locator('#position').innerText(), /Z -(1\.500|5\.000) /);
        await page.locator('[data-probe=measure]:enabled').waitFor();
        assert(sim.trace.lines.filter((line) => /^G53 G0 Z/.test(line)).at(-1).match(/Z-(1\.5|5)$/));
    };
    const untouched = JSON.stringify([
        sim.trace.offsets[0].X,
        sim.trace.offsets[0].Y,
        sim.trace.offsets.slice(1),
    ]);
    assert.equal(await page.locator('#armed').count(), 0);
    assert(await page.locator('[data-probe=update]').isDisabled());
    assert.equal(
        await page.locator('[data-probe=update]').getAttribute('title'),
        'Measure Offset first',
    );
    assert.equal(await offset(), '');
    // Measure Offset records D and leaves the work system alone.
    const runInchFile = async (name) => {
        await page.locator('#file').setInputFiles({
            name,
            mimeType: 'text/plain',
            buffer: Buffer.from('G20 G90\nG0 X0\nM5'),
        });
        await waitText('name', name);
        await click('#run');
        await waitText('job', 'Finished');
        assert.match(await page.locator('#progress').innerText(), /^Line (\d+) of \1 · 100%$/);
        await waitText('units', 'G20');
    };
    // Escape leaves the machine alone.
    for (const kind of ['measure']) {
        const sent = sim.trace.lines.filter((line) => line !== '$G').length;
        await click('[data-probe="' + kind + '"]');
        assert.match(await page.locator('#ask-text').innerText(), /Z zero does not change/);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(300);
        assert.equal(sim.trace.lines.filter((line) => line !== '$G').length, sent);
    }
    const homesBeforeFiles = sim.trace.lines.filter((line) => line === '$H').length;
    await runInchFile('inch-first.nc');
    sensor.trip = -103.5;
    let count = writes().length;
    const start = zero();
    await measure('measure');
    await waitText('probe-note', 'Offset measured');
    await waitText('units', 'G20');
    assert.equal(await offset(), '102.000');
    assert.equal(await border(), 'fresh');
    assert.equal(writes().length, count);
    assert.equal(zero(), start);
    // Longer, shorter, then a successive change: one work Z write each, the
    // stored offset recomputed against the corrected zero.
    await retracted();
    await click('[title="Tool offset settings"]');
    await page.locator('#setter-z').fill('-32');
    await click('#save-setter');
    await click('#close-settings');
    for (const trip of [-132.25, -154.8, -103.0, -103.8, -103.2]) {
        if (trip === -154.8) {
            await runInchFile('inch-second.nc');
            assert.equal(sim.trace.lines.filter((line) => line === '$H').length, homesBeforeFiles);
        }
        sensor.trip = trip;
        count = writes().length;
        const sent = sim.trace.lines.length;
        await measure('update');
        await waitText('probe-note', 'Work Z updated');
        await settle(
            () => Math.abs(zero() - trip - 102) < 0.001,
            'plane kept for trip ' + trip,
        );
        await waitText('units', 'G20');
        assert.match(dialogs.at(-1), /update Z zero in G54\? Confirm the new tool is fitted/);
        assert(sim.trace.lines.lastIndexOf('G20') > sim.trace.lines.lastIndexOf(writes().at(-1)));
        assert.equal(writes().length, count + 1);
        assert.equal(writes().at(-1), 'G10 L20 P0 Z-102.081');
        // Already over the BitSetter: a traverse that goes nowhere costs seconds.
        assert(!sim.trace.lines.slice(sent).some((line) => line.startsWith('G53 G0 X')));
        if (trip === -154.8)
            assert(sim.trace.lines.includes('G91 G38.2 Z-4.000 F100'));
        await retracted();
        assert.equal(await offset(), '102.000');
        assert.equal(await border(), 'fresh');
    }
    // The G20 that ends the cycle must not leave jogging waiting for a reply.
    await page.keyboard.press('j');
    const jogs = () => sim.trace.lines.filter((line) => line.startsWith('$J=')).length;
    for (const key of ['PageDown', 'PageUp', 'PageDown', 'PageUp']) {
        const sent = jogs();
        await page.keyboard.down(key);
        // Down for longer than up: within 0.02 mm of the limit the app rightly sends no jog.
        await page.waitForTimeout(key === 'PageDown' ? 700 : 450);
        await sim.refresh?.();
        assert.equal(jogs(), sent + 1, key + ' starts while it is held');
        await page.keyboard.up(key);
        await page.waitForTimeout(300);
    }
    await page.keyboard.down('PageUp');
    await waitText('position', 'Z -1.500');
    await page.keyboard.up('PageUp');
    await page.keyboard.press('j');
    await retracted();
    await click('[title="Tool offset settings"]');
    await page.locator('#setter-z').fill('-1.5');
    await click('#save-setter');
    await click('#close-settings');
    // Zeroing Z makes the offset stale; measuring again makes it fresh.
    await click('[data-zero="Z"]');
    await waitText('wz', '0.000');
    await settle(() => Math.abs(zero() + 1.5) < 0.001, 'Z zeroed');
    assert.equal(await border(), 'stale');
    await waitText('tool-state', 'Stale');
    count = writes().length;
    await measure('measure');
    await waitText('probe-note', 'Offset measured');
    assert.equal(await offset(), '101.700');
    assert.equal(await border(), 'fresh');
    assert.equal(writes().length, count);
    await shots('tool-fresh');
    // A typed offset is kept but never shown as measured.
    await retracted();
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
    sensor.trip = -103.0;
    const asked = dialogs.length;
    await measure('update');
    await waitText('probe-note', 'Work Z updated');
    await settle(() => Math.abs(zero() + 101.75) < 0.001, 'typed baseline');
    assert.equal(dialogs.length, asked + 1);
    assert.match(dialogs.at(-1), /not measured after the last Z zero/);
    assert.equal(await offset(), '1.250');
    assert.equal(await border(), 'stale');
    // Another work system or another XY blocks Update Tool.
    await retracted();
    await page.locator('#wcs').selectOption('G55');
    await page.waitForFunction(
        () =>
            document.querySelector('[data-probe=update]').title ===
            'Offset is for G54',
    );
    await page.locator('#wcs').selectOption('G54');
    await click('[data-jog="X−"]');
    await waitText('position', 'X -4.037'); // 2.540 mm, on the nearest step
    const jogged = sim.trace.lines.length;
    await measure('update');
    // The note still reads "Work Z updated" from the last cycle until this one starts.
    await settle(() => sim.trace.lines.slice(jogged).includes('G53 G0 X-1.5 Y-1.5'), 'traverse');
    await waitText('probe-note', 'Work Z updated');
    await retracted();
    const path = sim.trace.lines
        .filter((line) => /G53|G38/.test(line))
        .slice(-7);
    assert.deepEqual(path, [
        'G53 G0 Z-1.5',
        'G53 G0 X-1.5 Y-1.5',
        'G53 G0 Z-1.5',
        'G91 G38.2 Z-153.500 F800',
        'G53 G0 Z-99.719',
        'G91 G38.2 Z-5.300 F100',
        'G53 G0 Z-1.5',
    ]);
    // A failed probe writes no work Z.
    count = writes().length;
    const before = zero();
    sensor.slowTrip = -160;
    await measure('update');
    await waitText('machine', 'Fault');
    await waitText('job', 'Probe fail');
    await page.waitForTimeout(300);
    assert.equal(writes().length, count);
    assert.equal(zero(), before);
    assert.equal(await offset(), '1.250');
    assert.equal(
        JSON.stringify([sim.trace.offsets[0].X, sim.trace.offsets[0].Y, sim.trace.offsets.slice(1)]),
        untouched,
    );
    delete sensor.slowTrip;
    // Jogging is available at once, although the probe left a line queued.
    await page.keyboard.press('ArrowLeft');
    await settle(() => sim.trace.lines.at(-1) !== undefined && sim.trace.lines.filter((line) => line !== '$G').at(-1).startsWith('$J='), 'jog after a failed probe');
    assert(sim.trace.lines.includes('$X'));
    await waitText('machine', 'Idle');
    await home();
    await waitText('probe-note', 'Homed');
    // The saved position now misses the physical switch by 3.5 mm.
    sensor.x = -5;
    const beforeMiss = sim.trace.lines.length;
    await measure('update');
    await waitText('machine', 'Fault');
    await waitText('job', 'Probe fail');
    assert(sim.trace.lines.slice(beforeMiss).some((line) => line.includes('F800')));
    assert(!sim.trace.lines.slice(beforeMiss).some((line) => line.includes('F100')));
    assert.equal(writes().length, count);
    assert.equal(zero(), before);
    sensor.x = -1.5;
    await home();
    await waitText('probe-note', 'Homed');
    await click('#stop');
    await waitText('job', 'Stopped');
    await waitText('machine', 'Idle');
    await home();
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
    await home();
    await waitText('probe-note', 'Homed');
    await click('#run');
    await page.waitForFunction(
        () => document.getElementById('run').textContent === 'Pause',
    );
    await shots('running');
    await page.waitForFunction(() => /^Line [1-9]/.test(document.getElementById('progress').textContent));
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
    assert(await page.locator('#run').isEnabled());
    assert(await page.locator('#error-detail').isHidden());
    assert.equal(await page.locator('#job').innerText(), 'Stopped');
    assert.match(await page.locator('#progress').innerText(), /^Line [1-9]\d* of \d+ · /);
    // A finished job that leaves the tool low says both.
    await home();
    await waitText('probe-note', 'Homed');
    await page.locator('#file').setInputFiles({
        name: 'low.nc',
        mimeType: 'text/plain',
        buffer: Buffer.from('G21 G90\nS1000 M3\nG4 P0.01\nG53 G0 Z-100\nM5'),
    });
    await waitText('name', 'low.nc');
    const top = Number(await page.locator('#wz').inputValue());
    if (top < 20) {
        await page.locator('#command').fill('G10 L20 P0 Z100');
        await page.locator('#send').click();
        await page.waitForFunction(() => Number(document.getElementById('wz').value) === 100);
    }
    await click('#run');
    await waitText('job', 'Finished · Raise work Z');
}
