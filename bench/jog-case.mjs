import assert from 'node:assert/strict';

const tools = (page, sim) => {
    const wait = (ms) => page.waitForTimeout(ms);
    const machine = () => page.locator('#machine').innerText();
    const until = async (fn, label) => {
        for (let i = 0; i < 100; i++) {
            await sim.refresh?.();
            if (await fn()) return;
            await wait(50);
        }
        throw Error('Timed out: ' + label + '; last ' + sim.trace.lines.filter((l) => l !== '$G').slice(-5).join(' | '));
    };
    const jogs = () => sim.trace.lines.filter((l) => l.startsWith('$J='));
    const cancels = () => sim.trace.realtime.filter((b) => b === 133).length;
    const settled = async () => {
        await wait(400);
        await until(async () => (await machine()) === 'Idle', 'Idle');
    };
    const home = async () => {
        await page.keyboard.press('Home');
        await page.locator('#ask').waitFor();
        await page.keyboard.press('Enter');
        await until(async () => (await page.locator('#probe-note').innerText()) === 'Homed', 'homed');
    };
    const tap = async (key) => {
        const before = jogs().length;
        await page.keyboard.press(key);
        await until(() => jogs().length > before, key + ' jog');
        await settled();
        assert.equal(jogs().length, before + 1, key + ' sends one step');
        return jogs().at(-1);
    };
    return { wait, machine, until, jogs, cancels, settled, home, tap };
};

export async function jogCase(page, sim, sensor) {
    const { wait, until, jogs, cancels, settled, home } = tools(page, sim);
    const down = (key) => page.keyboard.down(key), up = (key) => page.keyboard.up(key);
    // Unreferenced: a hold gives one step and an explanation.
    await down('ArrowLeft');
    await wait(700);
    await up('ArrowLeft');
    await until(() => jogs().length === 1, 'single step');
    assert.match(await page.locator('#job').innerText(), /Home the machine to jog continuously/);
    await settled();
    await home();
    // Referenced: the hold runs to the limit and stops on release.
    await down('ArrowLeft');
    await until(() => jogs().at(-1) === '$J=G53 G90 G21 X-1237.000 F1016', 'held jog');
    await wait(900);
    assert.equal(cancels(), 0, 'the watchdog leaves a held key alone');
    await up('ArrowLeft');
    await until(() => cancels() === 1, 'release cancels');
    await settled();
    const x = Number((await page.locator('#position').innerText()).match(/X (-?[\d.]+)/)[1]);
    assert(x < -8 && x > -60, 'stopped part way, at ' + x);
    // Two arrows jog at 45 degrees. Dropping one continues along the other.
    await down('ArrowLeft');
    await down('ArrowDown');
    await until(() => /^\$J=G91 G21 X-0\.254 Y-0\.254 /.test(jogs().at(-1)), 'diagonal step');
    await until(() => /^\$J=G53 G90 G21 X-[\d.]+ Y-1237\.000 F1016$|^\$J=G53 G90 G21 X-1237\.000 Y-[\d.]+ F1016$/.test(jogs().at(-1)), 'diagonal hold');
    await up('ArrowLeft');
    await until(() => /^\$J=G53 G90 G21 Y-1237\.000 /.test(jogs().at(-1)), 'remaining axis');
    let count = cancels();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await until(() => cancels() > count, 'focus loss cancels');
    await up('ArrowDown');
    await settled();
    // Opposite arrows cancel out.
    count = jogs().length;
    await down('ArrowLeft');
    await down('ArrowRight');
    await wait(500);
    await up('ArrowLeft');
    await up('ArrowRight');
    await settled();
    assert.equal(jogs().length, count);
    // A silent window: the server cancels by itself.
    count = cancels();
    await down('ArrowUp');
    await until(() => / Y-1\.500 /.test(jogs().at(-1)), 'held before freeze');
    const frozen = page.evaluate(() => { const end = Date.now() + 1800; while (Date.now() < end); });
    await new Promise((r) => setTimeout(r, 1100));
    await sim.refresh?.();
    assert.equal(cancels(), count + 1, 'watchdog cancel while the window is frozen');
    await frozen;
    await up('ArrowUp');
    await settled();
    // Holding a screen button behaves like holding its key.
    count = cancels();
    const box = await page.locator('[data-jog="Y−"]').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await until(() => /G53.* Y-1237\.000 /.test(jogs().at(-1)), 'held button');
    await page.mouse.up();
    await until(() => cancels() === count + 1, 'button release cancels');
    await settled();
    // Probe contact stops Z− and blocks it. Z+ still retracts.
    await down('-');
    await until(() => /^\$J=G53 G90 G21 Z-155\.000 /.test(jogs().at(-1)), 'held Z');
    count = cancels();
    sensor.contact = true;
    await until(() => cancels() > count, 'contact cancels');
    await up('-');
    await settled();
    assert(await page.locator('[data-jog="Z−"]').isDisabled());
    count = jogs().length;
    await page.keyboard.press('-');
    await wait(300);
    await sim.refresh?.();
    assert.equal(jogs().length, count);
    await page.keyboard.press('PageUp');
    await until(() => /Z0\.254 /.test(jogs().at(-1)), 'retract allowed');
    // Quick taps queue instead of being lost.
    sensor.contact = false;
    await settled();
    count = jogs().length;
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown');
    await until(() => jogs().length === count + 4, 'four steps');
}

export async function keyCase(page, sim) {
    const { wait, until, settled, home, tap, jogs } = tools(page, sim);
    const wrote = (line) => sim.trace.lines.filter((l) => l === line).length;
    await home();
    // Move clear of the home corner so every direction has room.
    await page.keyboard.press('4');
    for (const key of ['ArrowLeft', 'ArrowDown', '-']) await tap(key);
    for (const [digit, name, step, feed, zFeed] of [
        ['1', 'Micro', '0.025', '50.8', '50.8'],
        ['2', 'Slow', '0.127', '254', '254'],
        ['3', 'Normal', '0.254', '1016', '1016'],
        ['4', 'Rapid', '2.540', '5000', '3000'],
    ]) {
        await page.keyboard.press(digit);
        assert.equal(await page.locator('#jog-speed option:checked').innerText(), name);
        assert.equal(await tap('ArrowLeft'), '$J=G91 G21 X-' + step + ' F' + feed);
        assert.equal(await tap('-'), '$J=G91 G21 Z-' + step + ' F' + zFeed);
    }
    await page.keyboard.press('3');
    for (const [key, move] of [['ArrowRight', 'X0.254'], ['ArrowUp', 'Y0.254'], ['ArrowDown', 'Y-0.254'], ['+', 'Z0.254'], ['=', 'Z0.254'], ['NumpadAdd', 'Z0.254'], ['NumpadSubtract', 'Z-0.254']])
        assert.equal(await tap(key), '$J=G91 G21 ' + move + ' F1016');
    // The menu gives the keyboard back after a choice.
    await page.locator('#jog-speed').selectOption('Slow');
    assert.equal(await tap('ArrowLeft'), '$J=G91 G21 X-0.127 F254');
    // Zero keys: Enter accepts, Escape does not, nothing else gets through.
    for (const axis of ['x', 'y', 'z']) {
        const line = 'G10 L20 P0 ' + axis.toUpperCase() + '0';
        await page.keyboard.press(axis);
        await page.locator('#ask').waitFor();
        assert.match(await page.locator('#ask-text').innerText(), new RegExp('Zero ' + axis.toUpperCase() + ' in G54'));
        const count = jogs().length;
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('Escape');
        await wait(200);
        await sim.refresh?.();
        assert.equal(wrote(line), 0);
        assert.equal(jogs().length, count);
        await page.keyboard.press(axis);
        await page.locator('#ask').waitFor();
        await page.keyboard.press('Enter');
        await until(() => wrote(line) === 1, line);
        await until(async () => (await page.locator('#w' + axis).innerText()) === '0.000', axis + ' reads zero');
    }
    // Typing is not a command.
    await page.locator('#command').fill('');
    await page.locator('#command').pressSequentially('x1');
    assert(!(await page.locator('#ask').isVisible()));
    assert.equal(await page.locator('#jog-speed').inputValue(), 'Slow');
    await page.locator('#command').fill('');
    await page.locator('#command').blur();
    // Escape leaves the machine where it is.
    const homes = wrote('$H');
    await page.keyboard.press('Home');
    await page.locator('#ask').waitFor();
    await page.keyboard.press('Escape');
    await wait(200);
    await sim.refresh?.();
    assert.equal(wrote('$H'), homes);
    await page.locator('#keys-tab').click();
    assert.match(await page.locator('#key-help').innerText(), /Jog speed: Micro/);
    await settled();
}

export async function lockCase(page, sim) {
    const { until, machine, home, tap } = tools(page, sim);
    assert.match(await page.locator('#job').innerText(), /Home the machine to begin/);
    assert(await page.locator('[data-jog="X−"]').isDisabled());
    assert(await page.locator('#run').isDisabled());
    // Grbl is silent for the whole homing cycle.
    const [shown, done] = await Promise.allSettled([
        until(async () => (await machine()) === 'Homing', 'homing shown'), home(),
    ]);
    if (shown.reason || done.reason) throw shown.reason || done.reason;
    assert.equal(await machine(), 'Idle');
    assert.equal(await tap('ArrowLeft'), '$J=G91 G21 X-0.254 F1016');
}
