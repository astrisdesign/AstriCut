import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

export async function lineResumeCase(page, sim, abort) {
    const shot = async (name) => {
        const dir = process.env.ASTRICUT_SCREENSHOTS;
        if (!dir) return;
        await mkdir(dir, { recursive: true });
        await page.screenshot({ path: dir + '/' + name + '.png' });
    };
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.locator('#command').fill('G10 L2 P1 X-60 Y-60 Z-30');
    await page.locator('#send').click();
    await page.locator('#home').click();
    await page.locator('#ask-yes').click();
    await page.waitForFunction(() => Number(document.querySelector('#wz').value) > 25);
    const lines = ['(Facing pass)', 'G21 G90 G54 G17 G94', 'M3 S10000', 'G4 P5',
        'G0 X4 Y8 Z4', 'G1 Z1 F180', '', 'N80 G1 X24 Y8',
        ...Array.from({length: 28}, (_, i) => 'N' + (90 + i * 10) + ' G1 X' + (i % 2 ? 24 : 4) + ' Y' + (9 + i)), 'M5', 'M30'];
    await page.locator('#file').setInputFiles({name:'facing.nc', mimeType:'text/plain', buffer:Buffer.from(lines.join('\n'))});
    await page.locator('#program-tab').click();
    const list = page.locator('#program-lines');
    await list.getByRole('option').nth(6).click();
    await list.press('ArrowDown');
    assert.equal(await list.getAttribute('aria-activedescendant'), 'line-7');
    await page.locator('#line-resume:enabled').waitFor();
    await shot('program-selection');
    const programTab = page.getByRole('tab', { name: 'Program' });
    const trafficTab = page.getByRole('tab', { name: 'Controller traffic' });
    await programTab.focus();
    await programTab.press('ArrowLeft');
    assert.equal(await trafficTab.getAttribute('aria-selected'), 'true');
    assert(await page.locator('#log').innerText());
    await shot('controller-traffic');
    for (const [width, height] of [[800, 630], [561, 630], [540, 410], [1440, 960]]) {
        await page.setViewportSize({ width, height });
        // One call, so that all five come from the same layout.
        const [traffic, program, clear, gear, body] = await page.evaluate(() =>
            ['#traffic-tab', '#program-tab', '#clear', '#traffic .cog', '#traffic-body'].map(id => {
                const { x, y, width, height } = document.querySelector(id).getBoundingClientRect();
                return { x, y, width, height };
            }));
        assert(traffic.x + traffic.width <= program.x + 1);
        assert(program.x + program.width <= clear.x && clear.x + clear.width <= gear.x, JSON.stringify({width, traffic, program, clear, gear}));
        assert(traffic.y + traffic.height <= body.y + 1, 'tabs fit in the disclosure header ' + JSON.stringify({width, traffic, body}));
    }
    await trafficTab.press('ArrowRight');
    assert.equal(await programTab.getAttribute('aria-selected'), 'true');
    assert.equal(await list.getAttribute('aria-activedescendant'), 'line-7');
    const resume = async () => {
        await page.locator('#line-resume').click();
        await page.locator('#ask-yes').click();
    };
    const waitAck = async (line) => {
        const end = Date.now() + 10000;
        while (Date.now() < end) {
            await sim.refresh?.();
            if (sim.trace.acked.includes(line)) return;
            await new Promise(r => setTimeout(r, 25));
        }
        throw Error('Expected ' + line + ', observed ' + sim.trace.acked.slice(-35));
    };
    await resume();
    await waitAck('M3 S10000');
    const start = Date.now();
    await page.waitForFunction(() => ['#wx','#wy'].every((id,i) =>
        Number(document.querySelector(id).value) === [4,8][i]));
    assert.equal(Number(await page.locator('#wz').inputValue()), 28.5);
    if (abort) {
        await page.locator('#stop').click();
        await page.waitForFunction(() => document.querySelector('#job').textContent.includes('Stopped'));
        await new Promise(r => setTimeout(r, 5150));
        await sim.refresh?.();
        assert(!sim.trace.acked.includes('N80 G1 X24 Y8'));
        assert(!sim.trace.acked.includes('G1 Z1.0000 F180'));
        return;
    }
    await waitAck('N80 G1 X24 Y8');
    assert(Date.now() - start >= 4900);
    const ack = sim.trace.acked;
    assert(!ack.includes('G0 X4 Y8 Z4'));
    let last = -1;
    for (const line of ['G53 G0 Z-1.5','G0 X4.0000 Y8.0000','M3 S10000','G4 P5','G1 Z1.0000 F180','N80 G1 X24 Y8']) {
        const at = ack.indexOf(line);
        assert(at > last, line); last = at;
    }
    await page.waitForFunction(() => document.querySelector('#line-state').textContent.includes('Executing'));
    assert.equal(await list.getAttribute('aria-activedescendant'), 'line-7');
    await page.locator('#follow-line').click();
    await shot('program-live');
    await page.setViewportSize({ width: 540, height: 410 });
    await list.scrollIntoViewIfNeeded();
    const stop = page.locator('#stop');
    await page.waitForFunction(() => document.querySelector('.strip #stop'));
    const box = await stop.boundingBox();
    assert(box.y >= 0 && box.y + box.height <= 410, 'Stop stays visible beside program navigation');
    await list.locator('.live').waitFor({ state: 'visible' });
    assert(await list.locator('.live').evaluate(row => {
        const bounds = row.closest('[role=listbox]').getBoundingClientRect();
        const rect = row.getBoundingClientRect();
        return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    }), 'live line remains visible after resizing');
    await shot('program-narrow');
    await stop.click();
    await page.waitForFunction(() => document.querySelector('#job').textContent.includes('Stopped'));
    assert(!ack.includes('M30'));
}
