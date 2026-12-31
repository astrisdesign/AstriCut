// Regression tests: node --test emulator/grblsim.test.mjs
import test from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import grblsim from './grblsim.js';
import client from './client.js';
import { simulator } from './simulator.mjs';

const { createSim, overtravelAt, parseSettings, SETTINGS: DEFAULT_SETTINGS } = grblsim;
const { connect } = client;
const SETTINGS = fileURLToPath(new URL('./fixtures/shapeoko5pro-settings.txt', import.meta.url));
const near = (a, b, tol = 0.002) => Math.abs(a - b) <= tol;

async function boot(opts = {}) {
  const sim = createSim({ quiet: true, speed: 40, settingsFile: SETTINGS, ...opts });
  const port = await sim.listen(0);
  const c = await connect(port);
  await c.wait(/^Grbl 1\.1h/);
  if (opts.home !== false) { await c.cmd('$H'); await c.idle(); }
  return { sim, c, done: async () => { c.end(); await sim.close(); } };
}
// gSender 1.6.6 fixed-sensor tool change as recorded on 2026-12-19 (GUI log), with the
// sensor at our BitSetter: G91 retract, sensor XY, rapid down, fast probe, 2 mm retract, slow probe.
async function gsenderToolProbe(c, { fast = 150, slow = 75 } = {}) {
  const r = [];
  for (const l of ['G91 G21', 'G53 G0 Z-5', 'G53 G0 X-1.5 Y-1221.5', 'G53 G0 Z-120']) r.push(await c.cmd(l));
  c.write(`G38.2 Z-30 F${fast}\n`);
  const prb1 = await c.wait(/^\[PRB:|^ALARM/); r.push(await c.wait(/^(ok|error:\d+)$/));
  const stop1 = c.parse(await c.status());
  c.write('G0 Z2\n'); // queued retract, then the slow probe arrives at once
  c.write(`G38.2 Z-10 F${slow}\n`);
  const a = await c.wait(/^ok$/);
  const prb2 = await c.wait(/^\[PRB:|^ALARM/);
  const okOrErr = await c.wait(/^(ok|error:\d+)$/);
  await c.idle();
  const stop2 = c.parse(await c.status());
  for (const l of ['G90', 'G53 G0 Z-5']) r.push(await c.cmd(l));
  await c.idle();
  const z = (p) => (/^\[PRB/.test(p) ? +p.split(':')[1].split(',')[2] : null);
  return { prb1, prb2, z1: z(prb1), z2: z(prb2), stop1, stop2, replies: [...r, a, okOrErr] };
}

test('overtravel model reproduces the measured stops', () => {
  assert.ok(near(overtravelAt([[200, 0.162], [800, 0.719]], 800), 0.719));
  assert.ok(near(overtravelAt([[200, 0.162], [800, 0.719]], 200), 0.162));
});

test('measured BitSetter probe: [PRB] latches the trip, machine stops past it, Pn:P', async () => {
  const { c, done } = await boot();
  // Carbide Motion's own sequence from the machine's log.
  await c.cmd('G0 X-1.5 Y-1221.5 Z-5'); await c.cmd('G0 Z-15');
  c.write('G38.2 Z-155 F800\n');
  const p1 = await c.wait(/^\[PRB:/); await c.wait(/^ok$/);
  const s1 = c.parse(await c.status());
  await c.cmd('G0 Z-139.144');
  c.write('G38.2 Z-146.144 F200\n');
  const p2 = await c.wait(/^\[PRB:/); await c.wait(/^ok$/);
  const s2 = c.parse(await c.status());
  console.log(`trip-vs-stop: ${p1} stop Z=${s1.z} Pn:P=${s1.pn} | ${p2} stop Z=${s2.z} Pn:P=${s2.pn}`);
  assert.strictEqual(p1, '[PRB:-1.500,-1221.500,-144.144:1]');
  assert.strictEqual(p2, '[PRB:-1.500,-1221.500,-144.144:1]');
  assert.ok(near(s1.z, -144.863), `F800 stop ${s1.z}`);
  assert.ok(near(s2.z, -144.306), `F200 stop ${s2.z}`);
  assert.ok(s1.pn && s2.pn, 'switch still pressed at both stops');
  await done();
});

test('queued 2 mm retract runs before the next probe checks the switch (released case)', async () => {
  const { c, sim, done } = await boot({ release: 0.5 });
  const notes = []; sim.on('note', (n) => notes.push(n));
  const r = await gsenderToolProbe(c);
  console.log(`released (+0.5 mm): fast ${r.prb1} stop ${r.stop1.z}; slow ${r.prb2} stop ${r.stop2.z}`);
  assert.strictEqual(r.z1, -144.144);
  assert.strictEqual(r.z2, -144.144, `second probe ${r.prb2}`);
  assert.ok(r.stop1.z < r.z1 && r.stop2.z < r.z2, 'stops past trip');
  assert.ok(!notes.some((n) => /ALARM/.test(n)), notes.filter((n) => /ALARM/.test(n)).join());
  await done();
});

test('switch still pressed after the 2 mm retract raises a genuine ALARM:4', async () => {
  const { c, sim, done } = await boot({ release: 3 });
  const notes = []; sim.on('note', (n) => notes.push(n));
  const r = await gsenderToolProbe(c);
  console.log(`still pressed (+3 mm): fast ${r.prb1}; second probe -> ${r.prb2}; ${notes.find((n) => /ALARM:4/.test(n))}`);
  assert.strictEqual(r.z1, -144.144);
  assert.strictEqual(r.prb2, 'ALARM:4');
  // The alarm fires at the retracted height, after the queued G0 Z2 finished.
  assert.ok(near(r.stop2.z, r.stop1.z + 2), `checked at ${r.stop2.z}, stop ${r.stop1.z}`);
  assert.strictEqual(r.stop2.state, 'Alarm');
  await done();
});

test('stuck switch alarms even after a large retract; operator can clear it', async () => {
  const { c, sim, done } = await boot({ stuck: true });
  await c.cmd('G53 G0 X-1.5 Y-1221.5'); await c.cmd('G53 G0 Z-140'); await c.cmd('G91');
  c.write('G38.2 Z-10 F200\n'); await c.wait(/^\[PRB:/); await c.wait(/^ok$/);
  await c.cmd('G0 Z20');
  c.write('G38.2 Z-30 F200\n');
  assert.strictEqual(await c.wait(/^\[PRB:|^ALARM/), 'ALARM:4');
  await c.wait(/^ok$/);
  sim.control('stuck off');
  await c.cmd('$X');
  assert.ok(!c.parse(await c.status()).pn);
  await done();
});

test('repeated Zero Z: same spot gives the same offset; waits for queued motion', async () => {
  const { c, sim, done } = await boot();
  const zeros = []; sim.on('zero', (z) => zeros.push(z.offset.z));
  await c.cmd('$J=G21 G91 Z-2 F3000'); await c.idle();
  await c.cmd('G10 L20 P0 Z0'); await c.cmd('G10 L20 P0 Z0');
  assert.strictEqual(zeros[0], zeros[1]);
  await c.cmd('$J=G21 G91 Z-2 F3000'); await c.idle();
  await c.cmd('G10 L20 P0 Z0');
  assert.ok(near(zeros[2], zeros[1] - 2));
  // Zero Z sent behind a queued move applies at the move's end, not mid-move.
  const res = await c.stream(['G90', 'G53 G0 Z-50', 'G10 L20 P0 Z0']);
  await c.idle();
  assert.deepStrictEqual(res.map((r) => r.reply), ['ok', 'ok', 'ok']);
  assert.ok(near(zeros[3], -50), `zero after queued move: ${zeros[3]}`);
  console.log(`repeated Zero Z offsets: ${zeros.join(', ')}`);
  await done();
});

test('tool length change across single-tool jobs shows up on the BitSetter, not in the T word', async () => {
  const { c, sim, done } = await boot();
  const job = ['T1', 'G21 G90 G54', 'G0 Z5', 'G0 X10 Y10', 'G1 Z-1 F300', 'G0 Z5', 'M30'];
  assert.ok((await c.stream(job)).every((r) => r.reply === 'ok'));
  await c.idle();
  const a = await gsenderToolProbe(c);
  sim.control('bit 3.25'); // operator swaps the bit between two T1 jobs
  assert.ok((await c.stream(job)).every((r) => r.reply === 'ok'));
  await c.idle();
  const b = await gsenderToolProbe(c);
  console.log(`single-tool jobs: bit A trip ${a.z2}, bit B trip ${b.z2}, delta ${(b.z2 - a.z2).toFixed(3)}`);
  assert.ok(near(b.z2 - a.z2, 3.25));
  await done();
});

test('M6 at the controller boundary: raw M6 is error:20, T alone is accepted', async () => {
  const { c, done } = await boot();
  const res = await c.stream(['T2 M6', 'T2', 'M5']);
  assert.deepStrictEqual(res.map((r) => r.reply), ['error:20', 'ok', 'ok']);
  await done();
  const b = await boot({ m6: 'ok' });
  assert.strictEqual(await b.c.cmd('T2 M6'), 'ok');
  await b.done();
});

test('unsupported words and program delimiters are reported', async () => {
  const { c, sim, done } = await boot();
  const flagged = []; sim.on('unsupported', (u) => flagged.push(u.why));
  const res = await c.stream(['%', 'G41 D1', 'M8', 'G0 A10']);
  assert.deepStrictEqual(res.map((r) => r.reply), ['error:1', 'error:20', 'ok', 'error:20']);
  assert.deepStrictEqual(flagged, ['word D', 'word A']);
  await done();
});

test('G4 replies ok only after queued motion and the dwell, in wall-clock time', async () => {
  const { c, done } = await boot(); // speed 40 scales motion, not the dwell
  await c.cmd('G91');
  c.write('G0 Z-20\n'); await c.wait(/^ok$/);
  const t0 = Date.now();
  assert.strictEqual(await c.cmd('G4 P0.3'), 'ok');
  assert.ok(Date.now() - t0 >= 280, `ok after ${Date.now() - t0} ms`);
  assert.ok(near(c.parse(await c.status()).z, -21.5), 'retract finished before ok');
  await done();
});

// gSender 1.6.6 automaticToolchange.tsx: after the slow probe it sends G4 P0.3, then stores
// TOOL_OFFSET = posz (work Z from its last status report, not [PRB]); the next change sends
// G10 L20 P0 Z[TOOL_OFFSET] at the new tool's stop. Before the G4 fix the emulator acked the
// dwell at once, gSender stored a stale mid-descent posz, and the GUI trial corrected Z by
// 1.910 mm for a 3.250 mm longer bit (trial 2026-12-20 03:44-03:45 UTC).
test('gSender fixed-sensor change via stored posz corrects work Z by the bit delta', async () => {
  const { c, sim, done } = await boot({ release: 0.5 });
  const g54z = async () => { c.write('$#\n'); const l = await c.wait(/^\[G54:/); await c.wait(/^ok$/); return +l.slice(5, -1).split(',')[2]; };
  for (const l of ['G90 G53 G0 X-600 Y-600 Z-127.5', 'G10 L20 P0 X0 Y0 Z0']) await c.cmd(l);
  await c.idle();
  const measure = async (slowDist) => {
    for (const l of ['G91 G21', 'G53 G0 Z-5', 'G53 G0 X-1.5 Y-1221.5', 'G53 G0 Z-120']) await c.cmd(l);
    c.write('G38.2 Z-33 F150\n'); await c.wait(/^\[PRB:/); await c.wait(/^ok$/);
    await c.cmd('G0 Z2');
    c.write(`G38.2 Z-${slowDist} F75\n`); await c.wait(/^\[PRB:/); await c.wait(/^ok$/);
    await c.cmd('G4 P0.3');
    return c.parse(await c.status()).z - (await g54z()); // posz as gSender sees it
  };
  const ref = await measure(10);
  for (const l of ['G0 Z2', 'G90 G53 G0 Z-5']) await c.cmd(l);
  sim.control('bit 3.25');
  await measure(15);
  await c.cmd(`G10 L20 P0 Z${ref.toFixed(3)}`);
  const z = await g54z();
  console.log(`stored posz ${ref.toFixed(3)}; G54 Z -127.500 -> ${z}`);
  assert.ok(near(z, -127.5 + 3.25), `G54 Z ${z}`);
  await done();
});

// From a machine log of 2026-12-28: holds, jog cancels, resets and homing.
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
test('feed hold slows down (Hold:1), stops (Hold:0), keeps the spindle on; a reset then keeps the position', async () => {
  const { c, sim, done } = await boot({ speed: 1 });
  await c.cmd('G55'); await c.cmd('G20'); await c.cmd('S22000 M3'); await c.cmd('G21'); await c.cmd('G1 X-300 F5000');
  await pause(400);
  let at; sim.once('realtime', () => { at = sim.machine.pos.x; });
  c.write('!');
  assert.match(await c.status(), /^<Hold:1\|/);
  await pause(400);
  const held = await c.status();
  assert.match(held, /^<Hold:0\|.*\|FS:0,22000/);
  assert.ok(near(at - sim.machine.pos.x, 9.86, 0.6), `stopped after ${at - sim.machine.pos.x} mm`);
  const x = sim.machine.pos.x;
  c.write('\x18'); await c.wait(/^Grbl 1\.1h/);
  assert.match(await c.status(), /^<Idle\|/);
  assert.strictEqual(sim.machine.pos.x, x);
  await c.cmd('$G');
  assert.strictEqual(sim.machine.modal.wcs, 54); assert.strictEqual(sim.machine.modal.units, 'G21'); assert.strictEqual(sim.machine.sp, 0);
  await done();
});
test('resume after a hold finishes the move', async () => {
  const { c, sim, done } = await boot({ speed: 4 });
  await c.cmd('G1 X-60 F5000'); await pause(100);
  c.write('!'); await pause(200); c.write('~');
  await c.idle();
  assert.ok(near(sim.machine.pos.x, -60));
  await done();
});
test('jog cancel slows down; one that overtakes its jog is ignored', async () => {
  const { c, sim, done } = await boot({ speed: 1 });
  await c.cmd('$J=G91 G21 X-500 F5000'); await pause(300);
  const at = sim.machine.pos.x;
  c.write(Buffer.from([0x85]));
  await c.idle();
  assert.ok(near(at - sim.machine.pos.x, 9.86, 0.6 + 2 * 5000 / 60 * 0.02), `stopped after ${at - sim.machine.pos.x} mm`);
  c.write(Buffer.concat([Buffer.from('$J=G91 G21 X-500 F5000\n'), Buffer.from([0x85])]));
  await c.wait(/^ok$/); await pause(200);
  assert.strictEqual(sim.machine.state, 'Jog');
  c.write(Buffer.from([0x85])); await c.idle();
  await done();
});
test('the first jog after a probe runs as an ordinary move: only a hold stops it', async () => {
  const { c, sim, done } = await boot({ speed: 4 });
  await c.cmd('G0 X-1.5 Y-1221.5 Z-140'); await c.idle();
  c.write('G38.2 Z-150 F800\n'); await c.wait(/^\[PRB:/); await c.wait(/^ok$/); await c.idle();
  await c.cmd('$J=G53 G90 G21 Z-1.5 F1000'); await pause(60);
  c.write(Buffer.from([0x85])); await pause(200);
  assert.match(await c.status(), /^<Run\|/);
  c.write('!'); await pause(200);
  assert.match(await c.status(), /^<Hold:0\|/);
  const z = sim.machine.pos.z;
  c.write('\x18'); await c.wait(/^Grbl 1\.1h/);
  assert.strictEqual(sim.machine.pos.z, z);
  // Any other move in between makes the next jog a normal one.
  c.write('G53 G0 Z-140\n'); await c.wait(/^ok$/); await c.idle();
  c.write('G38.2 Z-150 F800\n'); await c.wait(/^\[PRB:/); await c.wait(/^ok$/);
  await c.cmd('G53 G0 Z-130'); await c.idle();
  await c.cmd('$J=G53 G90 G21 Z-1.5 F1000'); await pause(60);
  assert.match(await c.status(), /^<Jog\|/);
  c.write(Buffer.from([0x85])); await c.idle();
  await done();
});
test('homing is silent until one Home report and the ok; a reset during it raises ALARM:6', async () => {
  const { c, sim, done } = await boot({ speed: 4 });
  await c.cmd('G0 X-100 Y-100 Z-50'); await c.idle();
  const seen = []; sim.on('tx', (l) => seen.push(l));
  c.write('$H\n'); await pause(100); c.write('??'); await pause(200);
  assert.deepStrictEqual(seen, []);
  await c.wait(/^ok$/);
  assert.match(seen[0], /^<Home\|MPos:-1\.500,-1\.500,-1\.500/); assert.strictEqual(seen[1], 'ok');
  await c.cmd('G0 X-100 Y-100 Z-50'); await c.idle();
  seen.length = 0;
  c.write('$H\n'); await pause(100); c.write('\x18'); await c.wait(/unlock/);
  assert.deepStrictEqual(seen, ['ALARM:6', 'ok', '', "Grbl 1.1h ['$' for help]", "[MSG:'$H'|'$X' to unlock]"]);
  await done();
});

test('jogs and cuts are limited to the axis maximum rates', async () => {
  const { c, sim, done } = await boot({ speed: 1 });
  await c.cmd('$J=G91 G21 Z-50 F9000'); await pause(250);
  assert.match(await c.status(), /^<Jog\|.*\|FS:3000,/);
  assert.strictEqual(sim.machine.cur.rate, 3000);
  await done();
});
test('a power cut silences the controller, then boots it locked with the work offsets kept', async () => {
  const { c, sim, done } = await boot();
  await c.cmd('G10 L20 P1 X10');
  const { x } = sim.machine.wcs[54];
  sim.powerCut(100);
  c.lines.length = 0; c.write('?'); await pause(50);
  assert.deepStrictEqual(c.lines, []);
  await c.wait(/unlock/);
  assert.match(await c.status(), /^<Alarm\|MPos:0\.000,0\.000,0\.000/);
  assert.strictEqual(sim.machine.wcs[54].x, x);
  await done();
});
test('the pendant pause holds a job and shows its input', async () => {
  const { c, sim, done } = await boot({ speed: 1 });
  await c.cmd('G1 X-100 F1000'); await pause(60);
  sim.pendantHold();
  assert.match(await c.status(), /^<Hold:[01]\|.*\|Pn:H/);
  await pause(400);
  assert.doesNotMatch(await c.status(), /Pn:/);
  await done();
});
test('the settings dump and both shipped machine profiles match the emulator', () => {
  const numbers = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Number(v)]));
  assert.deepStrictEqual(numbers(parseSettings(readFileSync(SETTINGS, 'utf8'))), numbers(DEFAULT_SETTINGS));
  for (const id of ['simulator', 'shapeoko-5-pro']) {
    const { controllerSettings } = JSON.parse(readFileSync(new URL(`../config/machines/${id}.json`, import.meta.url), 'utf8'));
    for (const [k, v] of Object.entries(controllerSettings)) assert.strictEqual(Number(DEFAULT_SETTINGS[k.slice(1)]), v, id + ' ' + k);
  }
});
test('AstriCut\'s simulator is this machine: starts unlocked, trips the measured BitSetter from the shipped position', async () => {
  const sim = await simulator({ port: 0, speed: 40 });
  const { bitSetter } = JSON.parse(readFileSync(new URL('../config/machines/simulator.json', import.meta.url), 'utf8'));
  const c = await connect(sim.port);
  await c.wait(/^Grbl 1\.1h/);
  assert.match(await c.status(), /^<Idle\|/);
  await c.cmd('$H');
  await c.cmd(`G53 G0 X${bitSetter.x} Y${bitSetter.y}`); await c.cmd(`G53 G0 Z${bitSetter.approachZ}`);
  c.write(`G38.2 Z${bitSetter.lowestZ} F${bitSetter.seekFeed}\n`);
  assert.strictEqual(await c.wait(/^\[PRB:/), '[PRB:-3.500,-1222.000,-144.144:1]');
  await c.wait(/^ok$/);
  assert.ok(near(c.parse(await c.status()).z, -144.863));
  c.end(); await sim.close();
});

// Position samples while a line runs, in work coordinates from the start point.
async function traceLine(c, sim, line) {
  const at = { ...sim.machine.pos }, seen = [];
  const timer = setInterval(() => { const p = sim.machine.pos; seen.push({ x: p.x - at.x, y: p.y - at.y, z: p.z - at.z }); }, 5);
  assert.strictEqual(await c.cmd(line), 'ok');
  await c.idle();
  clearInterval(timer);
  const p = sim.machine.pos;
  return { seen, end: { x: p.x - at.x, y: p.y - at.y, z: p.z - at.z } };
}
test('arcs follow the circle, in the commanded direction, within the arc tolerance', async () => {
  const { sim, c, done } = await boot({ speed: 1 });
  await c.cmd('G53 G0 X-40 Y-40 Z-20'); await c.idle();
  await c.cmd('G91');
  // line, centre and radius in the arc plane, which side of the centre the path must reach, end point
  const cases = [
    ['G2 X10 Y10 I10 J0 F2000', 'xy', [10, 0], 10, (p) => p.y > p.x - 0.02, [10, 10, 0]],
    ['G3 X10 Y10 I0 J10 F2000', 'xy', [0, 10], 10, (p) => p.y < p.x + 0.02, [10, 10, 0]],
    ['G3 X10 Y10 R10 F2000', 'xy', [0, 10], 10, (p) => p.y < p.x + 0.02, [10, 10, 0]],
    ['G2 X10 Y10 R-10 F3000', 'xy', [0, 10], 10, (p) => p.x < 0.02 || p.y > 9.9, [10, 10, 0]],
    ['G2 X0 Y0 Z-4 I5 F2000', 'xy', [5, 0], 5, () => true, [0, 0, -4]],
    ['G18 G2 X10 Z10 I10 K0 F2000', 'zx', [0, 10], 10, (p) => p.x > p.z - 0.02, [10, 0, 10]],
    ['G19 G3 Y5 Z5 J0 K5 F1000', 'yz', [0, 5], 5, (p) => p.z < p.y + 0.02, [0, 5, 5]],
  ];
  for (const [line, [a, b], [ca, cb], r, side, end] of cases) {
    // Grbl rounds the chord count down, so the error can pass $12 = 0.002 mm slightly. The chord ends and the position are both on whole steps: up to 0.018 mm more.
    const t = await traceLine(c, sim, line);
    assert.ok(t.seen.length > 20, line);
    for (const p of t.seen) {
      const miss = r - Math.hypot(p[a] - ca, p[b] - cb);
      assert.ok(miss > -0.018 && miss < 0.0203, `${line}: ${miss} mm inside the circle at ${JSON.stringify(p)}`);
      assert.ok(side(p), `${line}: wrong way round at ${JSON.stringify(p)}`);
    }
    assert.deepStrictEqual(['x', 'y', 'z'].map((q) => +t.end[q].toFixed(3) + 0), end, line);
  }
  await done();
});
test('a full circle takes its real time and a feed hold stops on it', async () => {
  const { c, sim, done } = await boot({ speed: 1 });
  await c.cmd('G53 G0 X-40 Y-40'); await c.idle();
  const x = sim.machine.pos.x, y = sim.machine.pos.y;
  await c.cmd('G91');
  const t0 = Date.now();
  c.write('G2 X0 Y0 I10 F3000\n'); await pause(400); // 62.83 mm at 50 mm/s: 1.26 s
  c.write('!'); await pause(200);
  assert.match(await c.status(), /^<Hold:0\|/);
  const p = { ...sim.machine.pos };
  assert.ok(near(Math.hypot(p.x - x - 10, p.y - y), 10, 0.0203));
  assert.ok(p.y > y + 5 || p.x > x + 10, 'clockwise from the left side goes up first');
  await pause(100); assert.deepStrictEqual(sim.machine.pos, p);
  assert.ok(!c.lines.includes('ok'), 'the last chords are not planned yet');
  const t1 = Date.now(); c.write('~'); await c.wait(/^ok$/); await c.idle();
  const ms = 400 + Date.now() - t1;
  assert.ok(ms > 1100 && ms < 1700, `${ms} ms`);
  await done();
});
test('an arc fills the planner with its chords and holds back its ok until the last one fits', async () => {
  const { c, sim, done } = await boot({ speed: 1 });
  await c.cmd('G53 G0 X-40 Y-40'); await c.idle();
  await c.cmd('G91');
  let acked = false;
  const reply = c.cmd('G2 X0 Y0 I10 F3000').then((r) => { acked = true; return r; });
  await pause(100);
  assert.strictEqual(acked, false);
  assert.match(await c.status(), /\|Bf:0,/);
  assert.strictEqual(await reply, 'ok');
  assert.match(await c.status(), /^<Run\|/);
  // A reset while the ok is still held back must not send it later.
  await c.idle(); c.write('G2 X0 Y0 I10 F3000\n'); await pause(100);
  c.lines.length = 0; c.write('\x18');
  await c.wait(/^Grbl/); await pause(200);
  assert.ok(!c.lines.includes('ok'));
  assert.strictEqual(sim.machine.sync, false);
  await done();
});
test('bad arcs get Grbl\'s error codes and do not move', async () => {
  const { c, sim, done } = await boot();
  await c.cmd('G53 G0 X-600 Y-600'); await c.idle();
  await c.cmd('G91');
  const before = { ...sim.machine.pos };
  for (const [line, reply] of [
    ['G2 X10 Y10 I10', 'error:22'], ['G2 I10 F1000', 'error:26'], ['G2 Z-5 I10 F1000', 'error:27'],
    ['G2 X10 Y10 I9 F1000', 'error:33'], ['G2 X0 Y0 R5 F1000', 'error:33'], ['G2 X10 Y10 R5 F1000', 'error:34'],
    ['G2 X10 Y10 F1000', 'error:35'],
  ]) assert.strictEqual(await c.cmd(line), reply, line);
  await c.idle();
  assert.deepStrictEqual(sim.machine.pos, before);
  await done();
});

// Measured on the machine, 2026-12-31, in the middle of its travel: the time from the first line to the last report of motion.
const straight = (points, feed) => ['G21 G90', ...points.map(([x, y]) => `G1 X${(x - 600).toFixed(3)} Y${(y - 600).toFixed(3)} F${feed}`)];
const upTo = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const timed = [
  ['1 mm there and back', [[1, 0], [0, 0]], 3000, 168],
  ['10 mm there and back', [[10, 0], [0, 0]], 3000, 613],
  ['100 mm there and back at full speed', [[100, 0], [0, 0]], 5000, 2749],
  ['ten 5 mm squares', upTo(40, (i) => [[5, 5, 0, 0][i % 4], [0, 5, 5, 0][i % 4]]), 3000, 7160],
  ['40 zigzags of 30 degrees', upTo(40, (i) => [2 * (i + 1), i % 2 ? 0 : 0.536]), 3000, 3148],
  ['100 moves of 1 mm in line', upTo(100, (i) => [i + 1, 0]), 5000, 1367],
  ['1500 short moves in a spiral', upTo(1500, (i) => { const a = i / 40, r = 5 + 40 * i / 30000; return [r * Math.cos(a), r * Math.sin(a)]; }), 3000, 6357],
];
test('motion takes the machine\'s time', async () => {
  // Each on its own emulator, all at once: they run in real time.
  const wrong = await Promise.all(timed.map(async ([name, points, feed, real]) => {
    const { c, sim, done } = await boot({ speed: 1, locked: false, home: false });
    Object.assign(sim.machine.pos, { x: -600, y: -600, z: -20 }); sim.machine.at = { ...sim.machine.pos };
    const t0 = performance.now();
    assert.ok((await c.stream(straight(points, feed))).every((r) => r.reply === 'ok'));
    await c.idle();
    const ms = performance.now() - t0;
    await done();
    return Math.abs(ms - real) < 60 + real * 0.08 ? [] : [`${name}: ${Math.round(ms)} ms, the machine took ${real}`];
  }));
  assert.deepStrictEqual(wrong.flat(), []);
});
test('homing takes the machine\'s time: 20.41 s from X-600 Y-600 Z-20, 1.90 s from home', async () => {
  const { c, done } = await boot({ speed: 20 });
  const time = async () => { const t = performance.now(); await c.cmd('$H'); return (performance.now() - t) * 20 / 1000; };
  assert.ok(near(await time(), 1.9, 0.8));
  await c.cmd('G0 X-600 Y-600 Z-20'); await c.idle();
  assert.ok(near(await time(), 20.41, 0.8));
  await done();
});
test('a hold also works at rest, and lines sent during a hold wait for the resume', async () => {
  const { c, done } = await boot();
  c.write('!');
  assert.match(await c.status(), /^<Hold:0\|/);
  c.lines.length = 0; c.write('$G\n'); await pause(100);
  assert.deepStrictEqual(c.lines, []);
  c.write('~'); await c.wait(/^\[GC:/); await c.wait(/^ok$/);
  assert.match(await c.status(), /^<Idle\|/);
  await done();
});
test('M0, M30 and a changed work system wait for the motion before them; a dwell reports Idle', async () => {
  const { c, sim, done } = await boot({ speed: 1 });
  const after = async (line, reply = /^ok$/) => { await c.cmd('G91 G1 X-10 F3000'); c.lines.length = 0; c.write(line + '\n'); await pause(100); assert.deepStrictEqual(c.lines, [], line); await c.wait(reply); };
  await after('G55'); await c.cmd('G54');
  await after('M30', /Pgm End/); assert.strictEqual(await c.wait(/./), 'ok');
  await c.cmd('G91 G1 X-10 F3000'); c.lines.length = 0; c.write('M0\n'); await pause(500);
  assert.deepStrictEqual(c.lines, []); assert.match(await c.status(), /^<Hold:0\|/);
  c.write('~'); await c.wait(/^ok$/);
  c.write('G4 P0.2\n'); await pause(50); assert.match(await c.status(), /^<Idle\|/); await c.wait(/^ok$/);
  assert.strictEqual(sim.machine.state, 'Idle');
  await done();
});
test('a program line during a jog gets error:9', async () => {
  const { c, done } = await boot({ speed: 1 });
  await c.cmd('$J=G91 G21 X-100 F3000'); await pause(50);
  assert.strictEqual(await c.cmd('G21'), 'error:9');
  await done();
});
test('the same override byte sent again at once counts once', async () => {
  const { c, sim, done } = await boot();
  c.write(Buffer.from([0x92, 0x92, 0x92, 0x92, 0x92])); await pause(30);
  assert.strictEqual(sim.machine.ov.feed, 90);
  c.write(Buffer.from([0x92])); await pause(30);
  assert.strictEqual(sim.machine.ov.feed, 80);
  await done();
});
test('the machine stands on whole steps while the work zero keeps the exact target', async () => {
  const { c, sim, done } = await boot();
  await c.cmd('G53 G0 X-100.254 Y-600 Z-20.001'); await c.idle();
  assert.match(await c.status(), /MPos:-100\.250,-600\.000,-20\.000/);
  await c.cmd('G10 L20 P1 X0');
  assert.ok(near(sim.machine.wcs[54].x, -100.254, 1e-6));
  await done();
});
