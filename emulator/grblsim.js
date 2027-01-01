#!/usr/bin/env node
// GRBL 1.1h TCP emulator of a Shapeoko 5 Pro with a BitSetter, for testing G-code senders.
// Loopback only. No serial ports, no hardware, no LAN. See README.md for what is
// measured, what is assumed, and what is not simulated.
'use strict';
const net = require('net');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

// Shapeoko 5 Pro $$ from the machine's Carbide Motion debug dump (2026-12-19). --settings replaces them with any "$n=v" or "n = v, ..." dump.
const SETTINGS = {
  0: '10', 1: '255', 2: '6', 3: '0', 4: '0', 5: '1', 6: '0', 10: '255', 11: '0.020', 12: '0.002', 13: '0',
  20: '0', 21: '0', 22: '1', 23: '0', 24: '500.000', 25: '2000.000', 26: '25', 27: '1.500',
  30: '24000', 31: '0', 32: '0', 100: '80.000', 101: '80.000', 102: '160.000', 110: '5000.000', 111: '5000.000',
  112: '3000.000', 120: '500.000', 121: '500.000', 122: '500.000', 130: '1250.000', 131: '1250.000', 132: '155.000',
};
const DEFAULTS = {
  port: 23, speed: 1, jogSpeed: null, m6: 'error', banner: "Grbl 1.1h ['$' for help]", settingsFile: null,
  sensor: [-1.5, -1221.5],   // BitSetter MPos X,Y (Carbide Motion config)
  sensorRadius: 10,
  refTripZ: -144.144,        // [PRB] Z with the reference tool (measured, two probes agree)
  stockZ: -110,              // reference-tool tip Z touching stock away from the sensor (invented)
  overtravel: [[200, 0.162], [800, 0.719]], // measured stop-past-trip (mm) at feed (mm/min)
  release: 0.044,            // switch releases this far above the trip Z (measured, G38.4 at F50)
  stuck: false,              // switch never releases (fault injection)
  tools: {},                 // optional T word -> bit length (mm vs reference); default: T never changes the bit
  locked: true,              // boot into the homing lock when $22=1, as the machine does
  contact: false,            // hold the probe input closed (fault injection)
  split: false,              // send every line in two TCP writes
  onLine: null,              // (line) => reply to send instead of running the line, null for no reply, undefined to run it
  logdir: null, quiet: false,
};
const PLANNER = 14;          // free blocks reported idle (Bf:14 in the machine's log)
const RX_BUF = 128;
const RT_NAMES = { 0x18: 'SOFT_RESET', 0x84: 'SAFETY_DOOR', 0x85: 'JOG_CANCEL', 0x87: 'COMPLETE_STATUS(grblHAL probe)',
  0x90: 'FEED_OV_100', 0x91: 'FEED_OV_+10', 0x92: 'FEED_OV_-10', 0x93: 'FEED_OV_+1', 0x94: 'FEED_OV_-1',
  0x95: 'RAPID_OV_100', 0x96: 'RAPID_OV_50', 0x97: 'RAPID_OV_25', 0x99: 'SPINDLE_OV_100', 0x9A: 'SPINDLE_OV_+10',
  0x9B: 'SPINDLE_OV_-10', 0x9C: 'SPINDLE_OV_+1', 0x9D: 'SPINDLE_OV_-1', 0x9E: 'SPINDLE_STOP', 0xA0: 'FLOOD', 0xA1: 'MIST',
  0x3F: '?', 0x21: '! FEED_HOLD', 0x7E: '~ CYCLE_START' };
const GRBL_LETTERS = new Set('FGIJKLMNPRSTXYZ'.split(''));
const AX = ['x', 'y', 'z'];
const zero = () => ({ x: 0, y: 0, z: 0 });
const r3 = (v) => v.toFixed(3);

function parseSettings(text) {
  const out = {};
  for (const l of text.split(/\r?\n/)) {
    const m = l.match(/^\s*\$?(\d+)\s*=\s*([-\d.]+)/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

// Piecewise-linear overtravel through (0,0) and the measured points; last slope beyond.
function overtravelAt(table, feed) {
  const pts = [[0, 0], ...table].sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < pts.length; i++) {
    const [f0, d0] = pts[i - 1], [f1, d1] = pts[i];
    if (feed <= f1 || i === pts.length - 1) return Math.max(0, d0 + (d1 - d0) * (feed - f0) / (f1 - f0));
  }
  return 0;
}

function createSim(options = {}) {
  const o = { ...DEFAULTS, ...options };
  const ev = new EventEmitter();
  const settings = { ...SETTINGS };
  if (o.settingsFile) Object.assign(settings, parseSettings(fs.readFileSync(o.settingsFile, 'utf8')));
  const S = (n) => parseFloat(settings[n]);

  // ---------- logging ----------
  let jl = null, tl = null, TEXT = null;
  if (o.logdir) {
    fs.mkdirSync(o.logdir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    TEXT = path.join(o.logdir, `traffic-${stamp}.log`);
    jl = fs.createWriteStream(path.join(o.logdir, `traffic-${stamp}.jsonl`), { flags: 'a' });
    tl = fs.createWriteStream(TEXT, { flags: 'a' });
  }
  let statusPolls = 0;
  function log(dir, data, extra = {}) {
    const t = new Date().toISOString();
    if (jl) jl.write(JSON.stringify({ t, dir, data, ...extra }) + '\n');
    if (dir === 'rx-rt' && data === '?') { statusPolls++; return; }
    if (dir === 'tx' && data.startsWith('<')) return;
    const tag = { rx: 'SENDER >>', 'rx-rt': 'SENDER >>', tx: 'SIM    <<', sim: 'SIM   ##', conn: 'CONN  ##' }[dir] || dir;
    const line = `${tag} ${data}`;
    if (tl) tl.write(`${t} ${line}\n`);
    if (!o.quiet) console.log(line);
  }
  const note = (msg) => { log('sim', msg); ev.emit('note', msg); };

  // ---------- machine state ----------
  let m;
  function powerOn() {
    m = {
      state: S(22) === 1 && o.locked ? 'Alarm' : 'Idle', homed: false, pos: zero(), at: zero(),
      wcs: { 54: zero(), 55: zero(), 56: zero(), 57: zero(), 58: zero(), 59: zero() },
      g28: zero(), g30: zero(), g92: zero(), tlo: 0, prb: { ...zero(), ok: 0 },
      modal: { motion: 'G0', wcs: 54, plane: 'G17', units: 'G21', dist: 'G90', feedMode: 'G94', spindle: 'M5', coolant: 'M9' },
      feed: 0, sp: 0, tool: 0, bit: 0, check: false, sync: false, arcWait: false, pressed: false, holdPin: false,
      ov: { feed: 100, rapid: 100, spindle: 100 }, queue: [], cur: null, brake: null, v: 0, exit2: 0, replan: true, spStop: false, homeQuery: false, wcoIn: 0, ovIn: 0, lastWco: '', lastOv: '',
    };
  }
  powerOn();
  const wco = () => {
    const w = m.wcs[m.modal.wcs];
    return { x: w.x + m.g92.x, y: w.y + m.g92.y, z: w.z + m.g92.z + m.tlo };
  };
  const overSensor = () => Math.hypot(m.pos.x - o.sensor[0], m.pos.y - o.sensor[1]) <= o.sensorRadius;
  const tripZ = () => (overSensor() ? o.refTripZ : o.stockZ) + m.bit;
  // Probe input with hysteresis: closes at the trip Z, opens `release` mm above it.
  function updateSwitch() {
    const t = tripZ();
    if (o.contact || (!m.pressed && m.pos.z <= t + 1e-9)) m.pressed = true;
    else if (m.pressed && !o.stuck && m.pos.z > t + (overSensor() ? o.release : 0) + 1e-9) m.pressed = false;
  }

  // ---------- output ----------
  let sock = null, off = false, handled = '', output = Promise.resolve();
  function send(line) {
    if (off) return;
    log('tx', line); ev.emit('tx', line);
    if (line === 'ok') { ev.emit('ack', handled); acked ||= performance.now(); }
    const s = sock;
    if (!s) return;
    if (!o.split) { s.write(line + '\r\n'); return; }
    output = output.then(async () => {
      if (!s.destroyed) s.write(line.slice(0, 2));
      await new Promise((r) => setTimeout(r, 2));
      if (!s.destroyed) s.write(line.slice(2) + '\r\n');
    });
  }
  function statusReport() {
    updateSwitch();
    const st = m.state === 'Hold' ? (m.brake ? 'Hold:1' : 'Hold:0') : m.state === 'Door' ? 'Door:0' : m.state;
    let s = `<${st}`;
    const p = m.pos, w = wco();
    if (S(10) & 1) s += `|MPos:${r3(p.x)},${r3(p.y)},${r3(p.z)}`;
    else s += `|WPos:${r3(p.x - w.x)},${r3(p.y - w.y)},${r3(p.z - w.z)}`;
    if (S(10) & 2) s += `|Bf:${Math.max(0, PLANNER - planned())},${Math.max(0, RX_BUF - pendingBytes() + parsing())}`;
    if (m.cur?.number) s += '|Ln:' + m.cur.number;
    const rate = m.cur?.home ? 0 : Math.round(m.v * 60);
    const rpm = m.modal.spindle === 'M5' || m.spStop ? 0 : Math.min(S(30), Math.round(m.sp * m.ov.spindle / 100));
    s += `|FS:${rate},${rpm}`;
    if (m.pressed || m.holdPin) s += `|Pn:${m.pressed ? 'P' : ''}${m.holdPin ? 'H' : ''}`;
    const wcoS = `${r3(w.x)},${r3(w.y)},${r3(w.z)}`;
    const ovS = `${m.ov.feed},${m.ov.rapid},${m.ov.spindle}`;
    // Grbl's counters: WCO every 30 reports in motion and 10 at rest, Ov every 20 and 10. A change shows at once.
    const active = !['Idle', 'Alarm', 'Check', 'Sleep'].includes(m.state);
    if (wcoS !== m.lastWco) { m.lastWco = wcoS; m.wcoIn = 0; }
    if (ovS !== m.lastOv) { m.lastOv = ovS; m.ovIn = 0; }
    if (m.wcoIn > 0) m.wcoIn--;
    else { m.wcoIn = active ? 29 : 9; if (!m.ovIn) m.ovIn = 1; s += `|WCO:${wcoS}`; }
    if (m.ovIn > 0) m.ovIn--;
    else {
      m.ovIn = active ? 19 : 9;
      s += `|Ov:${ovS}`;
      if (rpm) s += m.modal.spindle === 'M4' ? '|A:C' : '|A:S';
    }
    send(s + '>');
  }
  function alarm(code, why) {
    note(`ALARM:${code} (${why})`);
    m.queue = []; m.cur = null; m.brake = null; m.v = 0; m.at = { ...m.pos }; m.state = 'Alarm'; m.sync = m.arcWait = false;
    if (code === 1 || code === 2 || code === 3) m.homed = false;
    m.halted = code === 1; // after a hard limit Grbl runs no line until a reset
    send(`ALARM:${code}`);
  }

  // ---------- motion engine: Grbl's planner (planner.c) ----------
  const TICK = 20;
  const INDEX = { x: 0, y: 1, z: 2 };
  const stepped = (v, a) => Math.round(v * S(100 + INDEX[a])) / S(100 + INDEX[a]);
  const moving = () => !!m.cur?.u;
  const busy = () => !!m.cur || m.queue.length > 0;
  // Blocks in the planner, with the one in motion. A dwell or a homing cycle is not one, and runs alone.
  const planned = () => (moving() ? 1 : 0) + (m.queue[0]?.u ? m.queue.length : 0);
  const nominal = (b) => (b.kind === 'rapid' ? b.max * m.ov.rapid / 100 : Math.min(b.feed / 60 * (b.jog || b.probe ? 1 : m.ov.feed / 100), b.max));
  // Put the machine `s` mm along a block, on whole steps.
  function place(b) { for (const a of AX) m.pos[a] = stepped(b.from[a] + b.u[a] * b.s, a); }
  // Queue a straight move from the last programmed position. The machine moves in whole steps; the parser keeps the exact target.
  function enqueue(b) {
    if (b.to) {
      const goal = b.to;
      b.from = m.queue.at(-1)?.to ?? m.cur?.to ?? { ...m.pos };
      b.to = {};
      for (const a of AX) b.to[a] = stepped(goal[a], a);
      m.at = { ...goal };
      const d = AX.map((a) => b.to[a] - b.from[a]);
      b.len = Math.hypot(...d); b.s = 0;
      if (!b.len) { if (b.probe) probeEnd(b, false); return; }
      const limit = (n, u) => Math.min(...u.map((v, i) => (v ? S(n + i) / Math.abs(v) : Infinity)));
      const u = d.map((v) => v / b.len);
      b.u = { x: u[0], y: u[1], z: u[2] };
      b.a = limit(120, u); b.max = limit(110, u) / 60;
      // Corner speed from the junction deviation $11. From rest it is zero.
      const before = m.queue.at(-1) ?? m.cur;
      b.corner2 = 0;
      if (before?.u) {
        const w = AX.map((a) => before.u[a]), cos = -w.reduce((n, v, i) => n + v * u[i], 0);
        if (cos < -0.999999) b.corner2 = Infinity;
        else if (cos <= 0.999999) {
          const turn = u.map((v, i) => v - w[i]), size = Math.hypot(...turn), half = Math.sqrt(0.5 * (1 - cos));
          b.corner2 = limit(120, turn.map((v) => v / size)) * S(11) * half / (1 - half);
        }
      }
      m.replan = true;
    }
    m.queue.push(b);
    if (!['Hold', 'Alarm', 'Sleep', 'Door'].includes(m.state)) startNext();
  }
  function startNext() {
    if (m.cur || !m.queue.length) return;
    const b = m.cur = m.queue.shift();
    m.replan = true;
    if (b.u) b.rate = Math.round(nominal(b) * 60);
    else { b.t = 0; b.start = { ...m.pos }; }
    if (m.state === 'Hold') return;
    if (b.u && !b.jog) m.probed = false;
    // Measured: a dwell reports Idle.
    m.state = b.jog && !b.asRun ? 'Jog' : b.home ? 'Home' : b.u ? 'Run' : 'Idle';
  }
  // The square of the speed at which the current block must end, so that the machine can stop at the end of the planner.
  function exitSpeed() {
    let v2 = 0;
    for (let i = Math.min(m.queue.length, PLANNER - 1) - 1; i >= 0; i--) {
      const b = m.queue[i], before = i ? m.queue[i - 1] : m.cur;
      v2 = Math.min(b.corner2, nominal(b) ** 2, nominal(before) ** 2, v2 + 2 * b.a * b.len);
    }
    return v2;
  }
  const speedOf = (b) => (b.kind === 'dwell' ? 1 : b.jog ? o.jogSpeed ?? o.speed : o.speed);
  // Measured: Grbl has about 35 ms of motion prepared, which it finishes before it slows down.
  const PREPARED = 0.035;
  // Slow down at $120-$122, then call `after`. Feed hold and jog cancel.
  function brake(after) {
    if (m.brake) return;
    if (!moving() || m.cur.probe || !m.v) { m.v = 0; after(); return; }
    m.brake = { after, wait: PREPARED };
  }
  function braked() { const { after } = m.brake; m.brake = null; m.v = 0; m.replan = true; after(); }
  function finish(b) {
    if (b.u) { b.s = b.len; place(b); updateSwitch(); }
    m.cur = null;
    if (b.probe) probeEnd(b, !!b.decel);
    if (b.done) b.done();
    if (m.cur || m.state === 'Alarm') return;
    if (m.state !== 'Hold') startNext();
    else if (m.brake && m.queue.length) { m.cur = m.queue.shift(); m.cur.rate = Math.round(nominal(m.cur) * 60); }
    if (!m.cur) { m.v = 0; if (m.brake) braked(); }
  }
  // Run the machine for up to h seconds, at most to the end of the block. Returns the time used.
  function advance(h) {
    const b = m.cur;
    if (!b.u) {
      const used = Math.min(h, b.secs - b.t);
      b.t += used;
      if (b.goal) for (const a of AX) m.pos[a] = b.start[a] + (b.goal[a] - b.start[a]) * (b.secs ? b.t / b.secs : 1);
      if (b.t >= b.secs - 1e-9) finish(b);
      return used;
    }
    const v = m.v, left = b.len - b.s;
    let w;
    if (m.brake?.wait > 0) h = Math.min(h, m.brake.wait);
    const slowing = m.brake && !(m.brake.wait > 0);
    if (slowing) { h = Math.min(h, v / b.a); w = Math.max(0, v - b.a * h); }
    else {
      if (m.replan) { m.exit2 = b.probe ? 0 : exitSpeed(); m.replan = false; }
      const n = nominal(b);
      w = v <= n ? Math.min(v + b.a * h, n) : Math.max(v - b.a * h, n);
      w = Math.min(w, Math.max(b.a * h / 2, Math.sqrt(m.exit2 + 2 * b.a * Math.max(0, left - v * h))));
    }
    const ds = (v + w) / 2 * h;
    if (ds >= left) {
      const part = left / ds;
      if (m.brake) m.brake.wait -= h * part;
      m.v = v + (w - v) * part;
      if (!slowing) m.v = Math.min(m.v, Math.sqrt(m.exit2));
      finish(b);
      return h * part;
    }
    b.s += ds; m.v = w;
    if (m.brake) m.brake.wait -= h;
    place(b);
    if (b.probe && !b.decel) probeCheck(b);
    if (slowing && !(w > 1e-9)) braked();
    return h;
  }
  function cancelJog() {
    brake(() => { m.queue = m.queue.filter((b) => !b.jog); m.cur = null; m.at = { ...m.pos }; m.state = 'Idle'; note('jog cancelled'); });
  }
  function settle() { if (!m.cur && !m.queue.length && ['Run', 'Jog', 'Home'].includes(m.state)) m.state = m.check ? 'Check' : 'Idle'; }
  // Timers are coarse (about 16-32 ms on Windows), so every call catches up with the time that passed. A sender answers
  // an ok within a few milliseconds: the machine's clock waits for that, then catches up, so short moves do not run dry.
  let clock = performance.now(), owed = 0, working = false, acked = 0, contactZ;
  const machineTime = () => clock / 1000 - owed;
  function tick() {
    if (working) return;
    const now = performance.now();
    owed = Math.min(0.25, owed + (now - clock) / 1000); clock = now;
    working = true; contactZ = undefined;
    try {
      for (;;) {
        processPending();
        if (!m.cur || (['Hold', 'Alarm', 'Sleep', 'Door'].includes(m.state) && !m.brake)) { owed = 0; break; }
        if (owed < 1e-7) break;
        if (acked && !m.sync && performance.now() - acked < (pending.length ? 2 : 4) && (!pending.length || owed < 0.1)) {
          break; // the next line or the next timer goes on from here
        }
        acked = 0;
        const speed = speedOf(m.cur);
        owed -= advance(Math.min(owed * speed, 0.001 * Math.max(1, speed / 20))) / speed;
        settle();
      }
      settle();
      updateSwitch();
    } finally { working = false; }
  }
  const timer = setInterval(tick, TICK);
  timer.unref();

  // ---------- probe ----------
  function probeCheck(b) {
    const toward = b.probe === 'G38.2' || b.probe === 'G38.3';
    // The sensor is read once in each tick: it may come from a file.
    contactZ ??= tripZ() + (toward || !overSensor() ? 0 : o.release);
    const zTrip = contactZ;
    const z = b.from.z + b.u.z * b.s;
    if (toward ? z > zTrip + 1e-9 : z <= zTrip + 1e-9 || o.stuck) return;
    // The trip point on the way (the machine may have passed it by one step of the calculation).
    const dz = b.u.z, s = dz ? Math.min(b.s, Math.max(0, (zTrip - b.from.z) / dz)) : b.s;
    const latch = {};
    for (const a of AX) latch[a] = b.from[a] + b.u[a] * s;
    m.pressed = toward;
    // Decelerate past the trip: the latched [PRB] differs from where the machine stops.
    const over = Math.min(overtravelAt(o.overtravel, m.v * 60), b.len - s);
    note(`probe ${b.probe} trip latched at MPos Z=${r3(latch.z)}; decelerating ${r3(over)} mm at F${Math.round(m.v * 60)}`);
    b.latch = latch; b.decel = true;
    b.from = { ...latch }; b.len = over; b.s = 0;
    if (over > 0) b.a = m.v * m.v / (2 * over);
    m.replan = true;
  }
  function probeEnd(c, hit) {
    const p = hit ? c.latch : m.pos;
    const noError = c.probe === 'G38.3' || c.probe === 'G38.5';
    if (!hit && !noError) alarm(5, 'probe fail: no contact within travel');
    m.probed = true;
    m.prb = { x: stepped(p.x, 'x'), y: stepped(p.y, 'y'), z: stepped(p.z, 'z'), ok: hit ? 1 : 0 };
    m.at = { ...m.pos };
    send(`[PRB:${r3(m.prb.x)},${r3(m.prb.y)},${r3(m.prb.z)}:${m.prb.ok}]`);
    note(`probe ${c.probe} ${hit ? 'contact' : 'no contact'}: [PRB] Z=${r3(p.z)}, stopped at MPos Z=${r3(m.pos.z)}, switch ${m.pressed ? 'pressed' : 'open'} (bit delta ${r3(m.bit)} mm)`);
    m.sync = false;
    send('ok');
  }

  // ---------- G-code ----------
  function parseWords(line) {
    const s = line.replace(/\([^)]*\)/g, '').replace(/;.*$/, '').replace(/\s+/g, '').toUpperCase();
    const words = [];
    const re = /([A-Z])([-+]?[0-9]*\.?[0-9]+)/y;
    let mm;
    re.lastIndex = 0;
    while (re.lastIndex < s.length) {
      if (!/[A-Z]/.test(s[re.lastIndex])) return { err: 'error:1', why: `expected letter at '${s.slice(re.lastIndex)}'` };
      mm = re.exec(s);
      if (!mm) return { err: 'error:2', why: `bad number at '${s.slice(re.lastIndex)}'` };
      words.push([mm[1], parseFloat(mm[2]), mm[2]]);
    }
    return { words };
  }
  const unsupported = (line, why) => { note(`UNSUPPORTED (${why}) in: ${line}`); ev.emit('unsupported', { line, why }); return 'error:20'; };
  const lastTarget = () => m.at; // Grbl's gc_state.position
  // Grbl 1.1 gc_execute_line and mc_arc: the ends of an arc's chords, or an error.
  function arc(v, from, to, cw, uf) {
    const [a, b] = { G17: ['x', 'y'], G18: ['z', 'x'], G19: ['y', 'z'] }[m.modal.plane];
    const lin = AX.find((q) => q !== a && q !== b), word = { x: 'I', y: 'J', z: 'K' };
    if (v[a.toUpperCase()] === undefined && v[b.toUpperCase()] === undefined) return { err: 'error:27' };
    const x = to[a] - from[a], y = to[b] - from[b];
    let i, j, radius;
    if (v.R !== undefined) {
      if (AX.every((q) => to[q] === from[q])) return { err: 'error:33' };
      radius = v.R * uf;
      const h2 = 4 * radius * radius - x * x - y * y;
      if (h2 < 0) return { err: 'error:34' };
      const h = Math.sqrt(h2) / Math.hypot(x, y) * (cw ? -1 : 1) * (radius < 0 ? -1 : 1);
      i = 0.5 * (x - y * h); j = 0.5 * (y + x * h); radius = Math.abs(radius);
    } else {
      if (v[word[a]] === undefined && v[word[b]] === undefined) return { err: 'error:35' };
      i = (v[word[a]] ?? 0) * uf; j = (v[word[b]] ?? 0) * uf;
      radius = Math.hypot(i, j);
      const dr = Math.abs(Math.hypot(x - i, y - j) - radius);
      if (dr > 0.5 || (dr > 0.005 && dr > 0.001 * radius)) return { err: 'error:33' };
    }
    let turn = Math.atan2(-i * (y - j) + j * (x - i), -i * (x - i) - j * (y - j));
    if (cw) { if (turn >= -5e-7) turn -= 2 * Math.PI; } else if (turn <= 5e-7) turn += 2 * Math.PI;
    const n = Math.max(1, Math.floor(Math.abs(0.5 * turn * radius) / Math.sqrt(S(12) * (2 * radius - S(12)))) || 0);
    const path = [];
    for (let k = 1; k <= n; k++) {
      const t = turn * k / n, p = { ...to };
      if (k < n) {
        p[a] = from[a] + i - i * Math.cos(t) + j * Math.sin(t);
        p[b] = from[b] + j - i * Math.sin(t) - j * Math.cos(t);
        p[lin] = from[lin] + (to[lin] - from[lin]) * k / n;
      }
      path.push(p);
    }
    return { path };
  }
  // Returns 'ok' | 'error:N' | null (reply comes later)
  function gcode(line, jog = false) {
    const parsed = parseWords(line);
    if (parsed.err) { note(`${parsed.err}: ${parsed.why}`); return parsed.err; }
    const gs = [], ms = [], v = {};
    for (const [L, n, raw] of parsed.words) {
      if (!GRBL_LETTERS.has(L)) return unsupported(line, `word ${L}`);
      if (L === 'G') gs.push(raw.replace(/^0+(?=\d)/, '').replace(/^(\d+)\.0+$/, '$1'));
      else if (L === 'M') ms.push(raw.replace(/^0+(?=\d)/, ''));
      else if (v[L] !== undefined) return 'error:25';
      else v[L] = n;
    }
    let pause = false, motion = null, nonModal = null, absOverride = false, units = m.modal.units, dist = m.modal.dist;
    for (const g of gs) {
      if (['0', '1', '2', '3', '38.2', '38.3', '38.4', '38.5', '80'].includes(g)) motion = 'G' + g;
      else if (['4', '10', '28', '30', '28.1', '30.1', '92', '92.1'].includes(g)) nonModal = 'G' + g;
      else if (g === '53') absOverride = true;
      else if (/^5[4-9]$/.test(g)) { if (!jog) m.modal.wcs = parseInt(g, 10); }
      else if (g === '20' || g === '21') units = 'G' + g;
      else if (g === '90' || g === '91') dist = 'G' + g;
      else if (['17', '18', '19'].includes(g)) m.modal.plane = 'G' + g;
      else if (['93', '94'].includes(g)) m.modal.feedMode = 'G' + g;
      else if (g === '43.1') nonModal = 'G43.1';
      else if (g === '49') m.tlo = 0;
      else if (['40', '61', '90.1', '91.1'].includes(g)) { /* accepted, no effect */ }
      else return unsupported(line, `G${g}`);
    }
    const uf = units === 'G20' ? 25.4 : 1;
    if (!jog) { m.modal.units = units; m.modal.dist = dist; }
    if (v.F !== undefined) m.feed = v.F * uf;
    if (v.S !== undefined) m.sp = v.S;
    if (v.T !== undefined) {
      m.tool = v.T;
      if (o.tools[v.T] !== undefined) { m.bit = o.tools[v.T]; note(`T${v.T}: simulated bit now ${r3(m.bit)} mm longer than the reference tool`); }
      else note(`T${v.T}: tool number only; the physical bit is unchanged (${r3(m.bit)} mm)`);
    }
    for (const code of ms) {
      if (code === '3' || code === '4') { m.modal.spindle = 'M' + code; note(`spindle M${code} S${m.sp} (simulated only)`); }
      else if (code === '5') m.modal.spindle = 'M5';
      else if (code === '7' || code === '8' || code === '9') m.modal.coolant = 'M' + code;
      else if (code === '6') {
        if (o.m6 === 'error') { note('M6 reached the controller: Grbl 1.1 rejects it (error:20); the sender should intercept it'); ev.emit('unsupported', { line, why: 'M6' }); return 'error:20'; }
        note('M6 accepted as a no-op (--m6 ok)');
      } else if (code === '0' || code === '1') { m.state = 'Hold'; pause = true; note(`M${code} program pause: Hold until ~`); }
      else if (code === '2' || code === '30') {
        Object.assign(m.modal, { motion: 'G1', wcs: 54, plane: 'G17', dist: 'G90', feedMode: 'G94', spindle: 'M5', coolant: 'M9' });
        m.ov = { feed: 100, rapid: 100, spindle: 100 }; send('[MSG:Pgm End]');
      }
      else return unsupported(line, `M${code}`);
    }
    const P = v.P !== undefined ? Math.round(v.P) : undefined;
    if (nonModal === 'G4') {
      // Grbl's mc_dwell drains the planner, dwells, then replies: ok arrives after both, and
      // later lines wait. Wall-clock time (not --speed): senders dwell to get a fresh status.
      m.sync = true;
      enqueue({ kind: 'dwell', secs: v.P || 0, done: () => { m.sync = false; send('ok'); } });
      return null;
    }
    if (nonModal === 'G10') {
      const L = v.L;
      const idx = P === 0 || P === undefined ? m.modal.wcs : 53 + P;
      if (!(idx >= 54 && idx <= 59)) return 'error:29';
      if (L !== 2 && L !== 20) return unsupported(line, `G10 L${L}`);
      const w = m.wcs[idx];
      for (const a of AX) {
        const val = v[a.toUpperCase()];
        if (val === undefined) continue;
        w[a] = L === 2 ? val * uf : m.at[a] - m.g92[a] - (a === 'z' ? m.tlo : 0) - val * uf;
      }
      note(`G10 L${L} P${P ?? 0} at MPos Z=${r3(m.pos.z)} -> G${idx} offset ${r3(w.x)},${r3(w.y)},${r3(w.z)}`);
      ev.emit('zero', { idx, offset: { ...w }, mpos: { ...m.pos } });
      return 'ok';
    }
    if (nonModal === 'G92') {
      const w = m.wcs[m.modal.wcs], p = lastTarget();
      for (const a of AX) { const val = v[a.toUpperCase()]; if (val !== undefined) m.g92[a] = p[a] - w[a] - (a === 'z' ? m.tlo : 0) - val * uf; }
      note(`G92 -> ${r3(m.g92.x)},${r3(m.g92.y)},${r3(m.g92.z)}`);
      return 'ok';
    }
    if (nonModal === 'G92.1') { m.g92 = zero(); return 'ok'; }
    if (nonModal === 'G28.1') { m.g28 = { ...m.pos }; return 'ok'; }
    if (nonModal === 'G30.1') { m.g30 = { ...m.pos }; return 'ok'; }
    if (nonModal === 'G43.1') { if (v.Z === undefined) return 'error:20'; m.tlo = v.Z * uf; note(`G43.1 TLO=${r3(m.tlo)}`); return 'ok'; }
    const hasAxis = AX.some((a) => v[a.toUpperCase()] !== undefined);
    const target = { ...lastTarget() };
    const w = wco();
    for (const a of AX) {
      const val = v[a.toUpperCase()];
      if (val === undefined) continue;
      if (absOverride) target[a] = val * uf;
      else if (dist === 'G91') target[a] += val * uf;
      else target[a] = val * uf + w[a];
    }
    if (nonModal === 'G28' || nonModal === 'G30') {
      const home = nonModal === 'G28' ? m.g28 : m.g30;
      if (hasAxis) enqueue({ kind: 'rapid', to: { ...target } });
      enqueue({ kind: 'rapid', to: { ...home } });
      return 'ok';
    }
    if (jog) {
      if (!hasAxis) return 'error:3';
      if (v.F === undefined) return 'error:22';
      if (!softLimitOk(target)) return 'error:15';
      // Measured: the first jog after a probe, with no other move between, reports Run and ignores a jog cancel.
      enqueue({ kind: 'feed', to: target, feed: v.F * uf, jog: true, asRun: m.probed });
      m.probed = false;
      return 'ok';
    }
    if (motion) m.modal.motion = motion;
    if (pause) { m.sync = m.paused = true; return null; } // the ok comes after the resume
    if (!hasAxis) return motion === 'G2' || motion === 'G3' ? 'error:26' : 'ok';
    const mo = m.modal.motion;
    if (mo === 'G80') return 'error:20';
    if (!softLimitOk(target)) { alarm(2, 'soft limit'); return 'ok'; }
    if (m.check) return 'ok';
    if (mo === 'G0') { enqueue({ kind: 'rapid', to: target, number: v.N }); return 'ok'; }
    const feed = v.F !== undefined ? v.F * uf : m.feed;
    if (!feed) return 'error:22';
    if (mo === 'G2' || mo === 'G3') {
      const { err, path } = arc(v, lastTarget(), target, mo === 'G2', uf);
      if (err) { note(`${err}: arc ${line}`); return err; }
      if (!path.every(softLimitOk)) { alarm(2, 'soft limit'); return 'ok'; }
      for (const to of path) enqueue({ kind: 'feed', to, feed, number: v.N });
      // Grbl replies once the last chord is in the planner, so a long arc holds back its ok.
      if (planned() <= PLANNER) return 'ok';
      m.sync = m.arcWait = true;
      return null;
    }
    if (mo.startsWith('G38')) {
      // Reached only after the planner drained (needsSync), as Grbl's mc_probe_cycle does.
      updateSwitch();
      const toward = mo === 'G38.2' || mo === 'G38.3';
      if (toward === m.pressed) {
        alarm(4, `probe ${toward ? 'already pressed' : 'not pressed'} before ${mo} at MPos Z=${r3(m.pos.z)} (trip ${r3(tripZ())}, release +${o.stuck ? 'never' : r3(o.release)})`);
        return 'ok';
      }
      m.sync = true;
      enqueue({ kind: 'feed', to: target, feed, probe: mo });
      return null;
    }
    enqueue({ kind: 'feed', to: target, feed, number: v.N });
    return 'ok';
  }
  function softLimitOk(t) {
    if (S(20) !== 1) return true;
    return AX.every((a) => t[a] <= 1e-6 && t[a] >= -S({ x: 130, y: 131, z: 132 }[a]) - 1e-6);
  }

  // ---------- $ commands ----------
  function dollar(line) {
    const u = line.toUpperCase();
    const idle = !busy() && !['Hold', 'Run', 'Jog', 'Home'].includes(m.state);
    if (u === '$') { send('[HLP:$$ $# $G $I $N $x=val $Nx=line $J=line $SLP $C $X $H ~ ! ? ctrl-x]'); return 'ok'; }
    if (u === '$$') { if (!idle) return 'error:8'; for (const k of Object.keys(settings).map(Number).sort((a, b) => a - b)) send(`$${k}=${settings[k]}`); return 'ok'; }
    if (u === '$#') {
      if (!idle) return 'error:8';
      for (let i = 54; i <= 59; i++) { const w = m.wcs[i]; send(`[G${i}:${r3(w.x)},${r3(w.y)},${r3(w.z)}]`); }
      send(`[G28:${r3(m.g28.x)},${r3(m.g28.y)},${r3(m.g28.z)}]`);
      send(`[G30:${r3(m.g30.x)},${r3(m.g30.y)},${r3(m.g30.z)}]`);
      send(`[G92:${r3(m.g92.x)},${r3(m.g92.y)},${r3(m.g92.z)}]`);
      send(`[TLO:${r3(m.tlo)}]`);
      send(`[PRB:${r3(m.prb.x)},${r3(m.prb.y)},${r3(m.prb.z)}:${m.prb.ok}]`);
      return 'ok';
    }
    if (u === '$G') {
      const md = m.modal;
      send(`[GC:${md.motion} G${md.wcs} ${md.plane} ${md.units} ${md.dist} ${md.feedMode} ${md.spindle} ${md.coolant} T${m.tool} F${Math.round(m.feed)} S${Math.round(m.sp)}]`);
      return 'ok';
    }
    if (u === '$I') { send('[VER:1.1h.20190830:]'); send('[OPT:VN2,14,128]'); return 'ok'; }
    if (u === '$N') { send('$N0='); send('$N1='); return 'ok'; }
    if (u === '$X') {
      if (m.state === 'Alarm') { m.state = 'Idle'; send('[MSG:Caution: Unlocked]'); note('unlocked without homing'); }
      return 'ok';
    }
    if (u === '$H') {
      if (S(22) !== 1) return 'error:5';
      if (m.state !== 'Idle' && m.state !== 'Alarm') return 'error:8';
      // Measured: no reply to ? during the cycle, then one Home report and the ok.
      m.state = 'Home'; m.sync = true; m.homeQuery = false;
      // Measured: Z, then X and Y together, at the seek rate $25, and 1.90 s for the slow passes.
      const home = { x: -S(27), y: -S(27), z: -S(27) }, seek = S(25) / 60, d = AX.map((a) => Math.abs(m.pos[a] - home[a]));
      enqueue({ kind: 'home', home: true, secs: d[2] / seek, goal: { ...m.pos, z: home.z } });
      enqueue({ kind: 'home', home: true, secs: 1.9 + Math.max(d[0], d[1]) / seek, goal: home, done: () => {
        m.homed = true; m.sync = false; m.at = { ...m.pos }; note('homing complete (Z, then XY)');
        if (m.homeQuery) statusReport();
        send('ok');
      } });
      return null;
    }
    if (u === '$C') {
      m.check = !m.check;
      send(m.check ? '[MSG:Enabled]' : '[MSG:Disabled]');
      m.state = m.check ? 'Check' : 'Idle';
      if (!m.check) softReset(false);
      return 'ok';
    }
    if (u === '$SLP') { m.state = 'Sleep'; m.queue = []; m.cur = null; send('[MSG:Sleeping]'); return 'ok'; }
    if (u.startsWith('$RST=')) {
      const w = u.slice(5);
      if (w === '#' || w === '*') { for (let i = 54; i <= 59; i++) m.wcs[i] = zero(); m.g28 = zero(); m.g30 = zero(); m.g92 = zero(); }
      note(`$RST=${w} (settings reset not simulated)`); softReset(false); return null;
    }
    if (u.startsWith('$J=')) {
      if (m.state !== 'Idle' && m.state !== 'Jog') return 'error:8';
      return gcode(line.slice(3), true);
    }
    const mm = u.match(/^\$(\d+)=(.+)$/);
    if (mm) {
      if (!idle) return 'error:8';
      settings[mm[1]] = mm[2]; note(`setting $${mm[1]}=${mm[2]} (kept in memory only)`); return 'ok';
    }
    if (/^\$N\d=/.test(u)) return 'ok';
    return 'error:3';
  }

  // ---------- line handling ----------
  // Received lines wait here until Grbl would parse them: planner space, no probe
  // cycle in progress, and an empty planner for lines Grbl synchronizes on
  // (G38.x probe start, G10/G28.1/G30.1 coordinate writes, $ settings writes).
  let pending = [];
  // Measured: a jog is acknowledged about 8 ms after it is sent. Until then a jog cancel is ignored.
  const JOG_PARSE_MS = 8;
  let jogAt = 0;
  // Measured: a reply and its answer take about 6 ms over USB, lines come in at 115200 baud, and Grbl needs 2.7 ms (9 characters)
  // to 4.8 ms (40) for each. In programs of short moves the planner then never fills and the machine runs slower.
  const LINK = 0.006, BYTE = 10 / 115200;
  const work = (line) => 0.002 + 0.000067 * (line.length + 1);
  let arrival = 0, ready = 0; // when the last line came in, and when Grbl was done with the last one it ran
  const pendingBytes = () => pending.reduce((n, l) => n + l.text.length + 1, 0);
  // Lines Grbl runs only when the planner is empty: probes, dwells, stored positions, a changed work offset,
  // a changed spindle or coolant state, and program pause and end.
  function needsSync(line) {
    if (line.startsWith('$')) return /^\$\d+=/.test(line);
    const words = (parseWords(line).words ?? []).map(([letter, n]) => letter + n);
    return words.some((w) => /^(G(38\.\d|4|10|28\.1|30\.1|92|92\.1|43\.1|49)|M(0|1|2|30))$/.test(w)
      || (/^G5[4-9]$/.test(w) && w !== 'G' + m.modal.wcs)
      || (/^M[345]$/.test(w) && w !== m.modal.spindle)
      || (/^M[789]$/.test(w) && w !== m.modal.coolant)
      || (w[0] === 'S' && m.modal.spindle !== 'M5' && w !== 'S' + m.sp));
  }
  // Grbl takes a line out of the receive buffer before it waits for the planner.
  const parsing = () => (pending.length && m.state !== 'Hold' && busy() && !m.sync ? pending[0].text.length + 1 : 0);
  function handleLine(line) {
    log('rx', line);
    ev.emit('rx', line);
    if (!line) { send('ok'); return; }
    if (m.state === 'Sleep') return;
    handled = line;
    let res = o.onLine ? o.onLine(line) : undefined;
    if (res !== undefined) { if (res) send(res); return; }
    const u = line.toUpperCase();
    if (u.startsWith('$J=')) res = m.state === 'Alarm' ? 'error:9' : dollar(line);
    else if (line.startsWith('$')) {
      const allowedInAlarm = ['$', '$$', '$#', '$G', '$I', '$N', '$X', '$H', '$C', '$SLP'].includes(u) || u.startsWith('$RST=') || /^\$\d+=/.test(u);
      res = m.state === 'Alarm' && !allowedInAlarm ? 'error:9' : dollar(line);
    } else if (m.state === 'Alarm' || m.state === 'Jog') res = 'error:9';
    else res = gcode(line);
    if (res) send(res);
  }
  let waited = false; // the next line was ready before the planner had room
  function processPending() {
    if (m.arcWait && planned() <= PLANNER) { m.sync = m.arcWait = false; send('ok'); }
    // Measured: nothing is read during a hold, or while a cancelled jog slows down. The replies come after it.
    while (pending.length && !m.sync && !m.halted && m.state !== 'Hold' && !m.brake) {
      const { text: line, at } = pending[0];
      const done = Math.max(at, ready) + work(line) / o.speed;
      if (moving() && machineTime() < done) break;
      if (/^\$J=/i.test(line) && Date.now() < jogAt) break;
      if (planned() >= PLANNER && !/^\$/.test(line)) { waited = true; break; }
      if (needsSync(line) && busy() && m.state !== 'Alarm') break;
      pending.shift();
      ready = waited || !moving() ? machineTime() : done;
      waited = false;
      handleLine(line);
    }
  }
  function receive(line) {
    tick();
    acked = 0;
    const speed = m.cur ? speedOf(m.cur) : o.speed;
    arrival = Math.max(machineTime() + LINK / speed, arrival) + (line.length + 1) * BYTE / speed;
    pending.push({ text: line.trim(), at: arrival });
    ev.emit('line', line.trim(), pendingBytes());
    if (/^\s*\$J=/i.test(line) && m.state === 'Idle') { jogAt = Date.now() + JOG_PARSE_MS; setTimeout(tick, JOG_PARSE_MS + 1); }
    if (pendingBytes() > RX_BUF) note(`WARNING sender overfilled Grbl's ${RX_BUF}-byte receive buffer (${pendingBytes()} bytes unprocessed)`);
    tick();
  }
  function softReset(banner = true) {
    const homing = m.state === 'Home', inMotion = m.brake || homing || (moving() && m.state !== 'Hold');
    m.queue = []; m.cur = null; m.brake = null; m.v = 0; m.at = { ...m.pos }; m.spStop = m.paused = false; arrival = ready = 0; waited = false; pending = []; m.sync = m.arcWait = m.halted = m.probed = false;
    m.modal.spindle = 'M5'; m.modal.coolant = 'M9';
    Object.assign(m.modal, { motion: 'G0', wcs: 54, plane: 'G17', units: 'G21', dist: 'G90', feedMode: 'G94' });
    m.feed = m.sp = m.tool = 0;
    m.ov = { feed: 100, rapid: 100, spindle: 100 };
    if (inMotion && m.state !== 'Alarm') { m.homed = false; m.state = 'Alarm'; send(homing ? 'ALARM:6' : 'ALARM:3'); if (homing) send('ok'); note('reset while in motion: position lost, homing required'); }
    else if (m.state !== 'Alarm') m.state = 'Idle';
    if (banner) greet();
  }
  // Measured: a hold also works at rest.
  function feedHold() { if (m.state === 'Run' || m.state === 'Idle') { m.state = 'Hold'; brake(() => {}); } }
  const flagged = {};
  function realtime(b) {
    tick();
    ev.emit('realtime', b);
    const name = RT_NAMES[b] || ('0x' + b.toString(16));
    log('rx-rt', b === 0x3f ? '?' : name, { hex: '0x' + b.toString(16) });
    // Measured: Grbl keeps one flag for each override, so the same byte sent again at once counts once.
    // Acceptance fault: keep the first feed decrement flagged through the second.
    if (o.coalesceFeed && b === 0x92 && flagged[b] !== undefined) { o.coalesceFeed = false; return; }
    if (b >= 0x90 && b <= 0x9d) { if (performance.now() - (flagged[b] ?? -9) < 2) return; flagged[b] = performance.now(); m.replan = true; }
    switch (b) {
      case 0x3f: if (m.state === 'Home') m.homeQuery = true; else statusReport(); break;
      case 0x21:
        if (m.state === 'Jog') cancelJog();
        else feedHold();
        break;
      case 0x7e: if (m.state === 'Hold' && !m.brake) { m.spStop = false; m.state = moving() || m.queue.length ? 'Run' : 'Idle'; if (m.paused) { m.paused = m.sync = false; send('ok'); } startNext(); } break;
      case 0x18: softReset(true); break;
      case 0x85: if (m.state === 'Jog') cancelJog(); break;
      case 0x87: note('0x87 ignored (Grbl 1.1 discards it; gSender uses this to tell Grbl from grblHAL)'); break;
      case 0x90: m.ov.feed = 100; break;
      case 0x91: m.ov.feed = Math.min(200, m.ov.feed + 10); break;
      case 0x92: m.ov.feed = Math.max(10, m.ov.feed - 10); break;
      case 0x93: m.ov.feed = Math.min(200, m.ov.feed + 1); break;
      case 0x94: m.ov.feed = Math.max(10, m.ov.feed - 1); break;
      case 0x95: m.ov.rapid = 100; break;
      case 0x96: m.ov.rapid = 50; break;
      case 0x97: m.ov.rapid = 25; break;
      case 0x9e: if (m.state === 'Hold' && !m.brake && m.modal.spindle !== 'M5') { m.spStop = !m.spStop; if (!m.spStop) send('[MSG:Restoring spindle]'); } break;
      case 0x99: m.ov.spindle = 100; break;
      case 0x9a: m.ov.spindle = Math.min(200, m.ov.spindle + 10); break;
      case 0x9b: m.ov.spindle = Math.max(10, m.ov.spindle - 10); break;
      case 0x9c: m.ov.spindle = Math.min(200, m.ov.spindle + 1); break;
      case 0x9d: m.ov.spindle = Math.max(10, m.ov.spindle - 1); break;
      default: break;
    }
  }

  // ---------- operator controls (not part of the Grbl protocol) ----------
  function control(cmd) {
    const [k, a] = cmd.trim().split(/\s+/);
    if (k === 'bit' && a !== undefined && !isNaN(+a)) { m.bit = +a; note(`operator changed the bit: now ${r3(m.bit)} mm longer than the reference tool`); }
    else if (k === 'release' && a !== undefined && !isNaN(+a)) { o.release = +a; note(`BitSetter release set to ${r3(o.release)} mm above trip`); updateSwitch(); }
    else if (k === 'stuck') { o.stuck = a !== 'off'; note(`BitSetter stuck ${o.stuck ? 'on' : 'off'}`); updateSwitch(); }
    else if (k === 'show') note(`MPos ${r3(m.pos.x)},${r3(m.pos.y)},${r3(m.pos.z)} state ${m.state} bit ${r3(m.bit)} trip ${r3(tripZ())} switch ${m.pressed ? 'pressed' : 'open'} release ${r3(o.release)} stuck ${o.stuck}`);
    else note('controls: bit <mm longer than reference> | release <mm> | stuck on|off | show');
  }

  // ---------- faults for tests ----------
  // The pendant's pause closes the feed-hold input; the button is released after 300 ms.
  function pendantHold() { m.holdPin = true; setTimeout(() => { m.holdPin = false; }, 300).unref(); feedHold(); }
  // The controller goes silent, then cold-boots into the homing lock with the position lost.
  // The TCP side stays open, as it does behind a USB relay. Work offsets are in EEPROM.
  function powerCut(ms) {
    const { wcs, g28, g30 } = m;
    off = true; pending = [];
    powerOn();
    setTimeout(() => {
      powerOn(); Object.assign(m, { wcs, g28, g30 });
      if (S(22) === 1) m.state = 'Alarm';
      off = false; greet();
    }, ms).unref();
    note(`power cut for ${ms} ms`);
  }
  function disconnect() { pending = []; if (sock) sock.destroy(); }

  // ---------- server ----------
  function greet() { send(''); send(o.banner); if (m.state === 'Alarm') send("[MSG:'$H'|'$X' to unlock]"); }
  const server = net.createServer((s) => {
    const ra = s.remoteAddress;
    if (!(ra === '127.0.0.1' || ra === '::ffff:127.0.0.1' || ra === '::1')) { log('conn', `refused non-loopback ${ra}`); s.destroy(); return; }
    if (sock) { log('conn', `refused second client ${ra}:${s.remotePort}`); s.destroy(); return; }
    sock = s; s.setNoDelay(true);
    log('conn', `client connected ${ra}:${s.remotePort} (state ${m.state}, homed ${m.homed})`);
    // A TCP open does not reset a networked controller; print the banner once.
    greet();
    let buf = '';
    s.on('data', (data) => {
      ev.emit('bytes', data);
      if (off) { buf = ''; return; }
      for (const b of data) {
        if (b === 0x3f || b === 0x21 || b === 0x7e || b === 0x18 || b >= 0x80) { realtime(b); continue; }
        if (b === 0x0a || b === 0x0d) { if (b === 0x0a || buf.length) { const l = buf; buf = ''; receive(l); } continue; }
        buf += String.fromCharCode(b);
      }
    });
    const bye = (why) => { if (sock === s) { sock = null; pending = []; log('conn', `client ${why}; ${statusPolls} status polls this session`); statusPolls = 0; } };
    s.on('close', () => bye('disconnected'));
    s.on('error', (e) => bye('error ' + e.message));
  });
  function listen(port = o.port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        const p = server.address().port;
        note(`GRBL 1.1 emulator listening on 127.0.0.1:${p} (pid ${process.pid})${TEXT ? '; log ' + TEXT : ''}`);
        note(`BitSetter X${o.sensor[0]} Y${o.sensor[1]} trip Z${o.refTripZ} (reference tool), release +${o.release} mm${o.stuck ? ' STUCK' : ''}, overtravel ${o.overtravel.map(([f, d]) => d + '@F' + f).join(' ')}, m6=${o.m6}, speed=${o.speed}`);
        resolve(p);
      });
    });
  }
  function close() {
    clearInterval(timer);
    return new Promise((resolve) => {
      if (sock) sock.destroy();
      server.close(() => { if (jl) jl.end(); if (tl) tl.end(); resolve(); });
    });
  }
  return Object.assign(ev, { listen, close, control, alarm, pendantHold, powerCut, disconnect, get machine() { return m; }, options: o, tripZ, logFile: () => TEXT });
}

// ---------- CLI ----------
function cliOptions(argv) {
  const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def; };
  const nums = (s) => s.split(',').map(Number);
  const o = {
    port: parseInt(opt('port', '23'), 10), speed: parseFloat(opt('speed', '1')), m6: opt('m6', 'error'),
    settingsFile: opt('settings', null), refTripZ: parseFloat(opt('trip-z', String(DEFAULTS.refTripZ))),
    stockZ: parseFloat(opt('stock-z', String(DEFAULTS.stockZ))), release: parseFloat(opt('release', String(DEFAULTS.release))),
    stuck: argv.includes('--stuck'), quiet: argv.includes('--quiet'),
    logdir: opt('logdir', path.join(__dirname, 'logs')),
  };
  if (opt('sensor')) o.sensor = nums(opt('sensor'));
  if (opt('overtravel')) o.overtravel = opt('overtravel').split(',').map((p) => p.split(':').map(Number));
  if (opt('tools')) o.tools = Object.fromEntries(opt('tools').split(',').map((p) => p.split(':').map(Number)));
  return o;
}
if (require.main === module) {
  const sim = createSim(cliOptions(process.argv.slice(2)));
  const pidFile = path.join(__dirname, 'grblsim.pid');
  sim.listen().then(() => {
    fs.writeFileSync(pidFile, String(process.pid));
    console.log('Operator controls on this console: bit <mm> | release <mm> | stuck on|off | show');
  }).catch((e) => { console.error(`listen failed: ${e.message}`); process.exit(2); });
  process.stdin.setEncoding('utf8');
  let ibuf = '';
  process.stdin.on('data', (d) => { ibuf += d; let i; while ((i = ibuf.indexOf('\n')) >= 0) { const l = ibuf.slice(0, i).trim(); ibuf = ibuf.slice(i + 1); if (l) sim.control(l); } });
  const stop = () => { try { fs.unlinkSync(pidFile); } catch (_) {} sim.close().then(() => process.exit(0)); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
module.exports = { createSim, overtravelAt, parseSettings, SETTINGS, DEFAULTS };
