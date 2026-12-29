// Minimal loopback Grbl client for tests and file replay. Streams G-code with
// Grbl character counting (128-byte receive buffer), as gSender does.
'use strict';
const net = require('net');

function connect(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    const c = { lines: [], all: [], waiters: [] };
    let rx = '';
    s.on('data', (d) => {
      rx += d.toString('latin1');
      let i;
      while ((i = rx.indexOf('\n')) >= 0) {
        const l = rx.slice(0, i).replace(/\r$/, '');
        rx = rx.slice(i + 1);
        c.lines.push(l); c.all.push(l);
        c.waiters.slice().forEach((w) => w());
      }
    });
    s.on('error', reject);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    c.wait = (re, ms = 15000) => new Promise((res, rej) => {
      const t0 = Date.now();
      const chk = () => {
        const i = c.lines.findIndex((l) => re.test(l));
        if (i >= 0) { const l = c.lines[i]; c.lines = c.lines.slice(i + 1); c.waiters = c.waiters.filter((w) => w !== chk); clearTimeout(to); res(l); }
      };
      const to = setTimeout(() => { c.waiters = c.waiters.filter((w) => w !== chk); rej(new Error(`timeout waiting ${re}; last: ${c.all.slice(-5).join(' | ')}`)); }, ms);
      c.waiters.push(chk); chk();
    });
    c.write = (x) => s.write(x);
    c.cmd = async (l) => { s.write(l + '\n'); return c.wait(/^(ok|error:\d+)$/); };
    c.status = async () => { s.write('?'); return c.wait(/^</); };
    c.idle = async (ms = 30000) => {
      const t0 = Date.now();
      for (;;) {
        const st = await c.status();
        if (/^<(Idle|Alarm)/.test(st)) return st;
        if (Date.now() - t0 > ms) throw new Error('never idle: ' + st);
        await sleep(20);
      }
    };
    // Character-counting streamer; returns [{line, reply}] in order.
    c.stream = (lines, { onReply } = {}) => new Promise((res) => {
      const out = [], inflight = [];
      let next = 0, used = 0;
      const pump = () => {
        while (next < lines.length && used + lines[next].length + 1 <= 128) {
          const l = lines[next++]; inflight.push(l); used += l.length + 1; s.write(l + '\n');
        }
        if (!inflight.length && next >= lines.length) { c.waiters = c.waiters.filter((w) => w !== chk); res(out); }
      };
      const chk = () => {
        let i;
        while ((i = c.lines.findIndex((l) => /^(ok|error:\d+)$/.test(l))) >= 0) {
          const reply = c.lines[i];
          c.lines.splice(i, 1);
          const l = inflight.shift();
          used -= l.length + 1;
          out.push({ line: l, reply });
          if (onReply) onReply(l, reply);
        }
        pump();
      };
      c.waiters.push(chk);
      pump();
    });
    c.parse = (st) => {
      const mp = st.match(/MPos:([-\d.]+),([-\d.]+),([-\d.]+)/);
      return { x: +mp[1], y: +mp[2], z: +mp[3], pn: /Pn:[^|>]*P/.test(st), state: st.slice(1).split(/[|:>]/)[0] };
    };
    c.end = () => s.end();
    s.on('connect', () => resolve(c));
  });
}
module.exports = { connect };
