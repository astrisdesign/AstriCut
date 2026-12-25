// Grbl dwell P is in seconds, independent of G20/G21.
export function inspectProgram(source) {
    const tools = new Set();
    let toolChange = false,
        spindle = false,
        dwellRemaining = 0;
    let dwellLine = 0,
        homeLine = 0,
        lineNumber = 0;
    let selectedWcs = '',
        startWcs = '';
    for (const line of source.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
        lineNumber++;
        const block = line[0]
            .replace(/\([^)]*\)|;.*/g, '')
            .replace(/\s/g, '')
            .toUpperCase();
        if (!block) continue;
        const words = new Map();
        for (const [, letter, number] of block.matchAll(
            /([A-Z])([+-]?(?:\d+\.?\d*|\.\d+))/g,
        )) {
            if (!words.has(letter)) words.set(letter, []);
            words.get(letter).push(Number(number));
        }
        const g = words.get('G') || [],
            m = words.get('M') || [];
        for (const tool of words.get('T') || []) tools.add('T' + tool);
        for (const code of g)
            if (Number.isInteger(code) && code >= 54 && code <= 59)
                selectedWcs = 'G' + code;
        if (m.includes(6)) toolChange = true;
        if (m.includes(3) || m.includes(4)) {
            if (!spindle) startWcs = selectedWcs;
            spindle = true;
            dwellRemaining = 5;
        }
        if (g.includes(4)) dwellRemaining -= words.get('P')?.[0] || 0;
        const axes = ['X', 'Y', 'Z', 'I', 'J', 'K'].some((axis) =>
            words.has(axis),
        );
        const motion =
            g.includes(28) ||
            g.includes(30) ||
            (axes &&
                !g.some((code) => [10, 28.1, 30.1, 43.1, 92].includes(code)));
        if (motion) {
            if (dwellRemaining > 1e-9 && !dwellLine) dwellLine = lineNumber;
            homeLine = g.includes(28) ? lineNumber : 0;
        }
        if (m.includes(5)) dwellRemaining = 0;
        if (m.includes(2) || m.includes(30)) break;
    }
    const warnings = [];
    if (dwellLine)
        warnings.push(
            'Line ' +
                dwellLine +
                ': allow 5 seconds of G4 dwell after spindle start before motion.',
        );
    if (homeLine)
        warnings.push(
            'Line ' +
                homeLine +
                ': terminal G28 returns to the stored machine position.',
        );
    return { tools: [...tools], spindle, startWcs, toolChange, warnings };
}

export function startIssue(program, workZ, wcs, minimum = '15.24 mm') {
    if (program.toolChange)
        return 'Embedded M6: load separate single-tool files and measure between jobs.';
    if (!program.spindle) return '';
    if (program.startWcs && wcs !== program.startWcs)
        return 'Select ' + program.startWcs + ' to verify the starting work Z.';
    if (
        workZ == null ||
        String(workZ).trim() === '' ||
        !Number.isFinite(Number(workZ)) ||
        Number(workZ) < 15.24
    )
        return 'Raise work Z to at least ' + minimum + ' before starting.';
    return '';
}
