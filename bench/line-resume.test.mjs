import assert from 'node:assert/strict';
import test from 'node:test';
import { indexLines, resolveLine, resumeLead } from '../src/app/bench/line-resume.mjs';

const prefix = ['G20 G90 G54','M3 S9000','G0 X1 Y1 Z0.5','G91 G1 X-0.5 F2'];
const state = lines => resolveLine([...lines, 'X0.2'], lines.length, 'G54');

test('reconstructs inch and incremental moves before the selected block', () => {
    const result = state(prefix);
    assert.deepEqual(result.pos, {X:12.7, Y:25.4, Z:12.7});
    assert.equal(result.feed, 50.8);
    const frame = {travel:{x:[-100,-1], y:[-100,-1], z:[-80,-1]}, wco:{x:-50,y:-50,z:-40}, height:-1.5,wcs:'G54'};
    assert.equal(resumeLead(result, frame).lines.at(-1), 'G20 G91 G1 F2');
    assert.match(resumeLead(result, {...frame, wco:{x:0,y:-50,z:-40}}).error, /travel/);
});
test('refuses incomplete or ambiguous prefixes', () => {
    for (const block of ['G55','G92 Z0','G53 G0 X0','M6','G38.2 Z-2','G10 L2 P0 X4','M30','X#1','M5','G1 X0 X3'])
        assert.ok(state([...prefix, block]).error, block);
    assert.ok(state(['G90 G21','M3 S5000','G1 X1 F30']).error);
});

test('indexed resume matches a full scan across boundaries, origin changes and refusals', () => {
    const lines = [...prefix, ...Array(800).fill('X0.1')];
    lines[255] = 'G21 G90 Y5 F100';
    lines[256] = 'G91 Z-1';
    lines[513] = 'G55 X4';
    const lookup = indexLines(lines);
    for (const index of [0, 255, 256, 257, 512, 513, 800, 257]) {
        for (const wcs of ['G54', 'G55']) {
            const actual = resolveLine(lines, index, wcs, lookup);
            const expected = resolveLine(lines, index, wcs);
            assert.deepEqual(actual, expected);
        }
    }
    // A deep selection must not even read the old prefix.
    const sparse = lines.slice();
    Object.defineProperty(sparse, 1, { get() { throw Error('rescanned prefix'); } });
    assert.deepEqual(resolveLine(sparse, 512, 'G54', lookup), resolveLine(lines, 512, 'G54'));
});
