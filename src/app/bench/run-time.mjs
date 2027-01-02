// How long a program takes, and how far a running one has got. Times are in seconds, lengths in millimetres.
// Grbl plans this many straight moves ahead, and can stop at the end of the last one.
const PLANNER = 14;
const AXES = ['X', 'Y', 'Z'];
// What the Shapeoko 5 Pro reports. Used for what neither the controller nor the machine profile gives.
const DEFAULTS = {
    $11: 0.02, $12: 0.002, $100: 80, $101: 80, $102: 160,
    $110: 5000, $111: 5000, $112: 3000, $120: 500, $121: 500, $122: 500,
};
// The settings the estimate depends on. Overrides are in percent.
export function machineFor(settings, profile, [feed = 100, rapid = 100] = []) {
    return { feed, rapid, settings: Object.fromEntries(Object.entries(DEFAULTS).map(([name, fallback]) =>
        [name, [settings?.[name], profile?.[name]].map(Number).find((n) => n > 0) ?? fallback])) };
}

// For each line of the program: when it starts and ends, how many moves the planner has taken by its end
// (an arc is many), and whether the sender sends it.
export function estimate(text, { settings: $, feed: feedOverride, rapid: rapidOverride }) {
    const lines = text.split(/\r\n|[\r\n]/);
    const start = new Float64Array(lines.length).fill(NaN), end = new Float64Array(lines.length),
        moves = new Uint32Array(lines.length), sends = new Uint8Array(lines.length);
    const steps = [$.$100, $.$101, $.$102], rates = [$.$110, $.$111, $.$112], accelerations = [$.$120, $.$121, $.$122];
    const limit = (each, u) => Math.min(...u.map((n, i) => n ? each[i] / Math.abs(n) : Infinity));
    let clock = 0, speed2 = 0, parsed = 0, taken = 0, before = null;
    let queue = [];
    // Run the first move of the queue. It may end only as fast as the moves behind it allow.
    function finish() {
        const move = queue[0];
        let exit2 = 0;
        for (let i = queue.length - 1; i > 0; i--)
            exit2 = Math.min(queue[i].enter2, exit2 + 2 * queue[i].a * queue[i].length);
        exit2 = Math.min(exit2, speed2 + 2 * move.a * move.length);
        const top2 = Math.min(move.v ** 2, (speed2 + exit2) / 2 + move.a * move.length);
        const top = Math.sqrt(top2);
        clock = Math.max(clock, move.ready);
        if (Number.isNaN(start[move.line])) start[move.line] = clock;
        clock += (2 * top - Math.sqrt(speed2) - Math.sqrt(exit2)) / move.a +
            Math.max(0, move.length - (2 * top2 - speed2 - exit2) / (2 * move.a)) / top;
        end[move.line] = clock;
        speed2 = exit2;
        queue.shift();
    }
    // Some commands wait until the machine has stopped.
    function stop() {
        while (queue.length) finish();
        speed2 = 0;
        before = null;
    }
    const onStep = (mm, i) => Math.round(mm * steps[i]) / steps[i];
    // null where the position is unknown: before the first move of an axis, and after a move to a machine position.
    let pos = [null, null, null];
    function straight(line, to, rapid) {
        const d = to.map((mm, i) => mm === null || pos[i] === null ? 0 : onStep(mm, i) - onStep(pos[i], i));
        const unknown = to.some((mm, i) => mm !== null && pos[i] === null);
        pos = to;
        const length = Math.hypot(...d);
        if (!length) {
            if (!unknown) return;
            stop();
            taken++;
            return;
        }
        const u = d.map((n) => n / length), a = limit(accelerations, u), max = limit(rates, u) / 60;
        const v = rapid ? max * rapidOverride / 100 : Math.min(feed > 0 ? feed / 60 * feedOverride / 100 : Infinity, max);
        // Corner speed from the junction deviation.
        let corner2 = 0;
        if (before) {
            const cos = -before.u.reduce((n, w, i) => n + w * u[i], 0);
            if (cos < -0.999999) corner2 = Infinity;
            else if (cos <= 0.999999) {
                const turn = u.map((n, i) => n - before.u[i]), size = Math.hypot(...turn), half = Math.sqrt((1 - cos) / 2);
                corner2 = limit(accelerations, turn.map((n) => n / size)) * $.$11 * half / (1 - half);
            }
        }
        queue.push({ line, length, a, v, enter2: Math.min(corner2, v ** 2, (before?.v ?? 0) ** 2), ready: parsed });
        before = { u, v };
        taken++;
        if (queue.length === PLANNER) finish();
    }
    // The chords Grbl cuts an arc into (gc_execute_line and mc_arc).
    function arc(line, to, words, clockwise) {
        const [a, b, c] = { 17: [0, 1, 2], 18: [2, 0, 1], 19: [1, 2, 0] }[plane];
        const from = pos, dx = to[a] - from[a], dy = to[b] - from[b];
        let i, j;
        if (words.R) {
            const r = words.R * scale, flat = Math.hypot(dx, dy);
            let h = -Math.sqrt(Math.max(0, 4 * r * r - flat * flat)) / flat;
            if (!clockwise) h = -h;
            if (r < 0) h = -h;
            [i, j] = [(dx - dy * h) / 2, (dy + dx * h) / 2];
        } else [i, j] = [a, b].map((axis) => (words['IJK'[axis]] || 0) * scale);
        const radius = Math.hypot(i, j), x = from[a] + i, y = from[b] + j;
        const first = Math.atan2(-j, -i);
        let turn = Math.atan2(to[b] - y, to[a] - x) - first;
        while (turn > Math.PI) turn -= 2 * Math.PI;
        while (turn <= -Math.PI) turn += 2 * Math.PI;
        if (clockwise && turn >= -5e-7) turn -= 2 * Math.PI;
        if (!clockwise && turn <= 5e-7) turn += 2 * Math.PI;
        const chords = Math.floor(Math.abs(turn * radius / 2) / Math.sqrt($.$12 * (2 * radius - $.$12)));
        for (let n = 1; n < chords; n++) {
            const at = [];
            at[a] = x + radius * Math.cos(first + turn * n / chords);
            at[b] = y + radius * Math.sin(first + turn * n / chords);
            at[c] = from[c] === null ? null : from[c] + (to[c] - from[c]) * n / chords;
            straight(line, at, false);
        }
        straight(line, to, false);
    }
    let motion = 0, scale = 1, relative = false, plane = 17, feed = 0, spindle = 5, rpm = 0, coolant = 9, wcs, ended = false;
    for (let line = 0; line < lines.length; line++) {
        const code = lines[line].replace(/\([^)]*\)|;.*/g, '').trim(), block = code.replace(/\s/g, '').toUpperCase();
        sends[line] = block && block[0] !== '%' ? 1 : 0;
        if (sends[line] && !ended) {
            // Grbl needs this long for a line, as measured. Short moves can wait for it.
            parsed = Math.max(parsed + 0.002 + 0.000067 * (code.length + 1), clock);
            const words = {}, g = [], m = [];
            for (const [, letter, number] of block.matchAll(/([A-Z])([+-]?(?:\d+\.?\d*|\.\d+))/g)) {
                if (letter === 'G') g.push(Number(number));
                else if (letter === 'M') m.push(Number(number));
                else words[letter] = Number(number);
            }
            let wait = m.some((n) => [0, 1, 2, 6, 30].includes(n));
            let dwell = false, place = false, machine = false;
            for (const n of g) {
                if (n <= 3) motion = n;
                else if (n === 4) dwell = wait = true;
                else if (n >= 17 && n <= 19) plane = n;
                else if (n === 20 || n === 21) scale = n === 20 ? 25.4 : 1;
                else if (n === 90 || n === 91) relative = n === 91;
                else if (n === 53 || n === 28 || n === 30) machine = true;
                else if (n === 10 || n === 92) place = wait = true;
                else if (n >= 54 && n <= 59 && n !== wcs) {
                    if (wcs) pos = [null, null, null];
                    wcs = n;
                    wait = true;
                }
            }
            if (words.F > 0) feed = words.F * scale;
            for (const n of m) {
                if (n >= 3 && n <= 5 && n !== spindle) [spindle, wait] = [n, true];
                if (n >= 7 && n <= 9 && n !== coolant) [coolant, wait] = [n, true];
            }
            if (words.S !== undefined && words.S !== rpm) {
                rpm = words.S;
                if (spindle !== 5) wait = true;
            }
            if (wait) stop();
            const given = AXES.map((axis) => words[axis]);
            if (dwell) {
                start[line] = clock;
                end[line] = clock += Math.max(0, words.P || 0);
            } else if (place) {
                // G92 and G10 L20 name the present position.
                if (!g.includes(10) || words.L === 20) pos = pos.map((mm, i) => given[i] === undefined ? mm : given[i] * scale);
                else pos = [null, null, null];
            } else if (machine) {
                stop();
                taken++;
                pos = pos.map((mm, i) => g.includes(53) && given[i] === undefined ? mm : null);
            } else if (given.some((n) => n !== undefined) || (motion > 1 && (words.I || words.J || words.K))) {
                const to = pos.map((mm, i) => given[i] === undefined ? mm
                    : relative ? mm === null ? null : mm + given[i] * scale : given[i] * scale);
                const flat = { 17: [0, 1], 18: [2, 0], 19: [1, 2] }[plane];
                if ((motion === 2 || motion === 3) && flat.every((i) => pos[i] !== null)) arc(line, to, words, motion === 2);
                else straight(line, to, motion === 0);
            }
            ended = m.includes(2) || m.includes(30);
        }
        moves[line] = taken;
    }
    stop();
    let at = 0;
    for (let line = 0; line < lines.length; line++) {
        if (Number.isNaN(start[line])) start[line] = end[line] = at;
        at = end[line];
    }
    return { start, end, moves, sends, total: clock };
}

// The first line whose entry in a rising list is above n.
function after(list, n) {
    let low = 0, high = list.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (list[middle] > n) high = middle;
        else low = middle + 1;
    }
    return low;
}
// When the planner's move n starts, or a later part of it is reached.
function timeOf({ start, end, moves, total }, n, part = 0) {
    if (n < 0) return 0;
    const line = after(moves, n);
    if (line === moves.length) return total;
    const first = line ? moves[line - 1] : 0;
    return start[line] + (end[line] - start[line]) * (n + part - first) / (moves[line] - first);
}
// The earliest and latest time the machine can be at, when `line` is the last one the controller answered
// (-1 for none) and `queued` moves are in its planner, or an unknown number. The controller answers a move when it has planned it,
// a dwell when it is over, and an arc when its last chord is planned.
export function reached(table, line, queued) {
    const { start, end, moves, sends } = table;
    const taken = line < 0 ? 0 : moves[line];
    let next = line + 1;
    while (next < sends.length && !sends[next]) next++;
    const ended = line < 0 ? 0 : end[line];
    const low = queued === 0 ? ended : timeOf(table, taken - (queued ?? PLANNER));
    // A dwell runs only when the planner is empty.
    const unanswered = next < sends.length && (moves[next] - taken > 1 || (!queued && moves[next] === taken && end[next] > start[next]));
    return [low, Math.max(low, unanswered ? end[next] : queued ? timeOf(table, taken - queued, 1) : ended)];
}
// The same place in the program, by another estimate.
export function convert(from, to, time) {
    const line = after(from.end, time);
    if (line === from.end.length) return to.total;
    const part = Math.max(0, (time - from.start[line]) / (from.end[line] - from.start[line]));
    return to.start[line] + part * (to.end[line] - to.start[line]);
}
// The sender counts a line it does not send as received at once, before the answers to the lines ahead of it.
// That includes the %wait line the server adds after the program.
// `mapping` gives each job line's program line, or null for the moves that lead to a later start.
// The function returned gives the last program line answered: null within those moves, undefined before any answer.
export function answers(mapping, { sends }) {
    const skipped = new Uint32Array(mapping.length + 1), sent = [];
    mapping.forEach((line, i) => {
        const real = line === null || sends[line];
        skipped[i + 1] = skipped[i] + (real ? 0 : 1);
        if (real) sent.push(line);
    });
    return (sender) => {
        const extra = Math.max(0, sender.sent - mapping.length);
        return sent[Math.min(sent.length, sender.received - extra - skipped[sender.sent - extra]) - 1];
    };
}

export function clockText(seconds) {
    const s = Math.round(seconds), two = (n) => String(n).padStart(2, '0');
    return (s >= 3600 ? Math.floor(s / 3600) + ':' + two(Math.floor(s / 60) % 60) : Math.floor(s / 60)) + ':' + two(s % 60);
}

// Follows one program. The clock runs while the machine does, between the limits the controller's answers set.
export function progressClock() {
    let table = null, mapping = [], answered, first = 0, time = 0, done = false, limits = null;
    const begin = () => (time = table && first ? table.start[first] : 0);
    return {
        // A new estimate of the same program keeps the place in it. None: another program is on its way.
        set(next) {
            if (table && next) time = convert(table, next, time);
            const fresh = !table;
            table = next;
            limits = null;
            if (!table) return;
            answered = answers(mapping, table);
            if (fresh) begin();
        },
        // A job is loaded into the sender, from program line `from`.
        job(map, from = 0) {
            mapping = map;
            first = from;
            done = false;
            limits = null;
            if (table) answered = answers(mapping, table);
            begin();
        },
        report(sender, queued) {
            if (!table || !sender?.sent) return;
            const line = answered(sender);
            const least = first ? table.start[first] : 0;
            if (line === null || (line === undefined && first)) return void (limits = [least, least]);
            const [low, high] = reached(table, line ?? -1, queued);
            // Reports are up to half a second old, so the clock may be that much ahead.
            limits = [Math.max(least, low), Math.max(least, high + 0.5)];
        },
        // The clock never goes back.
        tick(seconds) {
            if (!table || done || !limits) return;
            time = Math.min(table.total, Math.max(limits[0], time, Math.min(time + seconds, limits[1])));
        },
        finish() {
            done = true;
        },
        // 100% is only for a finished program: the machine may still be cutting when the estimate has run out.
        read() {
            if (!table) return null;
            const at = done ? table.total : time;
            return { total: table.total, left: table.total - at,
                percent: done ? 100 : table.total ? Math.min(99, Math.floor(100 * at / table.total)) : 0 };
        },
    };
}
