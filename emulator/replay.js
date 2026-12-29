#!/usr/bin/env node
// Headless replay of G-code files through the emulator: home, Zero XYZ at a work origin,
// stream each file with character counting, report errors, unsupported commands and alarms.
// Usage: node replay.js [--speed N] [--origin X,Y,Z] <file.nc>...
'use strict';
const fs = require('fs');
const path = require('path');
const { createSim } = require('./grblsim');
const { connect } = require('./client');

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf('--' + n); if (i < 0) return d; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const speed = parseFloat(opt('speed', '200'));
const origin = opt('origin', '-600,-600,-100').split(',').map(Number);
const files = argv;

(async () => {
  const sim = createSim({ quiet: true, speed, settingsFile: path.join(__dirname, 'fixtures', 'shapeoko5pro-settings.txt') });
  const port = await sim.listen(0);
  let exit = 0;
  for (const f of files) {
    const notes = [], unsupported = [];
    const onNote = (n) => notes.push(n), onUns = (u) => unsupported.push(`${u.why} in "${u.line}"`);
    sim.on('note', onNote); sim.on('unsupported', onUns);
    const c = await connect(port);
    await c.wait(/^Grbl 1\.1h/);
    if (/^<Alarm/.test(await c.status())) { await c.cmd('$H'); await c.idle(); }
    await c.cmd("G21 G90"); await c.cmd(`G53 G0 Z-1.5`); await c.cmd(`G53 G0 X${origin[0]} Y${origin[1]}`); await c.cmd(`G53 G0 Z${origin[2]}`); await c.idle();
    await c.cmd('G10 L20 P1 X0 Y0 Z0');
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length);
    const t0 = Date.now();
    const res = await c.stream(lines);
    const end = await c.idle(120000);
    const errors = res.filter((r) => r.reply !== 'ok');
    const alarms = c.all.filter((l) => /^ALARM/.test(l));
    const p = c.parse(end);
    const mins = notes.filter((n) => /arc .* moves straight/.test(n)).length;
    console.log(`FILE ${f}`);
    console.log(`  lines sent ${res.length}, ok ${res.length - errors.length}, errors ${errors.length}, alarms ${alarms.length}, ${((Date.now() - t0) / 1000).toFixed(1)} s at ${speed}x`);
    for (const e of errors) console.log(`  ${e.reply} <- ${e.line}`);
    for (const u of unsupported) console.log(`  unsupported: ${u}`);
    if (mins) console.log(`  ${mins} arc moves simulated as straight lines`);
    for (const n of notes.filter((n) => /spindle|Pgm End|T\d+:|M6|WARNING/.test(n))) console.log(`  note: ${n}`);
    console.log(`  end state ${p.state} MPos ${p.x},${p.y},${p.z}; [MSG:Pgm End] ${c.all.includes('[MSG:Pgm End]') ? 'seen' : 'not seen'}`);
    if (errors.length || alarms.length) exit = 1;
    sim.off('note', onNote); sim.off('unsupported', onUns);
    c.end();
    await new Promise((r) => setTimeout(r, 50));
  }
  await sim.close();
  process.exit(exit);
})().catch((e) => { console.error('ERROR ' + e.message); process.exit(2); });
