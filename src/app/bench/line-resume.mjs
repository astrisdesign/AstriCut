// Work in millimetres internally. Unknown axes stay unknown until an absolute move defines them.
const stride = 256;

// Save state BEFORE each block of lines. A prefix with two origins cannot be resumed.
export function indexLines(lines) {
    const lookup = { checkpoints: [] };
    lookup.failure = scan(lines, lines.length, null, {}, lookup);
    return lookup;
}

export function resolveLine(lines, index, wcs, lookup) {
    const checkpoint = lookup?.checkpoints[Math.floor(index / stride)];
    if (lookup?.origin && lookup.origin.line <= index + 1 && lookup.origin.code !== wcs)
        return { error: 'Unsupported block at line ' + lookup.origin.line };
    if (lookup && !checkpoint) return lookup.failure;
    return scan(lines, index, wcs, checkpoint);
}

function scan(lines, index, wcs, state = {}, lookup) {
    const pos = { ...state.pos };
    let { units, distance, motion, feed, rpm, spindle } = state;
    for (let i = state.start ?? 0; i <= index && i < lines.length; i++) {
        if (lookup && i % stride === 0)
            lookup.checkpoints.push({ start: i, pos: { ...pos }, units, distance, motion, feed, rpm, spindle });
        const block = lines[i].replace(/\([^()]*\)|;.*/g, '').replace(/\s/g, '').toUpperCase();
        const words = [...block.matchAll(/([A-Z])([+-]?(?:\d+\.?\d*|\.\d+))/g)];
        const fail = () => ({ error: 'Unsupported block at line ' + (i + 1) });
        if (words.map(w => w[0]).join('') !== block) return fail();
        const seen = new Set(), axes = {};
        let f;
        for (const [, letter, value] of words) {
            const n = Number(value);
            if (!Number.isFinite(n)) return fail();
            let group = letter;
            if (letter === 'G') {
                if ([0, 1].includes(n)) { group = 'motion'; if (i < index) motion = n; }
                else if ([20, 21].includes(n)) { group = 'units'; if (i < index) units = n; }
                else if ([90, 91].includes(n)) { group = 'distance'; if (i < index) distance = n; }
                else if (Number.isInteger(n) && n >= 54 && n <= 59) {
                    const code = 'G' + n;
                    if (lookup) lookup.origin ??= { code, line: i + 1 };
                    if (code !== (lookup ? lookup.origin.code : wcs)) return fail();
                    group = 'wcs';
                } else if ([4, 17, 94].includes(n)) group = 'G' + n;
                else return fail();
            } else if (letter === 'M' && [3, 4, 5].includes(n)) { if (i < index) spindle = n; }
            else if (letter === 'F' && n > 0) f = n;
            else if (letter === 'S' && n >= 0) { if (i < index) rpm = n; }
            else if ('XYZ'.includes(letter)) axes[letter] = n;
            else if (letter !== 'N' && !(letter === 'P' && words.some(w => w[1] === 'G' && Number(w[2]) === 4))) return fail();
            if (seen.has(group)) return fail();
            seen.add(group);
        }
        if (seen.has('G4') && (!seen.has('P') || Object.keys(axes).length)) return fail();
        if (i === index) {
            if (!Object.keys(axes).length) return { error: 'Select a motion line' };
            break;
        }
        const scale = units === 20 ? 25.4 : units === 21 ? 1 : NaN;
        if (f !== undefined) feed = f * scale;
        for (const [axis, v] of Object.entries(axes)) {
            if (motion === undefined || !distance || !Number.isFinite(scale)) return fail();
            pos[axis] = (distance === 90 ? 0 : pos[axis]) + v * scale;
        }
    }
    if (!['X','Y','Z'].every(a => Number.isFinite(pos[a])) || !Number.isFinite(feed))
        return { error: 'Starting position or feed unknown' };
    if (![3, 4].includes(spindle) || !(rpm > 0)) return { error: 'Program spindle speed or direction unknown' };
    return { pos, units, distance, motion, feed, rpm, spindle };
}

export function resumeLead(state, frame) {
    const { pos, units, distance, motion, feed, rpm, spindle } = state;
    const { travel, wco, height, wcs } = frame;
    for (const a of ['x','y','z']) {
        const target = pos[a.toUpperCase()] + Number(wco?.[a]);
        if (wco?.[a] == null || !Number.isFinite(target) || target < travel[a][0] || target > travel[a][1])
            return { error: 'Starting point outside known travel' };
    }
    // Traverse at the homed upper Z limit. Approach cutting depth only at speed.
    if (height - Number(wco.z) < 15.24) return { error: 'Insufficient Z clearance' };
    return { lines: ['G21 G90 G17 G94 ' + wcs, 'G53 G0 Z' + height,
        'G0 X' + pos.X.toFixed(4) + ' Y' + pos.Y.toFixed(4), 'G4 P0.01',
        'M' + spindle + ' S' + rpm, 'G4 P5', 'G1 Z' + pos.Z.toFixed(4) + ' F' + feed,
        'G' + units + ' G' + distance + ' G' + motion + ' F' + (feed / (units === 20 ? 25.4 : 1))] };
}
