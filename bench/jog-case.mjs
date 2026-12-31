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
    const mode = (name) => until(async () => (await page.locator('#jog-mode').innerText()) === name, name + ' mode');
    const stopped = async (label) => {
        const at = await page.locator('#position').innerText();
        await wait(500);
        assert.equal(await page.locator('#position').innerText(), at, label);
    };
    await mode('Continuous');
    // Not homed since connecting: Go To still works, and says what is unknown.
    await page.locator('#goto-x').fill('-3');
    await page.locator('#go').click();
    assert.match(await page.locator('#ask-text').innerText(), /Not homed since connecting/);
    await page.keyboard.press('Enter');
    await until(() => jogs().at(-1) === '$J=G53 G90 G21 X-3.000 F1016', 'Go To before homing');
    await settled();
    await page.locator('#goto-x').fill('3');
    await page.locator('#go').click();
    await page.keyboard.press('Enter');
    await settled();
    await page.locator('#goto-x').fill('0');
    await page.locator('#go').click();
    await page.keyboard.press('Enter');
    await settled();
    await page.locator('#goto-x').fill('');
    await page.locator('#goto-x').blur();
    // Before homing a hold also runs, and stops on release.
    await down('ArrowLeft');
    await until(() => jogs().at(-1) === '$J=G53 G90 G21 X-1235.500 F1016', 'unreferenced hold');
    await up('ArrowLeft');
    await settled();
    await home();
    await probedJogCase(page, sim, tools(page, sim));
    await home();
    // One command per hold: no step first. It ends at the limit or on release.
    let sent = jogs().length, before = cancels();
    await down('ArrowLeft');
    await until(() => jogs().at(-1) === '$J=G53 G90 G21 X-1237.000 F1016', 'held jog');
    await wait(900);
    assert.equal(jogs().length, sent + 1, 'a hold sends one jog');
    assert.equal(cancels(), before, 'the watchdog leaves a held key alone');
    await up('ArrowLeft');
    await until(() => cancels() === before + 1, 'release cancels');
    await settled();
    const x = Number((await page.locator('#position').innerText()).match(/X (-?[\d.]+)/)[1]);
    assert(x < -8 && x > -60, 'stopped part way, at ' + x);
    // Two arrows jog at 45 degrees. Dropping one continues along the other.
    await down('ArrowLeft');
    await down('ArrowDown');
    await until(() => /^\$J=G53 G90 G21 X-[\d.]+ Y-1237\.000 F1016$|^\$J=G53 G90 G21 X-1237\.000 Y-[\d.]+ F1016$/.test(jogs().at(-1)), 'diagonal hold');
    await up('ArrowLeft');
    await until(() => /^\$J=G53 G90 G21 Y-1237\.000 /.test(jogs().at(-1)), 'remaining axis');
    let count = cancels();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await until(() => cancels() > count, 'focus loss cancels');
    await up('ArrowDown');
    await settled();
    // A tap must not outrun its own cancel, however short it is.
    await page.locator('#jog-speed').selectOption('Rapid');
    for (const hold of [0, 5, 15, 35, 60]) {
        sent = jogs().length;
        await page.keyboard.press('ArrowDown', { delay: hold });
        await until(() => jogs().length === sent + 1, 'tap of ' + hold + ' ms');
        await settled();
        await stopped('still after a tap of ' + hold + ' ms');
    }
    // A press while the last jog still slows down starts as soon as it stops.
    await down('ArrowDown');
    await wait(300);
    await up('ArrowDown');
    sent = jogs().length;
    await down('ArrowLeft');
    await until(() => jogs().length === sent + 1, 'press while stopping');
    await wait(300);
    assert.equal(jogs().length, sent + 1);
    assert.equal(await page.locator('#machine').innerText(), 'Jog');
    // A new speed applies to the jog in progress.
    await page.keyboard.press('3');
    await until(() => /^\$J=G53 .*X-1237\.000 F1016$/.test(jogs().at(-1)), 'speed change while held');
    await up('ArrowLeft');
    await settled();
    // Opposite arrows cancel out. Sent together: a slow test run could space them past the pairing time.
    const both = (type) => page.evaluate((type) => {
        for (const key of ['ArrowLeft', 'ArrowRight'])
            document.body.dispatchEvent(new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true }));
    }, type);
    count = jogs().length;
    await both('keydown');
    await wait(500);
    await both('keyup');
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
    await page.locator('[data-jog="Y−"]').scrollIntoViewIfNeeded();
    const box = await page.locator('[data-jog="Y−"]').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await until(() => /G53.* Y-1237\.000 /.test(jogs().at(-1)), 'held button');
    await page.mouse.up();
    // A release before the jog is acknowledged sends the cancel twice.
    await until(() => cancels() > count, 'button release cancels');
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
    await until(() => / Z-1\.500 /.test(jogs().at(-1)), 'retract allowed');
    // J, the button and its copy in Settings switch modes and agree.
    sensor.contact = false;
    await settled();
    await page.keyboard.press('j');
    await mode('Step');
    await page.locator('#jog .cog').click();
    const copy = page.locator('#setting-values button');
    assert.equal(await copy.innerText(), 'Step');
    await page.keyboard.press('j');
    await mode('Continuous');
    assert.equal(await copy.innerText(), 'Continuous');
    await copy.click();
    await mode('Step');
    assert.equal(await copy.innerText(), 'Step');
    await page.locator('#close-settings').click();
    await page.locator('#jog-mode').click();
    await mode('Continuous');
    await page.locator('#jog-mode').click();
    await mode('Step');
    // Step: one per press, however long it is held. Two arrows step together.
    count = jogs().length;
    await down('ArrowLeft');
    await wait(800);
    await up('ArrowLeft');
    await settled();
    assert.deepEqual(jogs().slice(count), ['$J=G91 G21 X-0.254 F1016']);
    await Promise.all([down('ArrowLeft'), down('ArrowDown')]);
    await until(() => /^\$J=G91 G21 X-0\.254 Y-0\.254 /.test(jogs().at(-1)), 'diagonal step');
    await up('ArrowLeft');
    await up('ArrowDown');
    await settled();
    // Quick taps queue instead of being lost.
    count = jogs().length;
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown');
    await until(() => jogs().length === count + 4, 'four steps');
    await settled();
    await goToCase(page, sim, tools(page, sim));
    await panelCase(page);
}

async function goToCase(page, sim, { wait, until, jogs, cancels, settled }) {
    const note = () => page.locator('#goto-note').innerText(), ask = page.locator('#ask-text');
    const fill = async (values) => {
        for (const axis of ['x', 'y', 'z']) await page.locator('#goto-' + axis).fill(values[axis] || '');
    };
    const go = async (values) => {
        const before = jogs().length;
        await fill(values);
        await page.locator('#go').click();
        await wait(100);
        if (await ask.isVisible()) await page.keyboard.press('Enter');
        await wait(300);
        await sim.refresh?.();
        return jogs().slice(before);
    };
    await page.locator('#jog-speed').selectOption('Rapid');
    assert.deepEqual(await go({ x: '-20', y: '-30', z: '-20' }), ['$J=G53 G90 G21 X-20.000 Y-30.000 F' + jogs().at(-2).split('F')[1], '$J=G53 G90 G21 Z-20.000 F3000']);
    await settled();
    assert.match(await page.locator('#position').innerText(), /X -20\.000 +Y -30\.000 +Z -20\.000/);
    // Work coordinates: zero here, then return to a work position with Z rising first.
    await page.locator('[data-zero="XYZ"]').click();
    await until(async () => (await page.locator('#wx').inputValue()) === '0.000', 'zeroed');
    const back = await go({ x: '-5', z: '4.5' });
    assert.equal(back.join(), '$J=G53 G90 G21 Z-15.500 F3000,$J=G53 G90 G21 X-25.000 F5000');
    await settled();
    // Entries follow the display units, and blank axes stay still.
    await fill({ x: '25.4' });
    await page.locator('#display-units').click();
    assert.equal(await page.locator('#goto-x').inputValue(), '1');
    assert.match(await page.locator('#goto small').first().innerText(), /^Go To · G54 \(in\)$/);
    assert.deepEqual(await go({ y: '-1' }), ['$J=G53 G90 G21 Y-55.400 F5000']);
    await settled();
    await page.locator('#display-units').click();
    // Nothing moves for a bad, missing or unreachable entry.
    for (const [values, reason] of [[{}, /^Enter X, Y or Z/], [{ x: '1', y: '2x' }, /^Y must be a number/],
        [{ x: '30' }, /X must be between -1217\.000 and 18\.500 mm/], [{ y: '-25.4' }, /^Already there/]]) {
        assert.deepEqual(await go(values), []);
        assert.match(await note(), reason);
    }
    // The prompt shows the whole target in the selected system and units. Escape moves nothing.
    let sent = jogs().length;
    await fill({ z: '6' });
    await page.locator('#go').click();
    assert.match(await ask.innerText(), /^Go to this position in G54\?\nX -5\.000 +Y -25\.400 +Z 6\.000 mm$/);
    await page.keyboard.press('Escape');
    await wait(300);
    await sim.refresh?.();
    assert.equal(jogs().length, sent);
    // ∅ XY goes to X0 Y0 of the work system and leaves Z alone.
    await page.locator('#go-xy').click();
    assert.match(await ask.innerText(), /X 0\.000 +Y 0\.000 +Z 4\.500 mm$/);
    await page.keyboard.press('Enter');
    await until(() => /^\$J=G53 G90 G21 X-20\.000 Y-30\.000 F/.test(jogs().at(-1)), 'to XY zero');
    await settled();
    // A typed work position moves the zero, not the machine.
    const written = () => sim.trace.lines.filter((l) => l.startsWith('G10'));
    const type = async (axis, text) => {
        await page.locator('#w' + axis).fill(text);
        await page.locator('#w' + axis).press('Enter');
        await wait(150);
    };
    sent = jogs().length;
    let writes = written().length;
    await type('x', '12.5');
    assert.match(await ask.innerText(), /^Set X in G54 to 12\.500 mm at the current position\? Work position now: X 0\.000 mm$/);
    await page.keyboard.press('Escape');
    await wait(200);
    assert.equal(await page.locator('#wx').inputValue(), '0.000');
    await type('x', '12.5');
    await page.keyboard.press('Enter');
    await until(async () => (await page.locator('#wx').inputValue()) === '12.500', 'typed X');
    assert.equal(written().at(-1), 'G10 L20 P0 X12.500');
    await page.locator('#display-units').click();
    await type('z', '-1');
    await page.keyboard.press('Enter');
    await until(async () => (await page.locator('#wz').inputValue()) === '-1.00000', 'typed Z in inches');
    assert.equal(written().at(-1), 'G10 L20 P0 Z-25.400');
    await page.locator('#display-units').click();
    // The number goes out in the units the controller is using.
    await page.locator('#command').fill('G20');
    await page.locator('#send').click();
    await until(async () => /G20/.test(await page.locator('#units').innerText()), 'controller in inches');
    await type('y', '25.4');
    await page.keyboard.press('Enter');
    await until(async () => (await page.locator('#wy').inputValue()) === '25.400', 'typed Y with the controller in inches');
    assert.equal(written().at(-1), 'G10 L20 P0 Y1.00000');
    await page.locator('#command').fill('G21');
    await page.locator('#send').click();
    await until(async () => /G21/.test(await page.locator('#units').innerText()), 'controller in mm');
    await sim.refresh?.();
    writes = written().length;
    await type('x', 'abc');
    assert(!(await ask.isVisible()));
    assert.match(await page.locator('#job').innerText(), /X must be a number/);
    assert.equal(jogs().length, sent, 'typed positions move nothing');
    // Machine coordinates: shown in the readout and used by Go To. They cannot be zeroed.
    await page.locator('#wcs').selectOption('Machine');
    await until(async () => (await page.locator('#wx').inputValue()) === '-20.000', 'machine X');
    assert.match(await page.locator('#goto small').first().innerText(), /^Go To · Machine \(mm\)$/);
    assert.doesNotMatch(await page.locator('#job').innerText(), /must be a number/);
    for (const id of ['#zero', '#go-xy', '[data-zero="X"]']) assert(await page.locator(id).isDisabled(), id);
    await type('x', '5').catch(() => {});
    await page.keyboard.press('x');
    await wait(200);
    assert(!(await ask.isVisible()));
    assert.deepEqual(await go({ x: '-40', y: '-30' }), ['$J=G53 G90 G21 X-40.000 F5000']);
    await settled();
    assert.deepEqual(await go({ x: '0' }), []);
    assert.match(await note(), /^X must be between -1237\.000 and -1\.500 mm/);
    await page.locator('#wcs').selectOption('G54');
    await until(async () => (await page.locator('#wx').inputValue()) === '-7.500', 'back to G54');
    await sim.refresh?.();
    assert.equal(written().length, writes);
    // The button cancels a move in progress. Jog keys wait for it.
    await page.locator('#jog-speed').selectOption('Normal');
    const count = cancels();
    assert.equal((await go({ x: '-587.5' })).length, 1);
    assert.equal(await page.locator('#go').innerText(), 'Cancel');
    await page.keyboard.press('ArrowUp');
    await wait(200);
    await sim.refresh?.();
    assert(jogs().at(-1).includes('X-620.000'));
    await page.locator('#go').click();
    await until(() => cancels() === count + 1, 'Go To cancelled');
    await settled();
    assert.equal(await page.locator('#go').innerText(), 'Go');
}

// Grbl runs the first jog after a probe as an ordinary move, which a jog cancel does not stop.
async function probedJogCase(page, sim, { wait, until, jogs, settled }) {
    const resets = () => sim.trace.realtime.filter((b) => b === 24).length;
    const machineZ = async () => Number((await page.locator('#position').innerText()).match(/Z (-?[\d.]+)/)[1]);
    await page.locator('#command').fill('G38.2 Z-5 F100');
    await page.locator('#send').click();
    await until(async () => /Z -3\.58/.test(await page.locator('#position').innerText()), 'probed');
    await settled();
    await page.keyboard.press('1');
    await page.keyboard.down('PageUp');
    await until(async () => (await page.locator('#machine').innerText()) === 'Run', 'the jog runs as a move');
    await page.keyboard.up('PageUp');
    await until(() => resets() === 1, 'release stops it');
    await settled();
    const at = await machineZ();
    assert(at > -3.58 && at < -2, 'stopped part way, at ' + at);
    await wait(400);
    assert.equal(await machineZ(), at);
    assert(!/home|reset/i.test(await page.locator('#job').innerText()), 'nothing to clear');
    // The next jog is a normal one, with the travel limits still known.
    const count = jogs().length;
    await page.keyboard.down('PageUp');
    await until(() => jogs().length === count + 1, 'jog again');
    assert.match(jogs().at(-1), /Z-1\.500 /);
    await until(async () => (await page.locator('#machine').innerText()) === 'Jog', 'a normal jog');
    await page.keyboard.up('PageUp');
    await settled();
    assert.equal(resets(), 1);
    await page.keyboard.press('3');
}

async function panelCase(page) {
    const panels = { 'Tool offset': '#offset', Connection: '#connect', 'Controller traffic': '#log' };
    for (const [name, content] of Object.entries(panels)) {
        const heading = page.locator('summary', { hasText: name });
        await heading.click({ position: { x: 20, y: 10 } });
        await page.locator(content).waitFor({ state: 'hidden' });
    }
    // Clear works without opening the panel, and the choice is remembered.
    await page.locator('#clear').click();
    assert(!(await page.locator('#log').isVisible()));
    await page.reload();
    await page.locator('#machine').waitFor();
    for (const [name, content] of Object.entries(panels)) {
        assert(!(await page.locator(content).isVisible()), name + ' stays collapsed');
        await page.locator('summary', { hasText: name }).click({ position: { x: 20, y: 10 } });
        await page.locator(content).waitFor();
    }
    // Every panel open: the side panel scrolls to the whole MDI row and a readable log.
    for (const [width, height] of [[1440, 900], [1250, 760], [800, 630]]) {
        await page.setViewportSize({ width, height });
        const cut = await page.evaluate(() => {
            const aside = document.querySelector('aside');
            aside.scrollTop = aside.scrollHeight;
            const bottom = (el) => el.getBoundingClientRect().bottom;
            return { mdi: bottom(document.querySelector('#mdi')) - Math.min(bottom(document.querySelector('.link')), bottom(aside)),
                log: document.querySelector('#log').clientHeight };
        });
        assert(cut.mdi <= 0.5, 'MDI row clipped by ' + cut.mdi + ' at ' + width + 'x' + height);
        assert(cut.log >= 80, 'log height ' + cut.log + ' at ' + width + 'x' + height);
    }
}

export async function keyCase(page, sim) {
    const { wait, until, settled, home, tap, jogs } = tools(page, sim);
    const wrote = (line) => sim.trace.lines.filter((l) => l === line).length;
    await home();
    // Tooltips name the hotkey.
    for (const [selector, title] of [['#home', 'Home all axes\nHotkey: Home'], ['.axis [data-zero="X"]', 'Zero X\nHotkey: X'],
        ['[data-jog="X−"]', 'Jog X−\nHotkey: Left'], ['[data-jog="Z−"]', 'Jog Z−\nHotkey: - or PageDown'],
        ['#jog-mode', 'Switch to step jogging\nHotkey: J'], ['#spindle-toggle', 'Turn the spindle on\nHotkey: Shift+Alt+S'],
        ['#jog-speed', 'Jog step and speed\nHotkeys: 1, 2, 3, 4'], ['#run', 'Start']])
        assert.equal(await page.locator(selector).getAttribute('title'), title);
    await page.keyboard.press('j');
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
        // Grbl zeroes at the programmed position. The machine stands on the nearest step, up to 0.00625 mm away.
        await until(async () => Math.abs(await page.locator('#w' + axis).inputValue()) <= 0.007, axis + ' reads zero');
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
    await page.locator('summary:text("Key bindings")').click();
    assert.match(await page.locator('#key-help').innerText(), /Jog speed: Micro/);
    await settled();
}

export async function lockCase(page, sim) {
    const { until, machine, home, tap, jogs } = tools(page, sim);
    assert.match(await page.locator('#job').innerText(), /Not homed\. Jogging works/);
    assert(await page.locator('#run').isDisabled());
    // A jog unlocks the controller, held or stepped, by key or button.
    await page.keyboard.down('ArrowLeft');
    await until(() => jogs().length === 1, 'jog while locked');
    assert.equal(sim.trace.lines.filter((line) => line !== '$G').at(-2), '$X');
    await until(async () => (await machine()) === 'Jog', 'moving after unlock');
    await page.keyboard.up('ArrowLeft');
    await until(async () => (await machine()) === 'Idle', 'stopped after unlock');
    assert(await page.locator('[data-jog="X−"]').isEnabled());
    // The position is unknown, so a job still needs homing.
    assert(await page.locator('#run').isDisabled());
    assert.match(await page.locator('#job').innerText(), /Position lost: home before starting a job/);
    // Grbl is silent for the whole homing cycle.
    const [shown, done] = await Promise.allSettled([
        until(async () => (await machine()) === 'Homing', 'homing shown'), home(),
    ]);
    if (shown.reason || done.reason) throw shown.reason || done.reason;
    assert.equal(await machine(), 'Idle');
    await page.keyboard.press('j');
    assert.equal(await tap('ArrowLeft'), '$J=G91 G21 X-0.254 F1016');
}

export async function spindleCase(page, sim) {
    const { wait, until, machine, home, jogs, settled } = tools(page, sim);
    const wrote = (line) => sim.trace.lines.filter((l) => l === line).length;
    const bytes = (code) => sim.trace.realtime.filter((b) => b === code).length;
    const moves = () => sim.trace.lines.filter((l) => l.startsWith('G1 X')).length;
    const job = () => page.locator('#job').innerText();
    const rpm = page.locator('#spindle-rpm'), toggle = page.locator('#spindle-toggle'), run = page.locator('#run');
    const spindle = (state) => until(async () => (await toggle.innerText()) === state, 'spindle ' + state);
    const mdi = async (line) => {
        await page.locator('#command').fill(line);
        await page.locator('#send').click();
        await until(() => wrote(line) > 0, line);
        await settled();
    };
    // No speed, a bad speed, or one above $30 starts nothing.
    for (const text of ['', '12k', '99999']) {
        await rpm.fill(text);
        await toggle.click();
        assert.match(await job(), /Spindle RPM must be a whole number from 1 to/);
        await rpm.blur();
    }
    assert(!sim.trace.lines.some((l) => /M3/.test(l)));
    // The hotkey works straight from the field. A new speed applies at once.
    await rpm.fill('12000');
    await page.keyboard.press('Shift+Alt+KeyS');
    await until(() => wrote('S12000 M3') === 1, 'hotkey starts the spindle');
    await spindle('On');
    // Straight to a cut by hand: the arrow keys work without leaving the field first,
    // and letting go stops the motion but not the spindle.
    await page.keyboard.down('ArrowLeft');
    await until(() => jogs().length === 1, 'cut right after the hotkey');
    await page.keyboard.up('ArrowLeft');
    await settled();
    await spindle('On');
    assert.equal(wrote('M5'), 0);
    // Space right after starting it, before the controller has reported any speed.
    await toggle.click();
    await until(() => wrote('M5') === 1, 'button stops the spindle');
    await spindle('Off');
    await settled();
    await page.keyboard.press('Shift+Alt+KeyS');
    await until(() => wrote('S12000 M3') === 2, 'started again');
    await page.keyboard.press('Space');
    await until(() => wrote('M5') === 2, 'Space at once stops the spindle');
    // A report from before M5 can still turn the button On for a moment, and a click then sends M5 again.
    // Wait for two reports from after it.
    await until(() => sim.trace.acked.filter((l) => l === 'M5').length === 2, 'M5 accepted');
    const reports = sim.trace.states.length;
    await until(() => sim.trace.states.length >= reports + 2, 'reports after M5');
    await spindle('Off');
    await settled();
    await toggle.click();
    await until(() => wrote('S12000 M3') === 3, 'button starts the spindle');
    await spindle('On');
    const offs = wrote('M5');
    await rpm.fill('15000');
    await page.keyboard.press('Enter');
    await until(() => wrote('S15000 M3') === 1, 'speed change');
    // Space stops the motion and the spindle, even from the RPM field.
    await page.keyboard.down('ArrowLeft');
    await until(() => jogs().length === 2, 'jog with the spindle on');
    await rpm.focus();
    await page.keyboard.press('Space');
    await until(() => wrote('M5') === offs + 1, 'Space stops the spindle');
    await page.keyboard.up('ArrowLeft');
    await spindle('Off');
    await settled();
    await toggle.click();
    await spindle('On');
    await toggle.click();
    await spindle('Off');
    // A job in G55, to see that Stop returns there.
    await page.locator('#wcs').selectOption('G55');
    await settled();
    await home();
    await mdi('G10 L20 P0 Z50');
    await home();
    await page.locator('#file').setInputFiles({ name: 'cut.nc', mimeType: 'text/plain', buffer: Buffer.from(
        'G21 G90 G55\nS10000 M3\nG4 P1\n' + Array.from({ length: 400 }, (_, i) => 'G1 X-' + (i + 2) + ' F900').join('\n')) });
    await until(async () => (await page.locator('#name').innerText()).includes('cut.nc') && await run.isEnabled(), 'ready to start');
    await run.click();
    await until(() => sim.trace.acked.some((l) => l.startsWith('G1 X')), 'cutting');
    await spindle('On');
    assert.equal(await rpm.inputValue(), '10000');
    assert(await toggle.isDisabled());
    // Pause by Space, even from a menu. The spindle stops after the motion.
    await page.locator('summary', { hasText: 'Job overrides' }).click();
    await page.locator('[data-override="feedOverride"]').focus();
    await page.keyboard.press('Space');
    await until(() => bytes(158) === 1, 'pause stops the spindle');
    assert(sim.trace.realtime.indexOf(158) > sim.trace.realtime.indexOf(33));
    await spindle('Off');
    await until(async () => (await run.innerText()) === 'Resume' && await run.isEnabled(), 'resume offered');
    const paused = moves();
    // Space does not resume. Resume starts the spindle, and can be paused again.
    await page.keyboard.press('Space');
    await wait(400);
    await sim.refresh?.();
    assert.equal(bytes(158), 1);
    await run.click();
    await until(() => bytes(158) === 2, 'spindle restarts');
    await until(async () => /Spindle starting/.test(await job()), 'spindle starting shown');
    await spindle('On');
    await page.keyboard.press('Space');
    await until(() => bytes(158) === 3, 'paused while the spindle starts');
    await spindle('Off');
    await until(async () => (await run.innerText()) === 'Resume' && await run.isEnabled(), 'resume offered again');
    await run.click();
    await until(() => bytes(158) === 4, 'spindle restarts again');
    await wait(4000);
    await sim.refresh?.();
    assert.equal(bytes(126), 0, 'no motion before the spindle is up to speed');
    assert.equal(moves(), paused);
    await until(() => bytes(126) === 1 && moves() > paused, 'job continues');
    // Stop holds first, so the position survives and nothing is locked.
    const holds = bytes(33);
    // Clicked from inside the page: with several windows open, drawn frames and mouse input can come seconds late.
    assert(await page.locator('#stop').evaluate((button) => {
        const box = button.getBoundingClientRect();
        const onTop = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button;
        if (onTop && !button.disabled) button.click();
        return onTop && !button.disabled;
    }), 'Stop can be clicked');
    await until(() => bytes(24) === 1, 'reset');
    assert.equal(bytes(33), holds + 1);
    await until(async () => (await machine()) === 'Idle', 'idle after Stop');
    await spindle('Off');
    await until(async () => /^Stopped/.test(await job()), 'stopped shown');
    assert(!/home/i.test(await job()));
    await until(async () => (await page.locator('#wcs').inputValue()) === 'G55', 'work system kept');
    const count = jogs().length;
    await page.keyboard.down('ArrowRight');
    await until(() => jogs().length === count + 1, 'jog after Stop');
    assert.match(jogs().at(-1), /X-1\.500 /, 'travel limits still known');
    await page.keyboard.up('ArrowRight');
    await settled();
    // The job can start again without homing.
    assert(await run.isEnabled());
    // Stop during a jog, then jog again.
    await page.keyboard.down('ArrowLeft');
    await until(async () => (await machine()) === 'Jog', 'jogging');
    await page.locator('#stop').evaluate((button) => button.click());
    await page.keyboard.up('ArrowLeft');
    await until(() => bytes(24) === 2, 'reset from a jog');
    await settled();
    assert(!sim.trace.lines.includes('$X'));
    // An alarm locks the controller. A jog unlocks it.
    await page.locator('#command').fill('G91 G38.2 Z-1 F100');
    await page.locator('#send').click();
    await until(async () => /ALARM|Probe/.test(await job()), 'alarm');
    await until(async () => page.locator('[data-jog="X−"]').isEnabled(), 'jog buttons after an alarm');
    await page.keyboard.press('ArrowLeft', { delay: 200 });
    await until(() => wrote('$X') === 1, 'unlock');
    await settled();
}
