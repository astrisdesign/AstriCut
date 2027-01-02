import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { answers, clockText, convert, estimate, machineFor, progressClock, reached } from '../src/app/bench/run-time.mjs';

const time = (lines, overrides, settings) => estimate([lines].flat().join('\n'), machineFor(settings, {}, overrides));
const near = (actual, expected, within = 0.01) =>
    assert.ok(Math.abs(actual - expected) <= within, actual + ' is not within ' + within + ' of ' + expected);

test('a move takes its distance over its feed, and the time to speed up and slow down', () => {
    // 100 mm/s at 500 mm/s² adds 0.2 s. Too short a move never reaches its feed.
    near(time(['G21 G90', 'G0 X0', 'G1 X200 F4800']).total, 200 / 80 + 80 / 500);
    near(time(['G21 G90', 'G0 X0', 'G1 X1 F5000']).total, 2 * Math.sqrt(1 / 500));
    near(time(['G20 G90', 'G0 X0', 'G1 X10 F100']).total, 6 + 42.333 / 500);
    near(time(['G21 G90', 'G0 X0', 'G91', 'G1 X10 F600', 'X10', 'X10']).total, 3 + 10 / 500, 0.02);
});
test('the controller limits feeds and rapids, and its own settings are used', () => {
    near(time(['G21 G90', 'G0 Z0', 'G1 Z100 F9000']).total, 2 + 50 / 500);
    near(time(['G21 G90', 'G0 X0', 'G0 X1000']).total, 12 + 83.333 / 500);
    near(time(['G21 G90', 'G0 X0', 'G0 X1000'], [], { $110: '1000.000', $120: '100.000' }).total, 60 + 16.667 / 100);
    assert.equal(machineFor({ $110: 'x' }, { $110: 4000 }).settings.$110, 4000);
});
test('overrides scale feeds and rapids separately, within the machine limits', () => {
    const program = ['G21 G90', 'G0 X0', 'G1 X100 F600', 'M5', 'M3', 'G0 X1000'];
    const [rapid, slow] = [900 / (5000 / 60), 900 / (1250 / 60)];
    near(time(program).total, 10 + rapid + 10 / 500 + 83.333 / 500);
    near(time(program, [50, 25]).total, 20 + slow + 5 / 500 + 20.833 / 500);
    near(time(['G21 G90', 'G0 X0', 'G1 X1000 F5000'], [200, 100]).total, time(['G21 G90', 'G0 X0', 'G1 X1000 F5000']).total);
});
test('dwells count in seconds in both units, and stop the machine first', () => {
    near(time(['G20', 'G4 P5']).total, 5);
    near(time(['G21 G90 G0 X0', 'G1 X10 F600', 'G4 P2.5', 'G1 X20']).total, 2 + 2.5 + 2 * 10 / 500);
});
test('a corner slows down and a straight run does not', () => {
    const run = (third) => time(['G21 G90 G0 X0 Y0', 'G1 X50 F5000', third]).total;
    assert.ok(run('G1 X50 Y50') > run('G1 X100') + 0.1);
    // Moves too short to stop in keep the speed down to what 14 of them allow.
    const dense = time(['G21 G90 G0 X0', 'G1 F5000', ...Array.from({ length: 1000 }, (_, i) => 'X' + (i + 1) / 10)]);
    near(Math.sqrt(2 * 500 * 1.3) * (dense.end[800] - dense.end[700]), 10, 1);
});
test('arcs follow their length in every plane, form and direction', () => {
    const turn = Math.PI * 10 / 10;
    for (const [plane, from, arc, length] of [
        ['G17', 'X10 Y0', 'G2 X0 Y-10 I-10 J0', turn / 2], ['G17', 'X10 Y0', 'G3 X0 Y-10 I-10 J0', turn * 1.5],
        ['G17', 'X10 Y0', 'G2 X10 Y0 I-10', turn * 2], ['G17', 'X10 Y0', 'G3 X-10 Y0 R10', turn],
        ['G17', 'X10 Y0', 'G2 X0 Y-10 R-10', turn * 1.5], ['G17', 'X10 Y0', 'G2 X0 Y-10 R10', turn / 2],
        ['G18', 'X10 Y0', 'G2 X0 Z10 I-10 K0', turn / 2], ['G19', 'X0 Y10', 'G3 Y0 Z10 J-10 K0', turn / 2],
    ]) {
        const table = time(['G21 G90 ' + plane, 'G0 Z0 ' + from, arc + ' F600']);
        near(table.total, length, 0.05);
        assert.ok(table.moves[2] - table.moves[1] > 10, 'an arc is many moves');
    }
});
test('comments, blank lines and unknown positions take no time, and nothing after M30 counts', () => {
    const table = time(['(G1 X100 F1)', '', '; G4 P9', 'G21 G90', 'G53 G0 Z-5', 'G0 X5 Y5', 'G1 X5 F100', 'M30', 'G4 P9']);
    assert.equal(table.total, 0);
    assert.deepEqual([...table.sends], [0, 0, 0, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual([...table.moves], [0, 0, 0, 0, 1, 2, 2, 2, 2]);
});
test('a program of very short moves runs no faster than the controller reads it', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => 'G1 X' + ((i + 1) / 50).toFixed(3) + ' Y0.000 F5000');
    near(time(['G21 G90 G0 X0 Y0', ...lines]).total, 2000 * 0.00354, 0.3);
});
test('the planner count gives the move in progress, not the last one answered', () => {
    const table = time(['G21 G90', 'G0 X0', 'G1 X600 F600', 'G1 Y0', ...Array.from({ length: 20 }, (_, i) => 'G1 X' + (601 + i)), 'G4 P5', 'M30']);
    // Of twelve answered moves, eleven are still in the planner, so the long one is being cut.
    const [low, high] = reached(table, 12, 11);
    assert.deepEqual([low, high], [table.start[2], table.end[2]]);
    // An empty planner with a dwell unanswered: the dwell is running.
    assert.deepEqual(reached(table, 23, 0), [table.end[23], table.end[24]]);
    assert.ok(reached(table, 23, 3)[0] < table.end[23]);
    // Without a planner count: somewhere in the last 14 moves.
    assert.deepEqual(reached(table, 20, undefined), [table.start[7], table.end[20]]);
});
test('an arc in progress can be anywhere up to its end', () => {
    const table = time(['G21 G90 G0 X10 Y0', 'G1 X20 F600', 'G2 X20 Y0 I-10', 'G1 X30']);
    assert.deepEqual(reached(table, 1, 14), [0, table.end[2]]);
    const [low, high] = reached(table, 2, 14);
    assert.ok(low > table.start[2] && high <= table.end[3] && low < high);
});
test('lines the sender skips do not count as answers', () => {
    const table = time(['(a)', 'G21 G90', 'G1 X1 F100', '(b)', 'G1 X2', 'G1 X3']);
    const last = answers([0, 1, 2, 3, 4, 5], table);
    assert.equal(last({ sent: 1, received: 1 }), undefined);
    // Five sent, two of them comments, one answer.
    assert.equal(last({ sent: 5, received: 3 }), 1);
    assert.equal(last({ sent: 6, received: 6 }), 5);
    // The server's own last line is not sent either.
    assert.equal(last({ sent: 7, received: 6 }), 4);
    assert.equal(last({ sent: 7, received: 7 }), 5);
    assert.equal(answers([null, null, 4, 5], table)({ sent: 3, received: 2 }), null);
});

const program = ['G21 G90', 'G0 X0', 'G1 X100 F600', 'G1 X200', 'G4 P5', 'M30'];
const mapping = program.map((_, i) => i);
function loaded() {
    const clock = progressClock();
    clock.set(time(program));
    clock.job(mapping);
    return clock;
}
test('before the start nothing is done; the clock then counts down without passing the move in progress', () => {
    const clock = loaded();
    assert.equal(progressClock().read(), null);
    assert.deepEqual({ ...clock.read(), total: 0, left: 0 }, { total: 0, left: 0, percent: 0 });
    near(clock.read().left, clock.read().total);
    clock.tick(9);
    near(clock.read().left, clock.read().total); // no answer yet
    clock.report({ sent: 5, received: 4 }, 2);
    for (let i = 0; i < 20; i++) clock.tick(0.25);
    near(clock.read().left, clock.read().total - 5);
    for (let i = 0; i < 100; i++) clock.tick(0.25);
    near(clock.read().left, clock.read().total - 10.5, 0.02);
    clock.report({ sent: 5, received: 4 }, 1);
    clock.tick(0);
    assert.ok(clock.read().percent < 60);
});
test('100% waits for the end of the program', () => {
    const clock = loaded();
    clock.report({ sent: 7, received: 7 }, 0);
    clock.tick(1);
    assert.deepEqual([clock.read().percent, clock.read().left], [99, 0]);
    clock.finish();
    assert.deepEqual([clock.read().percent, clock.read().left], [100, 0]);
    clock.job(mapping);
    assert.equal(clock.read().percent, 0);
});
test('a later start begins at its place, and waits there during the approach', () => {
    const clock = progressClock();
    clock.job([null, null, 3, 4, 5], 3);
    clock.set(time(program));
    near(clock.read().left, 15, 0.1);
    for (const [sent, received] of [[2, 0], [3, 1], [5, 2]]) {
        clock.report({ sent, received }, 1);
        clock.tick(1);
    }
    near(clock.read().left, 15, 0.1);
    clock.report({ sent: 5, received: 3 }, 1);
    clock.tick(4);
    near(clock.read().left, 11, 0.1);
});
test('a changed override keeps the place and changes the time left; another program starts again', () => {
    const clock = loaded();
    clock.report({ sent: 5, received: 4 }, 2);
    for (let i = 0; i < 20; i++) clock.tick(0.25);
    clock.set(time(program, [50, 100]));
    near(clock.read().left, 5 + 30, 0.1);
    near(convert(time(program), time(program, [200, 100]), 5), 2.5, 0.1);
    clock.set(null);
    assert.equal(clock.read(), null);
    clock.job([0, 1]);
    clock.set(time(['G21 G90 G0 X0', 'G1 X10 F60']));
    assert.equal(clock.read().percent, 0);
});
test('a reference program, a large program and the clock text', () => {
    assert.equal(time(readFileSync(new URL('../fixtures/reference-stream.nc', import.meta.url), 'utf8')).total.toFixed(1), '26.4');
    const begun = performance.now();
    time(['G21 G90 F3000', ...Array.from({ length: 200000 }, (_, i) => 'G1 X' + (i % 500) / 5 + ' Y' + Math.floor(i / 500) / 5)]);
    assert.ok(performance.now() - begun < 10000);
    assert.deepEqual([0, 59.6, 744.7, 3600, 36061].map(clockText), ['0:00', '1:00', '12:25', '1:00:00', '10:01:01']);
});
