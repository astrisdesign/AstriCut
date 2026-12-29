import assert from 'node:assert/strict';
import test from 'node:test';
import { goToMoves, holdTarget, jogFeed, stepMove, words } from '../src/app/bench/jog.mjs';

const rates = { x: 5000, y: 5000, z: 3000 };
const travel = { x: [-1237, -1.5], y: [-1237, -1.5], z: [-155, -1.5] };
const at = { x: -100, y: -200, z: -50 };

test('feeds follow the selected speed and never exceed an axis rate', () => {
    assert.equal(jogFeed({ x: 1 }, { inchesPerMinute: 2 }, rates), 50.8);
    assert.equal(jogFeed({ x: -1, y: 1 }, { inchesPerMinute: 40 }, rates), 1016);
    assert.equal(jogFeed({ x: 1 }, { inchesPerMinute: 'max' }, rates), 5000);
    assert.equal(jogFeed({ z: -1 }, { inchesPerMinute: 'max' }, rates), 3000);
    assert.equal(jogFeed({ x: 1, y: 1 }, { inchesPerMinute: 'max' }, rates), 7071);
    assert.equal(jogFeed({ z: 1 }, { inchesPerMinute: 500 }, rates), 3000);
    assert.equal(jogFeed({ x: 1 }, { inchesPerMinute: 'max' }, {}), null);
});

test('steps move each held axis and stop at travel limits', () => {
    const always = () => true;
    assert.equal(words(stepMove(at, { x: -1, y: -1 }, 0.254, travel, always)), 'X-0.254 Y-0.254');
    assert.deepEqual(stepMove({ ...at, x: -1.6 }, { x: 1 }, 2.54, travel, always), { x: 0.1 });
    assert.deepEqual(stepMove({ ...at, x: -1.5 }, { x: 1 }, 2.54, travel, always), {});
    assert.deepEqual(stepMove({ x: 0, y: 0, z: 0 }, { x: 1 }, 2.54, travel, () => false), { x: 2.54 });
});

test('held jogs run at 45 degrees to the first limit', () => {
    assert.deepEqual(holdTarget(at, { x: -1, y: -1 }, travel), { x: -1137, y: -1237 });
    assert.deepEqual(holdTarget(at, { z: -1 }, travel), { z: -155 });
    assert.deepEqual(holdTarget({ ...at, x: -1.5 }, { x: 1, y: 1 }, travel), { y: -1.5 });
    assert.deepEqual(holdTarget({ ...at, x: -1.5 }, { x: 1 }, travel), {});
    // Without a reference the upper limits are unknown.
    const lowerZ = (axis, sign) => axis === 'z' && sign < 0;
    assert.deepEqual(holdTarget({ x: 0, y: 0, z: 0 }, { x: 1 }, travel, lowerZ), { x: 1235.5 });
    assert.deepEqual(holdTarget({ x: 0, y: 0, z: 0 }, { z: -1 }, travel, lowerZ), { z: -155 });
});

test('Go To raises Z before X and Y travel and lowers it after', () => {
    const lines = (target) => goToMoves(at, target).map((move) => words(move.target));
    assert.deepEqual(lines({ x: -90, y: -210, z: -10 }), ['Z-10.000', 'X-90.000 Y-210.000']);
    assert.deepEqual(lines({ x: -90, z: -60 }), ['X-90.000', 'Z-60.000']);
    assert.deepEqual(lines({ x: -100, y: -200.0001 }), []);
    assert.deepEqual(goToMoves(at, { y: -210 })[0].vector, { y: -10 });
});
