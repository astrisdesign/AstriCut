import assert from 'node:assert/strict';
import test from 'node:test';
import {
    inspectProgram,
    startIssue,
} from '../src/app/bench/program-checks.mjs';

test('scans executable Grbl words, including packed words and modal motion', () => {
    const file = inspectProgram(
        '(T9 M6)\r\nN5t0010M03\rG4P4.9 ; G4 P5\nx1\nM5\nG28G91X0Y0\nM30\nT7',
    );
    assert.deepEqual(file.tools, ['T10']);
    assert.equal(file.toolChange, false);
    assert.match(file.warnings[0], /Line 4:.*dwell/);
    assert.match(file.warnings[1], /Line 6:.*G28/);
    assert.equal(startIssue(file, 15.24, 'G54'), '');
});

test('accumulates dwells and checks a spindle restart independently', () => {
    assert.deepEqual(
        inspectProgram('M4\nG4P3\nG04P2\nG1X5\nG28\nG0Z5\nG28.1\nM30').warnings,
        [],
    );
    assert.match(
        inspectProgram('M3G4P5\nG0Z1\nM5\nM4G1X4').warnings[0],
        /Line 4/,
    );
});

test('checks work height and WCS on spindle jobs and retains embedded M6 block', () => {
    const file = inspectProgram('G20 G55\nS2500 M03\nG4P5\nG0X1');
    for (const z of [null, undefined, '', 'bad', 15.239])
        assert.match(startIssue(file, z, 'G55'), /15.24/);
    assert.match(startIssue(file, 20, 'G54'), /G55/);
    assert.equal(startIssue(file, '15.240', 'G55'), '');
    assert.equal(startIssue(inspectProgram('T6\nG1X10'), 0, 'G54'), '');
    assert.match(startIssue(inspectProgram('T6M06'), 20, 'G54'), /Embedded M6/);
});
